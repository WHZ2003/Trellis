import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NodeRecord, TurnOutcome } from '../../src/core/types.js';
import { Coordinator, type CoordinatorHost } from '../../src/graph/coordinator.js';
import type { HumanChannel } from '../../src/graph/human.js';
import type { Outcome } from '../../src/graph/humanFlow.js';
import { Parents } from '../../src/graph/parents.js';
import {
  renderConflictPrompt, renderFinishNudge, renderNodeFinishNudge, renderPlanNudge, renderReplanPrompt, tag,
} from '../../src/graph/prompts.js';
import { DEFAULT_LIMITS, type GraphLimits } from '../../src/graph/scheduler.js';
import { buildChildReport, type ChildReport } from '../../src/graph/summary.js';
import { openDb, type Db } from '../../src/store/db.js';
import { countMetrics, createNode, createTask, getNode, listLedger, listNodes, transitionNode } from '../../src/store/repo.js';

let tmp: string;
let db: Db;
let taskId: string;
let masterId: string;
let parents: Parents;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coordinator-'));
  db = openDb(path.join(tmp, 'ga.db'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: tmp, mode: 'graph' }).id;
  masterId = node(null, 'master', 0).id;
  parents = new Parents();
});
afterEach(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

/** A node of the task, moved to `running`. */
function node(parentId: string | null, key: string, depth: number): NodeRecord {
  const n = createNode(db, { taskId, parentId, role: 'worker', vendor: 'claude', model: null, brief: 'b', cwd: tmp, key, title: `Title ${key}`, depth });
  for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, n.id, s);
  return getNode(db, n.id)!;
}

const ok: TurnOutcome = { ok: true, exitCode: 0, timedOut: false, canceled: false };
const done = (n: NodeRecord): ChildReport =>
  buildChildReport({ node: n, finalText: `did ${n.key}`, changedFiles: [], gate: null, status: 'done' });
const failed = (n: NodeRecord, error: string): ChildReport =>
  buildChildReport({ node: n, changedFiles: [], gate: null, error, status: 'failed' });

/** A host that records the turns it is asked to start, with the user's mail, notes and requests set by the test. */
interface Fake {
  host: CoordinatorHost;
  turns: { nodeId: string; prompt: string }[];
  mail: Map<string, { prompt: string; fromUser: boolean }>;
  notes: Map<string, string>;
  setAside: string[];
  pending: Set<string>;
  paused: Set<string>;
  approvals: { nodeId: string | null; kind: string; detail: string }[];
  answer: { approve: boolean };
}

function fake(limits: Partial<GraphLimits> = {}): Fake {
  const f: Omit<Fake, 'host'> = {
    turns: [], mail: new Map(), notes: new Map(), setAside: [], pending: new Set(), paused: new Set(), approvals: [],
    answer: { approve: true },
  };
  const human: HumanChannel = {
    headless: false,
    ask: async () => null,
    approve: async (ctx, kind, detail) => { f.approvals.push({ nodeId: ctx.nodeId, kind, detail }); return f.answer.approve; },
    reviewPlan: async () => { throw new Error('no plan review here'); },
  };
  const host: CoordinatorHost = {
    db, taskId, limits: { ...DEFAULT_LIMITS, ...limits }, human, signal: new AbortController().signal,
    startTurn: (nodeId, prompt) => { f.turns.push({ nodeId, prompt }); },
    schedNodes: () => listNodes(db, taskId).map((n) => ({
      id: n.id, parentId: n.parentId, status: n.status, dependsOn: [], superseded: false, kind: n.kind,
    })),
    mail: (id) => f.mail.get(id) ?? null,
    mailSent: (id) => { f.mail.delete(id); },
    finishSetAside: (id) => { f.setAside.push(id); },
    chatNote: (id) => f.notes.get(id),
    chatSent: (id) => { f.notes.delete(id); },
    requestPending: (id) => f.pending.has(id),
    childPaused: (id) => f.paused.has(id),
    stopped: () => false,
  };
  return { ...f, host };
}

const root = (f: Fake): Coordinator => new Coordinator(f.host, parents.add(masterId, true), { label: 'master', mustPlan: true });
const sub = (f: Fake, n: NodeRecord): Coordinator =>
  new Coordinator(f.host, parents.add(n.id, false), { label: `node ${n.key}`, mustPlan: false });

describe('Coordinator', () => {
  it('the first turn plans; a root with no plan is nudged and fails after planNudges', async () => {
    const f = fake({ planNudges: 2 });
    const c = root(f);
    expect(c.start('plan the task')).toBeNull();
    expect(c.busy).toBe(true);
    expect(c.state.round).toBe(1);
    expect(f.turns).toEqual([{ nodeId: masterId, prompt: 'plan the task' }]);
    expect(c.wake()).toBeNull(); // its turn is in flight: nothing more starts
    expect(f.turns).toHaveLength(1);
    const nudge = tag('kernel', renderPlanNudge());
    expect(await c.turnEnded(ok)).toBeNull();
    expect(f.turns.at(-1)).toEqual({ nodeId: masterId, prompt: nudge });
    // Its own request waits for the user: it is not nudged, and without a plan an idle root is not woken either.
    f.pending.add(masterId);
    expect(await c.turnEnded(ok)).toBeNull();
    expect(c.busy).toBe(false);
    expect(c.wake()).toBeNull();
    expect(f.turns).toHaveLength(2);
    f.pending.delete(masterId);
    f.mail.set(masterId, { prompt: 'the decision', fromUser: false });
    expect(c.wake()).toBeNull();
    expect(f.mail.size).toBe(0);
    expect(await c.turnEnded(ok)).toBeNull();
    expect(await c.turnEnded(ok)).toEqual({ kind: 'fail', error: 'master produced no plan' });
    expect(f.turns.map((t) => t.prompt)).toEqual(['plan the task', nudge, 'the decision', nudge]);
    expect(countMetrics(db, taskId).kernel_nudge).toBe(2);
  });

  it('a parent with mustPlan false is nudged to finish, not to plan', async () => {
    const f = fake({ finishNudges: 2 });
    const k = node(masterId, 'k', 1);
    const c = sub(f, k);
    expect(c.start('your brief')).toBeNull();
    expect(await c.turnEnded(ok)).toBeNull();
    expect(f.turns).toHaveLength(1);
    const nudge = tag('kernel', renderNodeFinishNudge()); // a node that leads a sub-plan ends with node_finish
    expect(c.wake()).toBeNull();
    expect(f.turns.at(-1)).toEqual({ nodeId: k.id, prompt: nudge });
    expect(await c.turnEnded(ok)).toBeNull();
    expect(c.wake()).toBeNull();
    expect(await c.turnEnded(ok)).toBeNull();
    expect(c.wake()).toEqual({ kind: 'fail', error: 'node k did not finish' });
    expect(f.turns).toEqual([
      { nodeId: k.id, prompt: 'your brief' }, { nodeId: k.id, prompt: nudge }, { nodeId: k.id, prompt: nudge },
    ]);
  });

  it('the finish nudge names task_finish for the root and node_finish for a node that leads a sub-plan', async () => {
    const f = fake();
    const r = root(f);
    r.state.planAccepted = true;
    expect(r.start('plan the task')).toBeNull();
    expect(await r.turnEnded(ok)).toBeNull();
    const k = node(masterId, 'k', 1);
    const c = sub(f, k);
    expect(c.start('your brief')).toBeNull();
    expect(await c.turnEnded(ok)).toBeNull();
    f.turns.length = 0;
    // With k (the master's only child) done and k without children of its own, both are idle and nudged.
    transitionNode(db, k.id, 'verifying');
    transitionNode(db, k.id, 'done');
    expect(r.wake()).toBeNull();
    expect(c.wake()).toBeNull();
    expect(f.turns).toEqual([
      { nodeId: masterId, prompt: tag('kernel', renderFinishNudge()) },
      { nodeId: k.id, prompt: tag('kernel', renderNodeFinishNudge()) },
    ]);
  });

  it("reports wake it once per barrier; the user's mail goes first whatever the barrier", async () => {
    const f = fake({ barrier: true });
    const c = root(f);
    const a = node(masterId, 'a', 1);
    const b = node(masterId, 'b', 1);
    c.start('plan');
    c.state.planAccepted = true;
    expect(await c.turnEnded(ok)).toBeNull();
    transitionNode(db, a.id, 'verifying');
    c.reports.push(done(transitionNode(db, a.id, 'done')));
    expect(c.wake()).toBeNull(); // b still runs: the barrier holds the report
    expect(f.turns).toHaveLength(1);
    f.mail.set(masterId, { prompt: tag('user', 'hello'), fromUser: true });
    expect(c.wake()).toBeNull();
    expect(f.turns.at(-1)).toEqual({ nodeId: masterId, prompt: tag('user', 'hello') });
    expect(f.mail.size).toBe(0);
    expect(c.reports).toHaveLength(1);
    expect(await c.turnEnded(ok)).toBeNull();
    expect(c.wake()).toBeNull();
    expect(f.turns).toHaveLength(2);
    c.reports.push(failed(transitionNode(db, b.id, 'failed'), 'boom'));
    f.notes.set(masterId, 'The user talked to a.');
    expect(c.wake()).toBeNull();
    const wake = f.turns.at(-1)!.prompt;
    expect(wake.startsWith('[from: kernel]\nChild nodes have finished')).toBe(true);
    for (const text of ['did a', 'Error: boom', 'The user talked to a.', '- a: Title a — done', '- b: Title b — failed']) {
      expect(wake).toContain(text);
    }
    expect(c.reports).toHaveLength(0);
    expect(f.notes.size).toBe(0);
    expect(c.wake()).toBeNull();
    expect(f.turns).toHaveLength(3);
  });

  it('a stall asks for a replan with its own node id; a refusal ends only this parent', async () => {
    const f = fake({ stallThreshold: 1, maxReplans: 1 });
    const m = root(f);
    const k = node(masterId, 'k', 1);
    const s = sub(f, k);
    m.start('plan');
    m.state.planAccepted = true;
    expect(await m.turnEnded(ok)).toBeNull();
    s.start('brief');
    expect(await s.turnEnded(ok)).toBeNull();
    // A round in which a child passed is progress: no stall.
    const k1 = node(k.id, 'k1', 2);
    s.childPassed(true);
    transitionNode(db, k1.id, 'verifying');
    s.reports.push(done(transitionNode(db, k1.id, 'done')));
    expect(s.wake()).toBeNull();
    expect(await s.turnEnded(ok)).toBeNull();
    // A round without progress stalls k: the user is asked about k, and refuses.
    const k2 = node(k.id, 'k2', 2);
    s.reports.push(failed(transitionNode(db, k2.id, 'failed'), 'boom'));
    expect(s.wake()).toBeNull();
    f.answer.approve = false;
    expect(await s.turnEnded(ok)).toEqual({ kind: 'fail', error: 'stalled; the replan was not approved' });
    expect(f.approvals).toEqual([
      { nodeId: k.id, kind: 'replan', detail: 'Node k made no progress for 1 wake-ups in a row. Let it rethink its approach?' },
    ]);
    expect(getNode(db, k.id)!.status).toBe('stalled');
    expect(listLedger(db, taskId, k.id).map((l) => l.entry.next)).toEqual(['continue', 'replan']);
    expect(getNode(db, masterId)!.status).toBe('running');
    expect(m.busy).toBe(false);
    expect(listLedger(db, taskId, masterId)).toEqual([]);
    // The root's stall asks as the task's (no node id); approved, it gets a replan turn.
    const a = node(masterId, 'a', 1);
    transitionNode(db, k.id, 'failed');
    m.reports.push(failed(transitionNode(db, a.id, 'failed'), 'no'));
    expect(m.wake()).toBeNull();
    f.answer.approve = true;
    expect(await m.turnEnded(ok)).toBeNull();
    expect(f.approvals[1]).toEqual({
      nodeId: null, kind: 'replan', detail: 'The task made no progress for 1 wake-ups in a row. Let the master rethink its approach?',
    });
    expect(getNode(db, masterId)!.status).toBe('running');
    expect(f.turns.at(-1)).toEqual({ nodeId: masterId, prompt: tag('kernel', renderReplanPrompt(1, 0)) });
    expect(countMetrics(db, taskId)).toMatchObject({ stall: 2, replan: 1 });
  });

  it("with deferApproval, a node below the master waits for its replan decision without holding up the run; the master's is asked inline", async () => {
    const f = fake({ stallThreshold: 1, maxReplans: 2 });
    const deferred: { nodeId: string; detail: string; decided: (o: Outcome<boolean>) => void }[] = [];
    f.host.deferApproval = (nodeId, _kind, detail, decided) => { deferred.push({ nodeId, detail, decided }); };
    const m = root(f);
    m.start('plan');
    m.state.planAccepted = true;
    expect(await m.turnEnded(ok)).toBeNull();
    const k = node(masterId, 'k', 1);
    const s = sub(f, k);
    s.start('brief');
    expect(await s.turnEnded(ok)).toBeNull();
    const k1 = node(k.id, 'k1', 2);
    s.reports.push(failed(transitionNode(db, k1.id, 'failed'), 'boom'));
    expect(s.wake()).toBeNull();
    // The round stalls k: the request goes out and turnEnded returns at once; k waits, stalled, taking no turn.
    expect(await s.turnEnded(ok)).toBeNull();
    expect(deferred.map((d) => [d.nodeId, d.detail])).toEqual([[k.id, 'Node k made no progress for 1 wake-ups in a row. Let it rethink its approach?']]);
    expect(f.approvals).toEqual([]);
    expect(getNode(db, k.id)!.status).toBe('stalled');
    expect([s.busy, s.awaitingReplan]).toEqual([true, true]);
    const turns = f.turns.length;
    f.mail.set(k.id, { prompt: tag('user', 'hello'), fromUser: true });
    expect(s.wake()).toBeNull();
    expect(f.turns).toHaveLength(turns); // the user's word waits for the decision
    // Approved: its next wake-up is the replan turn; the user's word follows it.
    deferred[0]!.decided({ value: true });
    expect(s.wake()).toBeNull();
    expect(f.turns.at(-1)).toEqual({ nodeId: k.id, prompt: tag('kernel', renderReplanPrompt(1, 1, false)) });
    expect([getNode(db, k.id)!.status, s.awaitingReplan]).toEqual(['running', false]);
    expect(countMetrics(db, taskId)).toMatchObject({ stall: 1, replan: 1 });
    expect(await s.turnEnded(ok)).toBeNull();
    expect(s.wake()).toBeNull();
    expect(f.turns.at(-1)).toEqual({ nodeId: k.id, prompt: tag('user', 'hello') });
    // Refused (or failed), it fails, and only it.
    expect(await s.turnEnded(ok)).toBeNull();
    const k2 = node(k.id, 'k2', 2);
    s.reports.push(failed(transitionNode(db, k2.id, 'failed'), 'boom'));
    expect(s.wake()).toBeNull();
    expect(await s.turnEnded(ok)).toBeNull();
    deferred[1]!.decided({ value: false });
    expect(s.wake()).toEqual({ kind: 'fail', error: 'stalled; the replan was not approved' });
    // The master's own replan approval is asked inline, as the task's.
    const a = node(masterId, 'a', 1);
    transitionNode(db, k.id, 'failed');
    m.reports.push(failed(transitionNode(db, a.id, 'failed'), 'no'));
    expect(m.wake()).toBeNull();
    expect(await m.turnEnded(ok)).toBeNull();
    expect(f.approvals.map((x) => [x.nodeId, x.kind])).toEqual([[null, 'replan']]);
    expect(deferred).toHaveLength(2);
  });

  it('maxMasterRounds counts kernel turns of each parent separately', async () => {
    const f = fake({ maxMasterRounds: 2, planNudges: 5 });
    const m = root(f);
    const k = node(masterId, 'k', 1);
    const s = sub(f, k);
    expect(m.start('plan')).toBeNull();
    expect(s.start('brief')).toBeNull();
    expect(await m.turnEnded(ok)).toBeNull(); // the master's second kernel turn: a plan nudge
    expect(await s.turnEnded(ok)).toBeNull();
    expect(s.wake()).toBeNull(); // k's second kernel turn: a finish nudge
    expect(await m.turnEnded(ok)).toEqual({ kind: 'fail', error: 'master exceeded 2 rounds' });
    // The user's word is not counted against the limit.
    f.mail.set(k.id, { prompt: tag('user', 'go on'), fromUser: true });
    expect(await s.turnEnded(ok)).toBeNull();
    expect(s.wake()).toBeNull();
    expect(s.busy).toBe(true);
    expect(await s.turnEnded(ok)).toBeNull();
    expect(s.wake()).toEqual({ kind: 'fail', error: 'node k exceeded 2 rounds' });
    expect(f.turns.filter((t) => t.nodeId === masterId)).toHaveLength(2);
    expect(f.turns.filter((t) => t.nodeId === k.id)).toHaveLength(3);
    expect([m.state.round, s.state.round]).toEqual([2, 3]);
  });

  it('failure texts name the parent: "master …" for the root, "node k …" for others', async () => {
    let f = fake({ finishNudges: 0 });
    let m = root(f);
    m.state.planAccepted = true;
    expect(m.wake()).toEqual({ kind: 'fail', error: 'master did not finish' });
    f = fake({ planNudges: 0 });
    m = root(f);
    m.start('plan');
    expect(await m.turnEnded(ok)).toEqual({ kind: 'fail', error: 'master produced no plan' });
    const k = node(masterId, 'k', 1);
    f = fake();
    m = root(f);
    let s = sub(f, k);
    m.start('plan');
    s.start('brief');
    expect(await m.turnEnded({ ...ok, ok: false, error: 'boom' })).toEqual({ kind: 'fail', error: 'master turn failed: boom' });
    // A node that leads a sub-plan fails with its turn's own error, as a child does.
    expect(await s.turnEnded({ ...ok, ok: false, timedOut: true })).toEqual({ kind: 'fail', error: 'turn timed out' });
    f = fake({ maxMasterRounds: 0 });
    expect(root(f).start('plan')).toEqual({ kind: 'fail', error: 'master exceeded 0 rounds' });
    expect(sub(f, k).start('brief')).toEqual({ kind: 'fail', error: 'node k exceeded 0 rounds' });
    expect(f.turns).toEqual([]);
    f = fake({ finishNudges: 0, stallThreshold: 1, maxReplans: 0 });
    s = sub(f, k);
    expect(s.wake()).toEqual({ kind: 'fail', error: 'node k did not finish' });
    const k1 = node(k.id, 'k1', 2);
    s.reports.push(failed(transitionNode(db, k1.id, 'failed'), 'boom'));
    expect(s.wake()).toBeNull();
    expect(await s.turnEnded(ok)).toEqual({ kind: 'fail', error: 'stalled after 0 replans' });
    expect(f.approvals).toEqual([]);
  });

  it('a finish ends the parent unless mail for it came first; a conflict gets its own turn', async () => {
    const f = fake();
    const m = root(f);
    m.start('plan');
    m.state.finish = { outcome: 'done', summary: 'all good' };
    f.mail.set(masterId, { prompt: tag('user', 'wait'), fromUser: true });
    expect(await m.turnEnded({ ...ok, sessionId: 'session-1' })).toBeNull();
    expect(m.state.finish).toBeNull();
    expect(f.setAside).toEqual([masterId]);
    expect(getNode(db, masterId)!.sessionId).toBe('session-1');
    expect(m.wake()).toBeNull();
    expect(f.turns.at(-1)!.prompt).toBe(tag('user', 'wait'));
    m.state.finish = { outcome: 'failed', summary: 'gave up' };
    expect(await m.turnEnded(ok)).toEqual({ kind: 'finish', outcome: 'failed', summary: 'gave up' });
    m.state.finish = null;
    m.state.planAccepted = true;
    expect(m.conflict('a', ['x.txt'])).toBeNull();
    expect(f.turns.at(-1)).toEqual({ nodeId: masterId, prompt: tag('kernel', renderConflictPrompt('a', ['x.txt'])) });
    expect(m.busy).toBe(true);
  });

  it('a node that leads a sub-plan gets its own conflict and replan texts, and is not woken in its finish gate', async () => {
    const f = fake({ stallThreshold: 1, maxReplans: 1 });
    const k = node(masterId, 'k', 1);
    const s = sub(f, k);
    s.start('brief');
    expect(await s.turnEnded({ ...ok, ok: false, error: 'boom' })).toEqual({ kind: 'fail', error: 'boom' });
    expect(s.conflict('k-a', ['x.txt'])).toBeNull();
    expect(f.turns.at(-1)).toEqual({ nodeId: k.id, prompt: tag('kernel', renderConflictPrompt('k-a', ['x.txt'], false)) });
    expect(await s.turnEnded(ok)).toBeNull();
    const k1 = node(k.id, 'k1', 2);
    s.reports.push(failed(transitionNode(db, k1.id, 'failed'), 'boom'));
    expect(s.wake()).toBeNull();
    expect(await s.turnEnded(ok)).toBeNull(); // no progress: k stalls and, approved, replans
    expect(f.turns.at(-1)).toEqual({ nodeId: k.id, prompt: tag('kernel', renderReplanPrompt(1, 0, false)) });
    expect(await s.turnEnded(ok)).toBeNull();
    // In its finish gate its gate's fix turns are its turns: it is neither woken nor nudged.
    const turns = f.turns.length;
    s.state.finish = { outcome: 'done', summary: 's' };
    s.state.gate = true;
    s.reports.push(failed(k1, 'late'));
    f.mail.set(k.id, { prompt: 'm', fromUser: false });
    expect(s.wake()).toBeNull();
    expect(f.turns).toHaveLength(turns);
  });
});

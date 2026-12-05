import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FALLBACK } from '../helpers/catalog.js';
import type { NodeKind, NodeRecord } from '../../src/core/types.js';
import { headlessHuman, type ApprovalKind, type HumanChannel } from '../../src/graph/human.js';
import { HumanFlow, type HumanEvent } from '../../src/graph/humanFlow.js';
import { Parents } from '../../src/graph/parents.js';
import type { PlanNodeSpec, PlanSpec } from '../../src/graph/plan.js';
import { chatAnswer, renderDecision, tag } from '../../src/graph/prompts.js';
import { DEFAULT_LIMITS, needsApproval, type GraphLimits } from '../../src/graph/scheduler.js';
import { createToolHandlers, QUESTION_SENT, SUBMITTED, type HandlerContext } from '../../src/graph/toolHandlers.js';
import { createUiHumanChannel } from '../../src/human/uiChannel.js';
import type { ToolHandlers } from '../../src/mcp/toolServer.js';
import { openDb, type Db } from '../../src/store/db.js';
import {
  countMetrics, createNode, createTask, getNode, getTask, listHumanRequests, listNodes, transitionNode, type HumanRequestRecord,
} from '../../src/store/repo.js';

let tmp: string;
let db: Db;
let taskId: string;
let master: NodeRecord;
let parents: Parents;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-'));
  db = openDb(path.join(tmp, 'ga.db'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: tmp, mode: 'graph' }).id;
  master = node(null, 'master', 0);
  parents = new Parents();
  parents.add(master.id, true).planAccepted = true;
});
afterEach(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

/** A writing node of the task, moved to `running`. */
function node(parentId: string | null, key: string, depth: number, o: { mayDelegate?: boolean; kind?: NodeKind } = {}): NodeRecord {
  const n = createNode(db, {
    taskId, parentId, role: 'general-engineer', vendor: 'claude', model: null, brief: 'b', cwd: tmp, key, title: `Title ${key}`, depth,
    doneCommands: ['npm test'], ...(o.mayDelegate === undefined ? {} : { mayDelegate: o.mayDelegate }), ...(o.kind ? { kind: o.kind } : {}),
  });
  for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, n.id, s);
  return getNode(db, n.id)!;
}

/** A node that leads a sub-plan: a running child of the master with its own (non-root) parent state. */
function lead(key: string) {
  const n = node(master.id, key, 1, { mayDelegate: true });
  return { node: n, state: parents.add(n.id, false) };
}

const spec = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec =>
  ({ key, title: `T ${key}`, goal: `g ${key}`, deliverables: 'd', doneCommands: ['npm test'], ...over });
const plan = (...keys: string[]): PlanSpec => ({ nodes: keys.map((k) => spec(k)) });
const childrenOf = (id: string): NodeRecord[] => listNodes(db, taskId).filter((n) => n.parentId === id);

function handlers(o: { human?: HumanChannel; flow?: HumanFlow; limits?: Partial<GraphLimits> } = {}): ToolHandlers {
  const ctx: HandlerContext = {
    db, taskId, masterId: master.id, human: o.human ?? headlessHuman(), limits: { ...DEFAULT_LIMITS, maxDepth: 2, ...o.limits },
    masterVendor: 'claude', vendors: ['claude', 'codex'], models: {}, efforts: {}, catalog: FALLBACK, parents,
    isDelegating: (id) => parents.get(id)?.root === false,
    signal: new AbortController().signal, turnSignal: () => new AbortController().signal, flow: o.flow ?? null, notice: () => {},
  };
  return createToolHandlers(ctx);
}

/** A headless channel that records the approvals and plan reviews it is asked for, and with which node id. */
function recordingHuman() {
  const asked: { nodeId: string | null; kind: ApprovalKind | 'plan' }[] = [];
  const human: HumanChannel = {
    ...headlessHuman(),
    approve: async (c, kind) => { asked.push({ nodeId: c.nodeId, kind }); return kind !== 'permission'; },
    reviewPlan: async (c, p) => { asked.push({ nodeId: c.nodeId, kind: 'plan' }); return { decision: 'approve', plan: p }; },
  };
  return { human, asked };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until<V>(get: () => V | undefined, ms = 5000): Promise<V> {
  for (const end = Date.now() + ms; ; await sleep(5)) {
    const v = get();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
  }
}
const openOf = (kind: HumanRequestRecord['kind'], nodeId: string): Promise<HumanRequestRecord> =>
  until(() => listHumanRequests(db, taskId, 'open').find((r) => r.kind === kind && r.nodeId === nodeId));

const GATE = { ok: false, text: 'you are finishing; fix the failing check yourself or finish as failed' };

describe('delegate tools', () => {
  it("a delegating node's first plan goes to plan review with its own node id; headless it is accepted and counted as auto_approval", async () => {
    // Headless: the plan is reviewed (automatically) with the node's own id and accepted at once.
    const { human, asked } = recordingHuman();
    const h = handlers({ human });
    const k = lead('k');
    expect(await h.planSubmit(k.node.id, { nodes: [spec('k-a'), spec('k-b', { dependsOn: ['k-a'] })] })).toEqual({
      ok: true, text: 'Plan accepted with 2 node(s): k-a, k-b. End your turn now; you will be woken when the nodes have results.',
    });
    expect(asked).toEqual([{ nodeId: k.node.id, kind: 'plan' }]);
    expect(countMetrics(db, taskId).auto_approval).toBe(1);
    const subs = childrenOf(k.node.id);
    expect(subs.map((n) => [n.key, n.depth, n.status, n.mayDelegate])).toEqual([['k-a', 2, 'queued', false], ['k-b', 2, 'queued', false]]);
    expect(k.state.planAccepted).toBe(true);
    expect([...k.state.fresh].sort()).toEqual(subs.map((n) => n.id).sort()); // they start only after k's turn ends
    expect(parents.root().fresh.size).toBe(0);
    expect(getTask(db, taskId)!.planJson).toBeNull(); // the task's plan is the master's
    expect(await h.planSubmit(k.node.id, plan('k-c'))).toEqual({ ok: false, text: 'a plan was already accepted; use node_add' });
    // In its finish gate it plans no more.
    const j = lead('j');
    j.state.finish = { outcome: 'done', summary: 's' };
    j.state.gate = true;
    expect(await h.planSubmit(j.node.id, plan('j-a'))).toEqual(GATE);
    expect(childrenOf(j.node.id)).toEqual([]);

    // With a person reviewing (R9): the plan_review request carries the node's id; the call returns at once and the
    // decision comes as the node's next turn.
    const ch = createUiHumanChannel(db);
    const events: HumanEvent[] = [];
    const flow = new HumanFlow(db, taskId, new AbortController().signal, (e) => events.push(e));
    const hi = handlers({ human: ch, flow });
    const m = lead('m');
    expect(await hi.planSubmit(m.node.id, { nodes: [spec('m-a', { mayDelegate: false })] })).toEqual(SUBMITTED);
    const req = await openOf('plan_review', m.node.id);
    expect((req.detail as { plan: PlanSpec }).plan.nodes.map((n) => n.key)).toEqual(['m-a']);
    expect(m.state.planAccepted).toBe(false);
    ch.respond(req.id, { decision: 'approve', plan: (req.detail as { plan: PlanSpec }).plan });
    const ev = await until(() => events[0]);
    expect(ev.nodeId).toBe(m.node.id);
    expect(ev.apply()?.text).toContain('The user reviewed your plan:');
    expect(childrenOf(m.node.id).map((n) => [n.key, n.depth])).toEqual([['m-a', 2]]);
    expect(m.state.planAccepted).toBe(true);
    expect(countMetrics(db, taskId).auto_approval).toBe(1); // a person decided: nothing automatic to record
    expect(getTask(db, taskId)!.planJson).toBeNull();
  });

  it('node_add deeper than autoMaxDepth needs approval', async () => {
    const { human, asked } = recordingHuman();
    const h = handlers({ human });
    const k = lead('k');
    k.state.planAccepted = true;
    // The master's new node is at depth 1, within autoMaxDepth (1): added without asking.
    expect((await h.nodeAdd(master.id, plan('x'))).ok).toBe(true);
    expect(asked).toEqual([]);
    // k's is at depth 2: the user approves it first.
    expect(await h.nodeAdd(k.node.id, plan('k-a'))).toEqual({
      ok: true, text: 'Added 1 node(s): k-a. They start after your turn ends; you will be woken with their reports.',
    });
    expect(asked).toEqual([{ nodeId: k.node.id, kind: 'node_add' }]);
    expect(childrenOf(k.node.id).map((n) => [n.key, n.depth])).toEqual([['k-a', 2]]);
    expect(countMetrics(db, taskId).node_added).toBe(2);
    // A larger autoMaxDepth lets it through.
    expect((await handlers({ human, limits: { autoMaxDepth: 2 } }).nodeAdd(k.node.id, plan('k-b'))).ok).toBe(true);
    expect(asked).toHaveLength(1);
    // Refused: nothing is added.
    const no: HumanChannel = { ...headlessHuman(), approve: async () => false };
    expect(await handlers({ human: no }).nodeAdd(k.node.id, plan('k-c'))).toEqual({
      ok: false, text: 'The new nodes were not approved. Continue with the nodes you have, or revise the addition.',
    });
    expect(childrenOf(k.node.id).map((n) => n.key)).toEqual(['k-a', 'k-b']);
    // The rule itself: depth joins fan-out and total; read-only additions stay automatic.
    expect(DEFAULT_LIMITS.autoMaxDepth).toBe(1);
    const at = (depthAfter: number, readOnly = false): boolean =>
      needsApproval({ readOnly }, { fanoutAfter: 1, totalAfter: 2, depthAfter, limits: DEFAULT_LIMITS });
    expect([at(1), at(2), at(2, true)]).toEqual([false, true, false]);
  });

  it('node_finish done is refused while a direct child is still open; node_finish is refused for the master', async () => {
    const h = handlers();
    expect(await h.nodeFinish(master.id, { outcome: 'done', summary: 's' })).toEqual({
      ok: false, text: 'node_finish is only for nodes that lead a sub-plan; the master ends the task with task_finish',
    });
    const w = node(master.id, 'w', 1);
    expect(await h.nodeFinish(w.id, { outcome: 'done', summary: 's' })).toEqual({ ok: false, text: 'only a node that leads a sub-plan can call node_finish' });
    expect(parents.root().finish).toBeNull();

    const k = lead('k');
    k.state.planAccepted = true;
    const a = node(k.node.id, 'k-a', 2);
    const b = node(k.node.id, 'k-b', 2);
    transitionNode(db, b.id, 'canceled'); // reverted by the user: holds nothing up
    node(a.id, 'k-a-x', 3); // a grandchild: not k's to wait for
    node(k.node.id, 'k-review', 2, { kind: 'review' }); // a review node never holds its parent up
    expect(await h.nodeFinish(k.node.id, { outcome: 'done', summary: 's' })).toEqual({
      ok: false,
      text: 'You cannot finish as done while these nodes are not done: k-a (running). Wait for their reports, deal with the failures, or finish with outcome "failed".',
    });
    expect(k.state.finish).toBeNull();
    transitionNode(db, a.id, 'verifying');
    transitionNode(db, a.id, 'done');
    expect(await h.nodeFinish(k.node.id, { outcome: 'done', summary: 'all merged' })).toEqual({
      ok: true, text: 'Finish accepted. End your turn now; the kernel runs your done checks next.',
    });
    expect(k.state.finish).toEqual({ outcome: 'done', summary: 'all merged' });
    expect(parents.root().finish).toBeNull();
    expect(await h.nodeFinish(k.node.id, { outcome: 'done', summary: 'again' })).toEqual({ ok: false, text: 'node_finish was already accepted; end your turn' });
    expect(await h.nodeAdd(k.node.id, plan('late'))).toEqual({ ok: false, text: 'node_finish was already accepted; end your turn' });
    // task_finish stays the master's.
    expect(await h.taskFinish(k.node.id, { outcome: 'done', summary: 's' })).toEqual({ ok: false, text: 'only the master agent can finish the task' });
    // Finishing as failed does not wait for the children.
    const j = lead('j');
    node(j.node.id, 'j-a', 2);
    expect(await h.nodeFinish(j.node.id, { outcome: 'failed', summary: 'cannot' })).toEqual({ ok: true, text: 'Finish accepted. End your turn now.' });
    expect(j.state.finish).toEqual({ outcome: 'failed', summary: 'cannot' });
  });

  it("a delegating node's node_message and node_rerun act on its own children; in its gate only node_finish is left", async () => {
    const { human, asked } = recordingHuman();
    const h = handlers({ human });
    const k = lead('k');
    k.state.planAccepted = true;
    const a = node(k.node.id, 'k-a', 2);
    transitionNode(db, a.id, 'failed', { error: 'boom' });
    // The master has no child k-a: each parent reaches only its own children.
    expect(await h.nodeMessage(master.id, { key: 'k-a', message: 'x' })).toEqual({ ok: false, text: 'you have no child node with key "k-a"' });
    expect((await h.nodeMessage(k.node.id, { key: 'k-a', message: 'try again' })).ok).toBe(true);
    expect(k.state.reopens.get(a.id)).toBe('try again');
    expect(parents.root().reopens.size).toBe(0);
    transitionNode(db, a.id, 'failed', { error: 'boom again' });
    expect(await h.nodeRerun(k.node.id, { key: 'k-a', note: 'start over' })).toEqual({
      ok: true, text: 'Node k-a runs again as version 2 after your turn ends; you will be woken with its report.',
    });
    expect(asked).toEqual([{ nodeId: k.node.id, kind: 'rerun' }]);
    const v2 = childrenOf(k.node.id).find((n) => n.version === 2)!;
    expect([v2.key, v2.depth, v2.supersedes]).toEqual(['k-a', 2, a.id]);
    expect(k.state.fresh.has(v2.id)).toBe(true);
    // In its finish gate it changes its sub-plan no more; it may still finish (as failed).
    k.state.finish = { outcome: 'done', summary: 's' };
    k.state.gate = true;
    expect(await h.planSubmit(k.node.id, plan('g1'))).toEqual(GATE);
    expect(await h.nodeAdd(k.node.id, plan('g2'))).toEqual(GATE);
    expect(await h.nodeMessage(k.node.id, { key: 'k-a', message: 'm' })).toEqual(GATE);
    expect(await h.nodeRerun(k.node.id, { key: 'k-a' })).toEqual(GATE);
    expect(await h.nodeFinish(k.node.id, { outcome: 'failed', summary: 'the check cannot pass' })).toEqual({ ok: true, text: 'Finish accepted. End your turn now.' });
    expect(k.state.finish).toEqual({ outcome: 'failed', summary: 'the check cannot pass' });
    expect(asked).toHaveLength(1);
  });

  it("a delegating node's answered question reaches it like the master's, as a kernel-tagged decision, and is noted for its own parent (D9); the master's adds no note", async () => {
    const ch = createUiHumanChannel(db);
    const events: HumanEvent[] = [];
    const flow = new HumanFlow(db, taskId, new AbortController().signal, (e) => events.push(e));
    const h = handlers({ human: ch, flow });
    const k = lead('k');
    const w = node(master.id, 'w', 1);
    expect(await h.askHuman(k.node.id, { question: 'Which DB?' })).toEqual(QUESTION_SENT);
    expect(await h.askHuman(w.id, { question: 'Which port?' })).toEqual(QUESTION_SENT);
    expect(await h.askHuman(master.id, { question: 'Ship it?' })).toEqual(QUESTION_SENT);
    ch.respond((await openOf('question', k.node.id)).id, { answer: 'sqlite' });
    ch.respond((await openOf('question', w.id)).id, { answer: '8080' });
    ch.respond((await openOf('question', master.id)).id, { answer: 'yes' });
    await until(() => (events.length === 3 ? true : undefined));
    const got = new Map(events.map((e) => [e.nodeId, e.apply()]));
    expect(got.get(k.node.id)).toEqual({
      text: renderDecision('You asked the user: Which DB?\nTheir answer:', 'sqlite'), note: chatAnswer('k', 'Which DB?', 'sqlite'),
    });
    expect(got.get(w.id)).toEqual({ text: tag('user', '8080'), note: chatAnswer('w', 'Which port?', '8080') });
    expect(got.get(master.id)).toEqual({ text: renderDecision('You asked the user: Ship it?\nTheir answer:', 'yes') });
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { catalogWith, codexModel, FALLBACK } from '../helpers/catalog.js';
import type { ModelCatalog } from '../../src/server/apiTypes.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NodeRecord, NodeStatus } from '../../src/core/types.js';
import type { ControlAction, ControlReply } from '../../src/graph/control.js';
import { chatAnswer, chatMessage, FINISH_WITHDRAWN, NODE_FINISH_WITHDRAWN, renderChatNote, tag } from '../../src/graph/prompts.js';
import { REVIEW_NODE_MESSAGE_ONLY, StepIn, type StepInHost } from '../../src/graph/stepIn.js';
import type { ChildReport } from '../../src/graph/summary.js';
import { openDb, type Db } from '../../src/store/db.js';
import { countMetrics, createNode, createTask, getNode, listEvents, transitionNode } from '../../src/store/repo.js';

let tmp: string;
let db: Db;
let taskId: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stepin-'));
  db = openDb(path.join(tmp, 'ga.db'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: tmp, mode: 'graph' }).id;
});
afterEach(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const PATH: Record<string, NodeStatus[]> = {
  running: ['approved', 'queued', 'running'],
  paused: ['approved', 'queued', 'running', 'paused'],
  waiting_input: ['approved', 'queued', 'running', 'waiting_input'],
};

/** A node of the task with its own worktree, moved to `status`. */
function node(parentId: string | null, key: string, depth: number, status: keyof typeof PATH): NodeRecord {
  const n = createNode(db, { taskId, parentId, role: 'worker', vendor: 'claude', model: null, brief: `brief ${key}`, cwd: tmp, key, title: `Title ${key}`, depth });
  for (const s of PATH[status]!) transitionNode(db, n.id, s);
  return getNode(db, n.id)!;
}

/** A run whose parents, busy parents and child runs the test sets; it records the runs started. */
interface Fake {
  host: StepInHost;
  parents: Set<string>;
  busy: Set<string>;
  reports: Map<string, ChildReport[]>;
  launched: { nodeId: string; prompt: string; resume: boolean }[];
  notices: string[];
}

function fake(catalog: ModelCatalog = FALLBACK): Fake {
  const f: Omit<Fake, 'host'> = { parents: new Set(), busy: new Set(), reports: new Map(), launched: [], notices: [] };
  const host: StepInHost = {
    db, taskId, flow: null, handlers: null, ws: null, models: {}, catalog,
    isParent: (id) => f.parents.has(id),
    parentBusy: (id) => f.busy.has(id),
    inGate: () => false,
    finishing: () => null,
    reportsFor: (id) => f.reports.get(id),
    report: (child, r) => { f.reports.get(child.parentId!)?.push(r); },
    inFlight: () => false,
    pauseRun: () => undefined,
    dropMerge: () => 'none',
    launch: (n, first) => { f.launched.push({ nodeId: n.id, ...first }); return true; },
    interject: () => 'no_turn',
    takeUndelivered: () => [],
    release: async () => undefined,
    quarantineMemory: () => undefined,
    endSubtree: async () => [],
    notice: (t) => { f.notices.push(t); },
  };
  return { ...f, host };
}

const say = async (steps: StepIn, a: ControlAction): Promise<ControlReply> => {
  let reply: ControlReply | undefined;
  await steps.receive(a, (r) => { reply = r; });
  return reply!;
};

describe('StepIn per parent', () => {
  it("the user's exchange with a child is noted for that child's parent only", async () => {
    const f = fake();
    const m = node(null, 'master', 0, 'running');
    const k = node(m.id, 'k', 1, 'running'); // a parent below the master
    f.parents.add(m.id).add(k.id);
    const g = node(k.id, 'g', 2, 'paused'); // k's child: the master's grandchild
    const h = node(k.id, 'h', 2, 'waiting_input');
    const a = node(m.id, 'a', 1, 'paused');
    const steps = new StepIn(f.host);

    expect(await say(steps, { kind: 'message', nodeId: g.id, text: 'hello g' })).toEqual({ ok: true, text: 'Node g continues with your message.' });
    expect(steps.chatNoteFor(k.id)).toBe(renderChatNote([chatMessage('g', 'hello g')]));
    expect(steps.chatNoteFor(m.id)).toBeUndefined();

    expect(await say(steps, { kind: 'message', nodeId: a.id, text: 'hello a' })).toEqual({ ok: true, text: 'Node a continues with your message.' });
    expect(steps.chatNoteFor(m.id)).toBe(renderChatNote([chatMessage('a', 'hello a')]));

    // The user's answer to h's question: h continues with it, and k hears of the exchange.
    steps.heard({ kind: 'human', nodeId: h.id, apply: () => ({ text: tag('user', 'yes'), note: chatAnswer('h', 'Proceed?', 'yes') }) });
    expect(f.launched.map((l) => [l.nodeId, l.prompt])).toEqual([
      [g.id, `brief g\n\n${tag('user', 'hello g')}`], [a.id, `brief a\n\n${tag('user', 'hello a')}`], [h.id, `brief h\n\n${tag('user', 'yes')}`],
    ]);
    expect(steps.chatNoteFor(k.id)).toBe(renderChatNote([chatMessage('g', 'hello g'), chatAnswer('h', 'Proceed?', 'yes')]));
    expect(steps.chatNoteFor(m.id)).toBe(renderChatNote([chatMessage('a', 'hello a')]));

    steps.chatSent(k.id);
    expect(steps.chatNoteFor(k.id)).toBeUndefined();
    expect(steps.chatNoteFor(m.id)).toBe(renderChatNote([chatMessage('a', 'hello a')]));
  });

  it("a decision on a parent's request lands in that parent's mail", () => {
    const f = fake();
    const m = node(null, 'master', 0, 'running');
    const k = node(m.id, 'k', 1, 'waiting_input'); // a parent below the master
    f.parents.add(m.id).add(k.id);
    const steps = new StepIn(f.host);

    steps.heard({ kind: 'human', nodeId: k.id, apply: () => ({ text: 'k: your plan is approved' }) });
    expect(steps.mailFor(k.id)).toEqual({ prompt: 'k: your plan is approved', fromUser: false });
    expect(steps.mailFor(m.id)).toBeNull();
    expect(f.launched).toEqual([]); // a parent hears it at its next turn; it is not continued like a child
    expect(getNode(db, k.id)!.status).toBe('waiting_input');

    steps.heard({ kind: 'human', nodeId: m.id, apply: () => ({ text: 'm: your rerun is approved' }) });
    steps.finishSetAside(m.id);
    expect(steps.mailFor(m.id)).toEqual({ prompt: `${tag('kernel', FINISH_WITHDRAWN)}\n\nm: your rerun is approved`, fromUser: false });
    expect(steps.mailFor(k.id)).toEqual({ prompt: 'k: your plan is approved', fromUser: false });

    steps.mailSent(k.id);
    expect(steps.mailFor(k.id)).toBeNull();
    expect(steps.mailFor(m.id)).not.toBeNull();
    steps.mailSent(m.id);
    expect(steps.mailFor(m.id)).toBeNull();
  });

  it("the user's message to any parent waits in that parent's mail; pause and resume are refused", async () => {
    const f = fake();
    const m = node(null, 'master', 0, 'running');
    const k = node(m.id, 'k', 1, 'running');
    f.parents.add(m.id).add(k.id);
    f.busy.add(k.id);
    const steps = new StepIn(f.host);

    expect(await say(steps, { kind: 'message', nodeId: k.id, text: 'focus on the API' }))
      .toEqual({ ok: true, text: 'Node k gets your message when its current turn ends.' });
    expect(steps.mailFor(k.id)).toEqual({ prompt: tag('user', 'focus on the API'), fromUser: true });
    expect(steps.mailFor(m.id)).toBeNull();
    const toK = renderChatNote([chatMessage('k', 'focus on the API')]); // k's own parent hears of the exchange
    expect(steps.chatNoteFor(m.id)).toBe(toK);
    expect(steps.chatNoteFor(k.id)).toBeUndefined();
    expect(await say(steps, { kind: 'message', nodeId: m.id, text: 'hurry' })).toEqual({ ok: true, text: 'The master is woken with your message.' });
    expect(steps.mailFor(m.id)).toEqual({ prompt: tag('user', 'hurry'), fromUser: true });
    expect(countMetrics(db, taskId).human_nudge).toBe(2);

    expect(await say(steps, { kind: 'pause', nodeId: m.id }))
      .toEqual({ ok: false, text: "the master can't be paused; cancel the task or message it instead" });
    const leads = { ok: false, text: 'Node k leads sub-nodes: pause them instead, or revert it.' };
    expect(await say(steps, { kind: 'pause', nodeId: k.id })).toEqual(leads);
    expect(await say(steps, { kind: 'resume', nodeId: k.id })).toEqual(leads);
    expect(f.launched).toEqual([]);
    expect(steps.chatNoteFor(m.id)).toBe(toK); // the master has no parent to hear of the user's word to it
  });

  it("a child its parent reopened in its turn in flight waits for that parent's turn: the master's, or node k's", async () => {
    const f = fake();
    const m = node(null, 'master', 0, 'running');
    const k = node(m.id, 'k', 1, 'running');
    f.parents.add(m.id).add(k.id);
    // Out of their runs yet `running`: reopened by their parents' turns in flight.
    const a = node(m.id, 'a', 1, 'running');
    const g = node(k.id, 'g', 2, 'running');
    const steps = new StepIn(f.host);

    expect(await say(steps, { kind: 'pause', nodeId: a.id })).toEqual({ ok: false, text: "node a continues after the master's turn; try again then" });
    expect(await say(steps, { kind: 'rerun', nodeId: g.id, edits: {} })).toEqual({ ok: false, text: "node g continues after node k's turn; try again then" });
    expect(f.launched).toEqual([]);
  });

  it('a node that leads a sub-plan hears of its set-aside finish with node_finish; once it ends, what it never heard is dropped', async () => {
    const f = fake();
    const m = node(null, 'master', 0, 'running');
    const k = node(m.id, 'k', 1, 'running');
    const g = node(k.id, 'g', 2, 'paused');
    f.parents.add(m.id).add(k.id);
    f.busy.add(k.id);
    const steps = new StepIn(f.host);

    await say(steps, { kind: 'message', nodeId: k.id, text: 'add tests' });
    steps.finishSetAside(k.id);
    expect(steps.mailFor(k.id)).toEqual({ prompt: `${tag('kernel', NODE_FINISH_WITHDRAWN)}\n\n${tag('user', 'add tests')}`, fromUser: true });
    await say(steps, { kind: 'message', nodeId: g.id, text: 'hello g' });
    expect(steps.chatNoteFor(k.id)).toBeDefined();

    // k ends before its next turn: its mail and the note on its children go; the user hears their message was lost.
    transitionNode(db, k.id, 'failed', { error: 'boom' });
    steps.parentEnded(k.id);
    expect(steps.mailFor(k.id)).toBeNull();
    expect(steps.chatNoteFor(k.id)).toBeUndefined();
    expect(f.notices).toEqual(['Your message to node k was not delivered because it ended (failed).']);
    // Leading no sub-plan now, k gets no note on its children any more, not even once it leads again (reopened).
    f.parents.delete(k.id);
    steps.heard({ kind: 'human', nodeId: g.id, apply: () => ({ text: tag('user', 'yes'), note: chatAnswer('g', 'Proceed?', 'yes') }) });
    f.parents.add(k.id);
    expect(steps.chatNoteFor(k.id)).toBeUndefined();
    // Mail with none of the user's own words goes without a notice.
    steps.heard({ kind: 'human', nodeId: m.id, apply: () => ({ text: 'm: approved' }) });
    steps.parentEnded(m.id);
    expect(steps.mailFor(m.id)).toBeNull();
    expect(f.notices).toHaveLength(1);
  });
});

describe('StepIn retune', () => {
  it('is refused on a review node', async () => {
    const f = fake();
    const m = node(null, 'master', 0, 'running');
    f.parents.add(m.id);
    const w = node(m.id, 'w', 1, 'running');
    const review = createNode(db, { taskId, parentId: w.id, role: 'reviewer', vendor: 'codex', model: null, brief: 'review', cwd: tmp, key: 'w-review', depth: 2, kind: 'review' });
    for (const s of PATH.running!) transitionNode(db, review.id, s);
    const steps = new StepIn(f.host);
    expect(await say(steps, { kind: 'retune', nodeId: review.id, edits: { effort: 'high' } })).toEqual({ ok: false, text: REVIEW_NODE_MESSAGE_ONLY });
    expect(getNode(db, review.id)).toMatchObject({ effort: null });
  });

  it('changes only what is given, on a node not started yet too', async () => {
    const f = fake();
    const m = node(null, 'master', 0, 'running');
    f.parents.add(m.id);
    const n = createNode(db, { taskId, parentId: m.id, role: 'worker', vendor: 'claude', model: 'sonnet', effort: 'low', brief: 'b', cwd: tmp, key: 'n', title: 'N', depth: 1 });
    const steps = new StepIn(f.host);
    expect(await say(steps, { kind: 'retune', nodeId: n.id, edits: { effort: 'high' } })).toEqual({
      ok: true, text: 'Node n uses effort high from its next turn; its work and conversation are kept.',
    });
    expect(getNode(db, n.id)).toMatchObject({ model: 'sonnet', effort: 'high', version: 1 });
  });

  it('resets a kept effort the new model does not support, and says so; an explicit effort is checked strictly', async () => {
    const f = fake(catalogWith([codexModel('gpt-a', ['low']), codexModel('gpt-b', ['low', 'high'])]));
    const m = node(null, 'master', 0, 'running');
    f.parents.add(m.id);
    const n = createNode(db, { taskId, parentId: m.id, role: 'worker', vendor: 'codex', model: 'gpt-b', effort: 'high', brief: 'b', cwd: tmp, key: 'n', title: 'N', depth: 1 });
    const steps = new StepIn(f.host);
    const why = ' Its effort was reset to the default because codex model "gpt-a" does not support "high".';
    expect(await say(steps, { kind: 'retune', nodeId: n.id, edits: { effort: 'medium' } })).toMatchObject({ ok: false });
    expect(await say(steps, { kind: 'retune', nodeId: n.id, edits: { model: 'gpt-a' } })).toEqual({
      ok: true, text: `Node n uses model gpt-a from its next turn; its work and conversation are kept.${why}`,
    });
    expect(getNode(db, n.id)).toMatchObject({ model: 'gpt-a', effort: null });
    expect(steps.chatNoteFor(m.id)).toContain(`The user switched n to model gpt-a, keeping its work.${why}`);
    expect(listEvents(db, n.id).map((e) => e.event)).toContainEqual({
      kind: 'notice', level: 'info', message: `The user switched to model gpt-a, keeping the work so far.${why}`,
    });
  });

  it('words a retune to the default model as "the default model" when it resets the effort', async () => {
    const f = fake(catalogWith([codexModel('gpt-b', ['low', 'high'])], ['low']));
    const m = node(null, 'master', 0, 'running');
    f.parents.add(m.id);
    const n = createNode(db, { taskId, parentId: m.id, role: 'worker', vendor: 'codex', model: 'gpt-b', effort: 'high', brief: 'b', cwd: tmp, key: 'n', title: 'N', depth: 1 });
    const steps = new StepIn(f.host);
    const why = ' Its effort was reset to the default because codex default model does not support "high".';
    const r = await say(steps, { kind: 'retune', nodeId: n.id, edits: { model: null } });
    expect(r).toMatchObject({ ok: true });
    expect(JSON.stringify(r)).not.toContain('"null"');
    expect(steps.chatNoteFor(m.id)).toContain(why.trim());
    expect(listEvents(db, n.id).map((e) => e.event)).toContainEqual(expect.objectContaining({ kind: 'notice', message: expect.stringContaining(why.trim()) }));
  });
});

describe('the master role', () => {
  it('a rerun cannot give a node the master role', async () => {
    const f = fake();
    const m = node(null, 'master', 0, 'running');
    f.parents.add(m.id);
    const a = node(m.id, 'a', 1, 'running');
    const steps = new StepIn(f.host);
    const r = await say(steps, { kind: 'rerun', nodeId: a.id, edits: { role: 'orchestrator' } });
    expect(r.ok).toBe(false);
    expect(r.text).toContain('master');
    expect(getNode(db, a.id)).toMatchObject({ version: 1, status: 'running' });
    expect(f.launched).toEqual([]);
  });
});

import { afterEach, beforeEach, expect, test } from 'vitest';
import type { EventsPage, GraphMetricsJson, HumanRequestView, TaskSnapshot, TaskSummary } from '../../src/server/apiTypes.js';
import { addEdge, appendEvent, createHumanRequest, createNode, createTask, resolveHumanRequest, setTaskMerged, setTaskPlan,
  setTaskStatus, transitionNode, updateNode } from '../../src/store/repo.js';
import { api, startHarness, type Harness } from './harness.js';

let h: Harness;
beforeEach(async () => { h = await startHarness(); });
afterEach(async () => { await h.close(); });

const run = (id: string): void => { for (const s of ['approved', 'queued', 'running'] as const) transitionNode(h.db, id, s); };

function mkTask(): { taskId: string; master: string } {
  const taskId = createTask(h.db, { title: 'Demo 任务', description: 'd', repoPath: h.tmp, mode: 'graph' }).id;
  const master = createNode(h.db, { taskId, parentId: null, role: 'orchestrator', vendor: 'claude', model: 'opus', brief: 'b', cwd: h.tmp, key: 'master', title: 'Master' }).id;
  return { taskId, master };
}

test('task snapshot: progress, cost, edges, open requests', async () => {
  const { taskId, master } = mkTask();
  const a = createNode(h.db, { taskId, parentId: master, role: 'worker', vendor: 'codex', model: null, brief: 'b', cwd: h.tmp, key: 'a', title: 'A', depth: 1 }).id;
  const b = createNode(h.db, { taskId, parentId: master, role: 'worker', vendor: 'claude', model: null, brief: 'b', cwd: h.tmp, key: 'b', title: 'B', depth: 1, readOnly: true }).id;
  addEdge(h.db, { taskId, from: master, to: a, kind: 'dispatch' });
  addEdge(h.db, { taskId, from: master, to: b, kind: 'dispatch' });
  addEdge(h.db, { taskId, from: b, to: a, kind: 'depends_on' });
  run(a);
  appendEvent(h.db, a, { kind: 'usage', inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd: 0.25 });
  appendEvent(h.db, a, { kind: 'usage', inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd: 0.5 });
  transitionNode(h.db, a, 'verifying');
  transitionNode(h.db, a, 'done');
  const req = createHumanRequest(h.db, { taskId, nodeId: b, kind: 'question', detail: { question: 'Which?' } });
  const closed = createHumanRequest(h.db, { taskId, nodeId: null, kind: 'approval', approvalKind: 'final_merge', detail: { text: 'x' } });
  resolveHumanRequest(h.db, closed.id, { approved: true });

  const snap = (await api(h, `/api/tasks/${taskId}`)).json as TaskSnapshot;
  expect(snap.task).toMatchObject({ id: taskId, title: 'Demo 任务', status: 'running', repoPath: h.tmp, doneNodes: 1, totalNodes: 2,
    costUsd: 0.75, error: null, mergedToTarget: null });
  const na = snap.nodes.find((n) => n.id === a)!;
  expect(na).toMatchObject({ key: 'a', status: 'done', costUsd: 0.75, superseded: false, stale: false, hasOpenRequest: false, dependsOn: [] });
  expect(na.durationMs).toBeGreaterThanOrEqual(0);
  const nb = snap.nodes.find((n) => n.id === b)!;
  expect(nb).toMatchObject({ readOnly: true, dependsOn: [a], hasOpenRequest: true, costUsd: null, durationMs: null });
  expect(snap.edges).toHaveLength(3);
  expect(snap.requests.map((r: HumanRequestView) => r.id)).toEqual([req.id]);
  expect(snap.estimateUsd).toBeNull();

  const list = (await api(h, '/api/tasks')).json as TaskSummary[];
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ id: taskId, doneNodes: 1, totalNodes: 2, costUsd: 0.75 });
  expect((await api(h, '/api/tasks/nope')).status).toBe(404);
});

test('stale flag after a dependency rerun', async () => {
  const { taskId, master } = mkTask();
  const mk = (key: string, extra: { version?: number; supersedes?: string } = {}): string =>
    createNode(h.db, { taskId, parentId: master, role: 'worker', vendor: 'claude', model: null, brief: 'b', cwd: h.tmp, key, title: key, depth: 1, ...extra }).id;
  const dep = mk('dep');
  const user = mk('user');
  addEdge(h.db, { taskId, from: user, to: dep, kind: 'depends_on' });
  for (const id of [dep, user]) { run(id); transitionNode(h.db, id, 'verifying'); transitionNode(h.db, id, 'done'); }
  await new Promise((r) => setTimeout(r, 5));
  const dep2 = mk('dep', { version: 2, supersedes: dep });

  const snap = (await api(h, `/api/tasks/${taskId}`)).json as TaskSnapshot;
  const get = (id: string) => snap.nodes.find((n) => n.id === id)!;
  expect(get(dep)).toMatchObject({ superseded: true, stale: false });
  expect(get(dep2)).toMatchObject({ superseded: false, stale: false, version: 2 });
  expect(get(user)).toMatchObject({ stale: true });
  expect(snap.task.totalNodes).toBe(2); // user and dep v2: neither the master nor the superseded version counts
});

test('estimateUsd: open plan_review plan first, then the accepted plan, else null', async () => {
  const { taskId, master } = mkTask();
  // History: one done child of claude costing 2.
  const w = createNode(h.db, { taskId, parentId: master, role: 'worker', vendor: 'claude', model: null, brief: 'b', cwd: h.tmp, key: 'w', title: 'w', depth: 1 }).id;
  run(w);
  appendEvent(h.db, w, { kind: 'usage', inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd: 2 });
  transitionNode(h.db, w, 'verifying'); transitionNode(h.db, w, 'done');
  const node = (key: string) => ({ key, title: key, goal: 'g', deliverables: 'd', doneCommands: ['true'] });
  setTaskPlan(h.db, taskId, JSON.stringify({ nodes: [node('a')] }));
  expect(((await api(h, `/api/tasks/${taskId}`)).json as TaskSnapshot).estimateUsd).toBe(2);
  createHumanRequest(h.db, { taskId, nodeId: master, kind: 'plan_review', detail: { plan: { nodes: [node('a'), node('b'), node('c')] }, estimateUsd: 99 } });
  expect(((await api(h, `/api/tasks/${taskId}`)).json as TaskSnapshot).estimateUsd).toBe(6);
});

test('events are paged with a cursor and a limit', async () => {
  const { master } = mkTask();
  for (let i = 0; i < 2500; i++) appendEvent(h.db, master, { kind: 'assistant_text', text: `m${i}` });
  const page = async (q: string): Promise<EventsPage> => (await api(h, `/api/nodes/${master}/events${q}`)).json as EventsPage;

  const p1 = await page('?after=0&limit=1000');
  expect(p1.events).toHaveLength(1000);
  expect(p1.events[0]!.seq).toBe(1);
  expect(p1.nextAfter).toBe(1000);
  const p2 = await page(`?after=${p1.nextAfter}&limit=1000`);
  expect(p2.events[0]!.seq).toBe(1001);
  expect(p2.nextAfter).toBe(2000);
  const p3 = await page(`?after=${p2.nextAfter}&limit=1000`);
  expect(p3.events).toHaveLength(500);
  expect(p3.nextAfter).toBeNull();

  // Exactly full last page: no phantom next page.
  expect((await page('?after=1500&limit=1000')).nextAfter).toBeNull();
});

test('events page backward from the tail with before / prevBefore', async () => {
  const { master } = mkTask();
  for (let i = 0; i < 2500; i++) appendEvent(h.db, master, { kind: 'assistant_text', text: `m${i}` });
  const page = async (q: string): Promise<EventsPage> => (await api(h, `/api/nodes/${master}/events${q}`)).json as EventsPage;
  const seqs = (p: EventsPage): number[] => p.events.map((e) => e.seq);

  const t = await page('?limit=500');
  expect([seqs(t)[0], seqs(t).at(-1)]).toEqual([2001, 2500]);
  expect(t.prevBefore).toBe(2001);
  expect(t.nextAfter).toBeNull();
  const p2 = await page('?before=2001&limit=500');
  expect([seqs(p2)[0], seqs(p2).at(-1)]).toEqual([1501, 2000]);
  expect(p2.prevBefore).toBe(1501);
  const last = await page('?before=501&limit=500');
  expect([seqs(last)[0], seqs(last).at(-1)]).toEqual([1, 500]);
  expect(last.prevBefore).toBeNull(); // reaching the start
  const exact = await page('?before=1&limit=500');
  expect(exact.events).toEqual([]);
  expect(exact.prevBefore).toBeNull();
  expect((await api(h, `/api/nodes/${master}/events?after=1&before=5`)).status).toBe(400);
});

test('events: default limit is 200, the maximum 1000 (clamped); bad numbers are 400', async () => {
  const { master } = mkTask();
  for (let i = 0; i < 1100; i++) appendEvent(h.db, master, { kind: 'assistant_text', text: `m${i}` });
  const page = async (q: string): Promise<EventsPage> => (await api(h, `/api/nodes/${master}/events${q}`)).json as EventsPage;
  const d = await page('?after=0');
  expect(d.events).toHaveLength(200);
  expect(d.nextAfter).toBe(200);
  const over = await page('?after=0&limit=5000');
  expect(over.events).toHaveLength(1000);
  expect(over.nextAfter).toBe(1000);
  const tail = await page('');
  expect(tail.events).toHaveLength(200); // no cursor: the latest 200
  expect(tail.events[0]!.seq).toBe(901);
  expect((await page('?limit=5000')).events).toHaveLength(1000);
  expect((await api(h, `/api/nodes/${master}/events?before=-1`)).status).toBe(400);
  expect((await api(h, `/api/nodes/${master}/events?limit=0`)).status).toBe(400);
  expect((await api(h, `/api/nodes/${master}/events?limit=abc`)).status).toBe(400);
  expect((await api(h, `/api/nodes/${master}/events?after=-1`)).status).toBe(400);
});

test.each([
  ['done and merged', 'done', true, true],
  ['done, not merged', 'done', false, false],
  ['failed', 'failed', false, false],
  ['canceled', 'canceled', false, false],
] as const)('merge outcome is the recorded one: %s', async (_label, status, merged, expected) => {
  const { taskId } = mkTask();
  setTaskStatus(h.db, taskId, status);
  setTaskMerged(h.db, taskId, merged);
  expect(((await api(h, `/api/tasks/${taskId}`)).json as TaskSnapshot).task.mergedToTarget).toBe(expected);
  expect(((await api(h, `/api/tasks/${taskId}/metrics`)).json as GraphMetricsJson).mergedToTarget).toBe(expected);
});

test('merge outcome: unknown (null) for a running task and a legacy row; metrics say false', async () => {
  const { taskId } = mkTask();
  expect(((await api(h, `/api/tasks/${taskId}`)).json as TaskSnapshot).task.mergedToTarget).toBeNull();
  setTaskStatus(h.db, taskId, 'done'); // an older run: finished, but the outcome column was never written
  expect(((await api(h, `/api/tasks/${taskId}`)).json as TaskSnapshot).task.mergedToTarget).toBeNull();
  expect(((await api(h, `/api/tasks/${taskId}/metrics`)).json as GraphMetricsJson).mergedToTarget).toBe(false);
});

test('metrics endpoint reports a task from the database', async () => {
  const { taskId, master } = mkTask();
  appendEvent(h.db, master, { kind: 'usage', inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, costUsd: 1 });
  updateNode(h.db, master, { summary: 'sum' });
  const r = await api(h, `/api/tasks/${taskId}/metrics`);
  expect(r.status).toBe(200);
  expect(r.json).toMatchObject({ taskId, mode: 'graph', status: 'running', totals: { inputTokens: 10, costUsd: 1 } });
  expect((await api(h, '/api/tasks/nope/metrics')).status).toBe(404);
});

test("the snapshot carries NodeView.effort and the task's vendors", async () => {
  const taskId = createTask(h.db, { title: 'T', description: 'd', repoPath: h.tmp, mode: 'graph', vendors: ['claude', 'codex'] }).id;
  const master = createNode(h.db, { taskId, parentId: null, role: 'orchestrator', vendor: 'claude', model: 'opus', effort: 'high', brief: 'b', cwd: h.tmp, key: 'master', title: 'M' }).id;
  const w = createNode(h.db, { taskId, parentId: master, role: 'worker', vendor: 'codex', model: null, brief: 'b', cwd: h.tmp, key: 'w', title: 'W', depth: 1 }).id;
  const snap = (await api(h, `/api/tasks/${taskId}`)).json as TaskSnapshot;
  expect(snap.task.vendors).toEqual(['claude', 'codex']);
  expect(snap.nodes.find((n) => n.id === master)!.effort).toBe('high');
  expect(snap.nodes.find((n) => n.id === w)!.effort).toBeNull();
  const old = mkTask();
  expect(((await api(h, `/api/tasks/${old.taskId}`)).json as TaskSnapshot).task.vendors).toBeNull();
});

import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb, type Db } from '../../src/store/db.js';
import { addEdge, appendEvent, appendLedger, countMetrics, createNode, createTask, getNode, getTask, listEdges, listEvents,
  listLedger, listNodes, recordMetric, repointDependencies, setTaskGitInfo, setTaskPlan, setTaskStatus, transitionNode, updateNode } from '../../src/store/repo.js';
import { IllegalTransitionError } from '../../src/core/stateMachine.js';

let tmp: string;
let f: string;
let db: Db | undefined;

beforeEach(() => {
  tmp = path.join(os.tmpdir(), `测试 目录 ${crypto.randomUUID()}`);
  fs.mkdirSync(tmp, { recursive: true });
  f = path.join(tmp, 'ga.db');
});
afterEach(() => {
  try { db?.close(); } catch { /* already closed */ }
  db = undefined;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function setup() {
  db = openDb(f);
  const d = db;
  const t = createTask(d, { title: 't', description: 'd', repoPath: 'D:/仓库', mode: 'single-claude' });
  const mk = () => createNode(d, { taskId: t.id, parentId: null, role: 'r', vendor: 'claude', model: null, brief: 'b', cwd: 'D:/仓库' });
  return { d, t, n: mk(), other: mk() };
}

test('opens db in a directory whose name has spaces and Chinese', () => {
  const p = path.join(tmp, '测试 目录', 'ga.db');
  db = openDb(p);
  expect(fs.existsSync(p)).toBe(true);
});

test('openDb is idempotent on the same file', () => {
  openDb(f).close();
  expect(() => { db = openDb(f); }).not.toThrow();
});

test('task and node round-trip with Chinese text', () => {
  db = openDb(f);
  const t = createTask(db, { title: '登录功能', description: '给 todo 应用加登录', repoPath: 'D:/仓库', mode: 'single-claude' });
  const n = createNode(db, { taskId: t.id, parentId: null, role: 'general-engineer', vendor: 'claude', model: null, brief: '实现登录页', cwd: 'D:/仓库' });
  expect(getTask(db, t.id)?.title).toBe('登录功能');
  expect(getTask(db, t.id)?.status).toBe('running');
  expect(getNode(db, n.id)).toMatchObject({ status: 'pending', version: 1, brief: '实现登录页' });
  setTaskStatus(db, t.id, 'failed', 'x');
  expect(getTask(db, t.id)).toMatchObject({ status: 'failed', error: 'x' });
  expect(getTask(db, t.id)?.finishedAt).not.toBeNull();
});

test('transitionNode applies legal transitions and sets finishedAt on terminal', () => {
  const { d, n } = setup();
  for (const s of ['approved', 'queued', 'running', 'failed'] as const) transitionNode(d, n.id, s, s === 'failed' ? { error: 'boom' } : undefined);
  expect(getNode(d, n.id)).toMatchObject({ status: 'failed', error: 'boom' });
  expect(getNode(d, n.id)?.finishedAt).not.toBeNull();
});

test('transitionNode rejects illegal transition and leaves row unchanged', () => {
  const { d, n } = setup();
  expect(() => transitionNode(d, n.id, 'running')).toThrow(IllegalTransitionError);
  expect(getNode(d, n.id)?.status).toBe('pending');
});

test('appendEvent assigns per-node seq starting at 1', () => {
  const { d, n, other } = setup();
  expect(appendEvent(d, n.id, { kind: 'assistant_text', text: 'a' })).toBe(1);
  expect(appendEvent(d, n.id, { kind: 'assistant_text', text: 'b' })).toBe(2);
  expect(appendEvent(d, other.id, { kind: 'assistant_text', text: 'c' })).toBe(1);
  expect(listEvents(d, n.id).map(e => e.event)).toEqual([{ kind: 'assistant_text', text: 'a' }, { kind: 'assistant_text', text: 'b' }]);
});

function graphSetup() {
  db = openDb(f);
  const d = db;
  const t = createTask(d, { title: 't', description: 'd', repoPath: 'D:/仓库', mode: 'graph' });
  const m = createNode(d, { taskId: t.id, parentId: null, role: 'manager', vendor: 'claude', model: null, brief: 'm', cwd: tmp });
  const n = createNode(d, { taskId: t.id, parentId: m.id, role: 'general-engineer', vendor: 'codex', model: null,
    brief: 'b', cwd: tmp, key: 'api', title: 'API', depth: 1, doneCommands: ['npm test'] });
  return { d, t, m, n };
}

test('graph nodes round-trip plan fields', () => {
  const { d, n } = graphSetup();
  expect(getNode(d, n.id)).toMatchObject({ key: 'api', title: 'API', depth: 1, readOnly: false,
    doneCommands: ['npm test'], gateAttempts: 0, branch: null, supersedes: null, version: 1, summary: null, baseCommit: null });
});
test('plain createNode reproduces Plan 1 defaults; listNodes is in creation order', () => {
  const { d, t, m, n } = graphSetup();
  expect(m).toMatchObject({ key: null, title: '', depth: 0, readOnly: false, doneCommands: [], version: 1 });
  expect(listNodes(d, t.id).map(x => x.id)).toEqual([m.id, n.id]);
});
test('updateNode patches only the given fields', () => {
  const { d, n } = graphSetup();
  const u = updateNode(d, n.id, { branch: 'trellis/x/api-v1', gateAttempts: 2 });
  expect(u).toMatchObject({ branch: 'trellis/x/api-v1', gateAttempts: 2, brief: 'b', key: 'api' });
});
test('updateNode can clear an error with null', () => {
  const { d, n } = graphSetup();
  transitionNode(d, n.id, 'needs_attention', { error: 'boom' });
  expect(getNode(d, n.id)!.error).toBe('boom');
  expect(updateNode(d, n.id, { error: null }).error).toBeNull();
});
test('edges, ledger and metrics are stored per task', () => {
  const { d, t, m, n: a } = graphSetup();
  const b = createNode(d, { taskId: t.id, parentId: m.id, role: 'r', vendor: 'claude', model: null, brief: 'b', cwd: tmp });
  addEdge(d, { taskId: t.id, from: b.id, to: a.id, kind: 'depends_on' });
  expect(listEdges(d, t.id)).toEqual([{ from: b.id, to: a.id, kind: 'depends_on' }]);
  recordMetric(d, { taskId: t.id, kind: 'gate_fail' });
  recordMetric(d, { taskId: t.id, nodeId: a.id, kind: 'gate_fail', detail: { n: 1 } });
  const c = countMetrics(d, t.id);
  expect(c.gate_fail).toBe(2); expect(c.stall).toBe(0);
  appendLedger(d, { taskId: t.id, parentNodeId: m.id, round: 1, source: 'kernel',
    entry: { satisfied: false, looping: false, progressing: true, next: 'wait' } });
  expect(listLedger(d, t.id, m.id)).toHaveLength(1);
  expect(listLedger(d, t.id, m.id)[0]).toMatchObject({ round: 1, source: 'kernel', entry: { next: 'wait' } });
});
test('repointDependencies only moves edges of nodes that have not started', () => {
  const { d, t, m, n: a } = graphSetup();
  const mk = () => createNode(d, { taskId: t.id, parentId: m.id, role: 'r', vendor: 'claude', model: null, brief: 'b', cwd: tmp });
  const queued = mk(), running = mk(), a2 = mk();
  transitionNode(d, queued.id, 'approved'); transitionNode(d, queued.id, 'queued');
  transitionNode(d, running.id, 'approved'); transitionNode(d, running.id, 'queued'); transitionNode(d, running.id, 'running');
  addEdge(d, { taskId: t.id, from: queued.id, to: a.id, kind: 'depends_on' });
  addEdge(d, { taskId: t.id, from: running.id, to: a.id, kind: 'depends_on' });
  addEdge(d, { taskId: t.id, from: m.id, to: a.id, kind: 'dispatch' });
  expect(repointDependencies(d, a.id, a2.id)).toBe(1);
  expect(listEdges(d, t.id)).toEqual(expect.arrayContaining([
    { from: queued.id, to: a2.id, kind: 'depends_on' },
    { from: running.id, to: a.id, kind: 'depends_on' },
    { from: m.id, to: a.id, kind: 'dispatch' },
  ]));
});
test('repointDependencies merges a dependent that already depends on the new node instead of throwing', () => {
  const { d, t, m, n: a } = graphSetup();
  const mk = () => createNode(d, { taskId: t.id, parentId: m.id, role: 'r', vendor: 'claude', model: null, brief: 'b', cwd: tmp });
  const both = mk(), other = mk(), a2 = mk();
  for (const x of [both, other]) { transitionNode(d, x.id, 'approved'); transitionNode(d, x.id, 'queued'); }
  addEdge(d, { taskId: t.id, from: both.id, to: a.id, kind: 'depends_on' });
  addEdge(d, { taskId: t.id, from: both.id, to: a2.id, kind: 'depends_on' });
  addEdge(d, { taskId: t.id, from: other.id, to: a.id, kind: 'depends_on' });
  expect(repointDependencies(d, a.id, a2.id)).toBe(2);
  expect(listEdges(d, t.id)).toEqual([
    { from: both.id, to: a2.id, kind: 'depends_on' },
    { from: other.id, to: a2.id, kind: 'depends_on' },
  ]);
});
test('createTask accepts graph mode; git info and plan are stored', () => {
  const { d, t } = graphSetup();
  expect(t.mode).toBe('graph');
  expect(t).toMatchObject({ targetBranch: null, baseCommit: null, planJson: null });
  setTaskGitInfo(d, t.id, { targetBranch: 'main', baseCommit: 'abc' });
  setTaskPlan(d, t.id, '{"nodes":[]}');
  expect(getTask(d, t.id)).toMatchObject({ targetBranch: 'main', baseCommit: 'abc', planJson: '{"nodes":[]}' });
});

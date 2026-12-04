import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { AgentEvent, MetricKind, NodeRecord } from '../../src/core/types.js';
import { computeGraphMetrics } from '../../src/graph/metrics.js';
import type { GraphRunResult } from '../../src/graph/orchestrator.js';
import { finishAsk, insertAsk } from '../../src/channels/store.js';
import { openDb, type Db } from '../../src/store/db.js';
import { insertReview, setFindingVerdict } from '../../src/review/store.js';
import type { ReviewFinding } from '../../src/review/types.js';
import { appendEvent, createNode, createTask, recordMetric, setTaskReview, transitionNode } from '../../src/store/repo.js';

let tmp: string;
let db: Db;

beforeEach(() => {
  tmp = path.join(os.tmpdir(), `指标 metrics ${crypto.randomUUID()}`);
  fs.mkdirSync(tmp, { recursive: true });
  db = openDb(path.join(tmp, 'trellis.db'));
});
afterEach(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const usage = (inputTokens: number, outputTokens: number, cachedInputTokens: number, costUsd: number | null): AgentEvent =>
  ({ kind: 'usage', inputTokens, outputTokens, cachedInputTokens, costUsd });
const tool = (name: string): AgentEvent => ({ kind: 'tool_call', id: name, name, input: {} });
const turn: AgentEvent = { kind: 'turn_completed', ok: true };

function mkTask(): { taskId: string; node: (key: string, vendor: 'claude' | 'codex', parent: NodeRecord | null, events: AgentEvent[]) => NodeRecord } {
  const taskId = createTask(db, { title: 'Demo', description: 'd', repoPath: 'D:/仓库 一', mode: 'graph' }).id;
  return {
    taskId,
    node: (key, vendor, parent, events) => {
      const n = createNode(db, {
        taskId, parentId: parent?.id ?? null, role: parent ? 'worker' : 'orchestrator', vendor,
        model: vendor === 'claude' ? 'opus' : null, brief: 'b', cwd: `D:/wt/${key}`, key, title: `Title ${key}`, depth: parent ? 1 : 0,
      });
      for (const e of events) appendEvent(db, n.id, e);
      return n;
    },
  };
}
const metric = (taskId: string, kind: MetricKind, times: number, nodeId?: string): void => {
  for (let i = 0; i < times; i++) recordMetric(db, { taskId, kind, ...(nodeId ? { nodeId } : {}) });
};
const result = (taskId: string, masterNodeId: string, over: Partial<GraphRunResult> = {}): GraphRunResult =>
  ({ taskId, masterNodeId, status: 'done', summary: 'all done', mergedToTarget: true, keptWorktrees: false, ...over });

test('aggregates node metrics and counters', () => {
  const { taskId, node } = mkTask();
  const master = node('master', 'claude', null, [tool('mcp__trellis__plan_submit'), usage(100, 10, 50, 0.5), turn]);
  const a = node('a', 'codex', master, [tool('shell'), { kind: 'file_change', path: 'calc.py', op: 'create_or_overwrite' },
    usage(200, 20, 0, null), turn, usage(300, 30, 100, null), turn]);
  const b = node('b', 'claude', master, [tool('Write'), tool('Bash'), usage(400, 40, 0, 0.25), turn]);
  for (const n of [master, a, b]) for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, n.id, s);
  transitionNode(db, a.id, 'failed', { error: 'gate failed' });
  metric(taskId, 'reopen', 1, a.id);
  metric(taskId, 'rerun', 1, b.id);
  metric(taskId, 'auto_approval', 2);
  metric(taskId, 'kernel_nudge', 1, master.id);
  metric(taskId, 'gate_fail', 3, a.id);
  metric(taskId, 'merge_conflict', 1);
  metric(taskId, 'ask_human', 1, b.id);
  metric(taskId, 'stall', 1, master.id);
  metric(taskId, 'replan', 1, master.id);
  metric(taskId, 'node_added', 2);
  metric(taskId, 'human_nudge', 2, a.id);
  metric(taskId, 'user_intervention', 3);
  // Another task in the same database must not leak into this one.
  const other = mkTask();
  other.node('master', 'claude', null, [usage(9999, 9999, 0, 9), tool('x'), turn]);
  metric(other.taskId, 'reopen', 5);

  const m = computeGraphMetrics(db, result(taskId, master.id), 0, 1000);
  expect(m).toMatchObject({
    taskId, mode: 'graph', status: 'done', durationMs: 1000, error: null, mergedToTarget: true, keptWorktrees: false,
    summary: 'all done',
  });
  expect(m.totals).toEqual({ turns: 4, inputTokens: 1000, outputTokens: 100, cachedInputTokens: 150, costUsd: 0.75,
    toolCalls: 4, fileChanges: 1 });
  expect(m.counters).toMatchObject({ humanNudges: 2, userInterventions: 3, reworks: 2, autoApprovals: 2 });
  expect(m.counters).toEqual({ humanNudges: 2, userInterventions: 3, kernelNudges: 1, autoApprovals: 2, askHuman: 1, gateFailures: 3,
    mergeConflicts: 1, reworks: 2, stalls: 1, replans: 1, nodesAdded: 2 });
  expect(m.nodes.map((n) => n.key)).toEqual(['master', 'a', 'b']);
  expect(m.nodes[0]).toMatchObject({ nodeId: master.id, key: 'master', title: 'Title master', parentId: null, depth: 0,
    vendor: 'claude', model: 'opus', version: 1, status: 'running', gateAttempts: 0 });
  expect(m.nodes[1]).toMatchObject({ nodeId: a.id, parentId: master.id, depth: 1, vendor: 'codex', model: null, status: 'failed' });
  // Each node's metrics come from its own events only.
  expect(m.nodes[1]!.metrics).toMatchObject({ turns: 2, inputTokens: 500, outputTokens: 50, cachedInputTokens: 100,
    costUsd: null, toolCalls: 1, fileChanges: 1 });
  expect(m.nodes[2]!.metrics).toMatchObject({ turns: 1, inputTokens: 400, costUsd: 0.25, toolCalls: 2, fileChanges: 0 });
});

test('a node runs from its first event to its finish (or its last event); a node that never ran has zero metrics', () => {
  const { taskId, node } = mkTask();
  const master = node('master', 'claude', null, [turn, turn]);
  const a = node('a', 'codex', master, [turn, turn]);
  const idle = node('idle', 'codex', master, []);
  const setAt = (n: NodeRecord, seq: number, iso: string): void => {
    db.prepare('UPDATE events SET at = ? WHERE node_id = ? AND seq = ?').run(iso, n.id, seq);
  };
  setAt(master, 1, '2026-12-01T10:00:00.000Z');
  setAt(master, 2, '2026-12-01T10:00:07.500Z'); // master not finished: its last event ends it
  setAt(a, 1, '2026-12-01T10:00:01.000Z');
  setAt(a, 2, '2026-12-01T10:00:03.000Z');
  db.prepare('UPDATE nodes SET finished_at = ? WHERE id = ?').run('2026-12-01T10:00:05.000Z', a.id); // gate ran after the turn

  const m = computeGraphMetrics(db, result(taskId, master.id), 0, 1000);
  expect(m.nodes.map((n) => [n.key, n.metrics.durationMs])).toEqual([['master', 7500], ['a', 4000], ['idle', 0]]);
  expect(m.nodes[2]!.metrics).toEqual({ durationMs: 0, turns: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0,
    costUsd: null, toolCalls: 0, fileChanges: 0 });
});

test('costUsd is null when no node reports a cost; status, error and flags come from the result', () => {
  const { taskId, node } = mkTask();
  const master = node('master', 'codex', null, [usage(10, 1, 0, null), turn]);
  node('a', 'codex', master, [usage(20, 2, 0, null), turn]);
  const m = computeGraphMetrics(db, result(taskId, master.id, {
    status: 'failed', error: 'master reported failure', mergedToTarget: false, keptWorktrees: true, summary: undefined,
  }), 5000, 12000);
  expect(m).toMatchObject({ status: 'failed', error: 'master reported failure', mergedToTarget: false, keptWorktrees: true,
    summary: null, durationMs: 7000 });
  expect(m.totals.costUsd).toBeNull();
  expect(m.totals.inputTokens).toBe(30);
});

test('R4: a run refused before a task existed reports zero totals, no nodes and the error', () => {
  // A task in the database must not be picked up by the empty task id.
  const { node } = mkTask();
  node('master', 'claude', null, [usage(10, 1, 0, 1), turn]);
  const m = computeGraphMetrics(db, {
    taskId: '', masterNodeId: '', status: 'failed', error: 'repository has no commits; make an initial commit first',
    mergedToTarget: false, keptWorktrees: false,
  }, 100, 350);
  expect(m).toEqual({
    taskId: '', mode: 'graph', status: 'failed', durationMs: 250,
    error: 'repository has no commits; make an initial commit first', mergedToTarget: false, keptWorktrees: false, summary: null,
    totals: { turns: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: null, toolCalls: 0, fileChanges: 0 },
    counters: { humanNudges: 0, userInterventions: 0, kernelNudges: 0, autoApprovals: 0, askHuman: 0, gateFailures: 0, mergeConflicts: 0,
      reworks: 0, stalls: 0, replans: 0, nodesAdded: 0 },
    memory: { hits: 0, recurrences: 0, writes: 0, draftCostUsd: null },
    ownership: { overlaps: 0 },
    channels: { asks: 0, answered: 0, refused: 0, failed: 0, provisionalDecisions: 0, repeated: [] },
    waitCycles: 0, depth: { max: 0, byDepth: [] },
    review: { enabled: false, rounds: 0, flagged: 0, errors: 0, pairs: [] },
    nodes: [],
  });
});

test('metrics count memory hits, recurrences, writes and draft cost', () => {
  const { taskId } = mkTask();
  const base = { taskId, status: 'done' as const, mergedToTarget: false, keptWorktrees: false };
  expect(computeGraphMetrics(db, base, 0, 1).memory).toEqual({ hits: 0, recurrences: 0, writes: 0, draftCostUsd: null });
  for (const kind of ['memory_hit', 'memory_hit', 'memory_recurrence', 'memory_write'] as MetricKind[]) recordMetric(db, { taskId, kind });
  recordMetric(db, { taskId, kind: 'memory_draft', detail: { costUsd: 0.25 } });
  recordMetric(db, { taskId, kind: 'memory_draft', detail: { costUsd: null } });
  recordMetric(db, { taskId, kind: 'memory_draft', detail: { costUsd: 0.5 } });
  expect(computeGraphMetrics(db, base, 0, 1).memory).toEqual({ hits: 2, recurrences: 1, writes: 1, draftCostUsd: 0.75 });
});

test('metrics count ownership overlaps', () => {
  const { taskId } = mkTask();
  const base = { taskId, status: 'done' as const, mergedToTarget: false, keptWorktrees: false };
  expect(computeGraphMetrics(db, base, 0, 1).ownership).toEqual({ overlaps: 0 });
  metric(taskId, 'ownership_overlap', 2);
  expect(computeGraphMetrics(db, base, 0, 1).ownership).toEqual({ overlaps: 2 });
});

test('metrics count recorded wait cycles', () => {
  const { taskId } = mkTask();
  const base = { taskId, status: 'done' as const, mergedToTarget: false, keptWorktrees: false };
  expect(computeGraphMetrics(db, base, 0, 1).waitCycles).toBe(0);
  metric(taskId, 'wait_cycle', 2);
  expect(computeGraphMetrics(db, base, 0, 1).waitCycles).toBe(2);
});

test('metrics count asks by outcome and repeated pairs', () => {
  const { taskId, node } = mkTask();
  const master = node('master', 'claude', null, []);
  const a = node('ui', 'claude', master, []);
  const b = node('auth', 'codex', master, []);
  const base = { taskId, status: 'done' as const, mergedToTarget: false, keptWorktrees: false };
  expect(computeGraphMetrics(db, base, 0, 1).channels).toEqual({ asks: 0, answered: 0, refused: 0, failed: 0, provisionalDecisions: 0, repeated: [] });
  const add = (from: string, to: string | null, status: 'answered' | 'refused' | 'failed' | 'open', decisionId?: string): void => {
    const r = insertAsk(db, { taskId, fromNode: from, question: 'q' });
    finishAsk(db, r.id, { status, toNode: to, ...(decisionId ? { decisionId } : {}) });
  };
  add(a.id, b.id, 'answered', 'd1');
  add(a.id, b.id, 'failed');
  add(a.id, b.id, 'answered');
  add(b.id, a.id, 'answered');
  add(a.id, null, 'refused');
  insertAsk(db, { taskId, fromNode: a.id, question: 'still open' });
  expect(computeGraphMetrics(db, base, 0, 1).channels).toEqual({
    asks: 5, answered: 3, refused: 1, failed: 1, provisionalDecisions: 1, repeated: [{ from: 'ui', to: 'auth', count: 3 }],
  });
});

test('the review section counts rounds, flags, errors and pairs', () => {
  const { taskId, node } = mkTask();
  const master = node('master', 'claude', null, []);
  const a = node('a', 'claude', master, []);
  const b = node('b', 'codex', master, []);
  const base = { taskId, status: 'done' as const, mergedToTarget: false, keptWorktrees: false };
  expect(computeGraphMetrics(db, base, 0, 1).review).toEqual({ enabled: false, rounds: 0, flagged: 0, errors: 0, pairs: [] });
  setTaskReview(db, taskId, true);
  const red: ReviewFinding = { title: 't', detail: 'd', severity: 'red', command: 'npm test', confirmed: true, output: 'FAIL' };
  const comment: ReviewFinding = { title: 'c', detail: 'd', severity: 'comment' };
  const row = (w: NodeRecord, round: number, outcome: 'pass' | 'flag' | 'error', reviewer: [string, string | null], findings: ReviewFinding[] = []) =>
    insertReview(db, { taskId, reviewedNodeId: w.id, reviewNodeId: `r-${w.key}`, round, authorVendor: w.vendor, authorModel: w.model,
      reviewerVendor: reviewer[0], reviewerModel: reviewer[1], commit: 'c'.repeat(40), outcome, findings, addedFiles: [],
      error: outcome === 'error' ? 'the reviewer did not call review_submit, even after a reminder' : null });
  const flagged = row(a, 1, 'flag', ['codex', 'gpt-5.5'], [red, comment]);
  row(a, 2, 'pass', ['codex', 'gpt-5.5']);
  row(b, 1, 'error', ['claude', 'opus']);
  setFindingVerdict(db, flagged.id, 0, 'false');
  // Another task's reviews stay out.
  const other = mkTask();
  const o = other.node('o', 'claude', null, []);
  insertReview(db, { taskId: other.taskId, reviewedNodeId: o.id, reviewNodeId: 'r-o', round: 1, authorVendor: 'claude', authorModel: null,
    reviewerVendor: 'codex', reviewerModel: null, commit: 'c'.repeat(40), outcome: 'flag', findings: [red], addedFiles: [], error: null });
  expect(computeGraphMetrics(db, base, 0, 1).review).toEqual({
    enabled: true, rounds: 3, flagged: 1, errors: 1,
    pairs: [
      { author: 'claude:opus', reviewer: 'codex:gpt-5.5', firstRounds: 1, flagged: 1, disagreementRate: 1, reds: 1, userTrue: 0, userFalse: 1 },
      { author: 'codex:default', reviewer: 'claude:opus', firstRounds: 0, flagged: 0, disagreementRate: null, reds: 0, userTrue: 0, userFalse: 0 },
    ],
  });
  setTaskReview(db, taskId, false);
  expect(computeGraphMetrics(db, base, 0, 1).review.enabled).toBe(false);
});

test('metrics count work nodes per depth and the maximum depth', () => {
  const { taskId, node } = mkTask();
  const mk = (key: string, parent: NodeRecord, depth: number, extra: { kind?: 'review'; supersedes?: string } = {}): NodeRecord =>
    createNode(db, { taskId, parentId: parent.id, role: 'worker', vendor: 'claude', model: null, brief: 'b', cwd: `D:/wt/${key}`, key,
      title: key, depth, ...extra });
  const master = node('master', 'claude', null, []);
  const lead = mk('lead', master, 1);
  const old = mk('old', master, 1);
  mk('old', master, 1, { supersedes: old.id }); // current version of old; the first one is superseded
  mk('rev', master, 1, { kind: 'review' });
  mk('g1', lead, 2);
  mk('g2', lead, 2);
  const m = computeGraphMetrics(db, result(taskId, master.id), 0, 1);
  expect(m.depth).toEqual({ max: 2, byDepth: [{ depth: 1, nodes: 2 }, { depth: 2, nodes: 2 }] });
  const empty = mkTask();
  const only = empty.node('master', 'claude', null, []);
  expect(computeGraphMetrics(db, result(empty.taskId, only.id), 0, 1).depth).toEqual({ max: 0, byDepth: [] });
  expect(computeGraphMetrics(db, { ...result('', ''), status: 'failed' }, 0, 1).depth).toEqual({ max: 0, byDepth: [] });
});

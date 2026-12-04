import type { MetricKind, NodeMetrics, NodeRecord, NodeStatus, StoredEvent, TaskStatus } from '../core/types.js';
import { computeNodeMetrics } from '../run/metrics.js';
import type { Db } from '../store/db.js';
import { listAsks } from '../channels/store.js';
import { listReviews, reviewStats } from '../review/store.js';
import type { ReviewPairStats } from '../review/types.js';
import { countMetrics, getTask, listEvents, listNodes } from '../store/repo.js';
import type { GraphRunResult } from './orchestrator.js';

/** What the metrics need of a run: a finished run's result, or the same fields read back from the database. */
type MetricsSource = Pick<GraphRunResult, 'taskId' | 'mergedToTarget' | 'keptWorktrees'>
  & { status: TaskStatus; masterNodeId?: string; error?: string | undefined; summary?: string | undefined };

export interface GraphMetricsJson {
  taskId: string; mode: 'graph'; status: TaskStatus; durationMs: number; error: string | null;
  mergedToTarget: boolean; keptWorktrees: boolean; summary: string | null;
  totals: { turns: number; inputTokens: number; outputTokens: number; cachedInputTokens: number; costUsd: number | null;
    toolCalls: number; fileChanges: number };
  counters: { humanNudges: number; userInterventions: number; kernelNudges: number; autoApprovals: number; askHuman: number; gateFailures: number;
    mergeConflicts: number; reworks: number; stalls: number; replans: number; nodesAdded: number };
  memory: { hits: number; recurrences: number; writes: number; draftCostUsd: number | null };
  ownership: { overlaps: number };
  channels: { asks: number; answered: number; refused: number; failed: number; provisionalDecisions: number;
    repeated: { from: string; to: string; count: number }[] };
  waitCycles: number;
  /** Current work nodes per depth (the master's children are depth 1; review nodes, superseded versions and the master are left out). */
  depth: { max: number; byDepth: { depth: number; nodes: number }[] };
  /**
   * The cross-vendor review (§10): whether the run reviewed (`--no-review` turns it off), its rounds, the rounds with a
   * confirmed red flag and the rounds that gave no verdict, and the figures per (author, reviewer) model pair of this task.
   */
  review: { enabled: boolean; rounds: number; flagged: number; errors: number; pairs: ReviewPairStats[] };
  nodes: { nodeId: string; key: string | null; title: string; parentId: string | null; depth: number; vendor: string;
    model: string | null; version: number; status: NodeStatus; gateAttempts: number; metrics: NodeMetrics }[];
}

/**
 * Metrics of a task as the database knows them (a running task included); null for an unknown task. The merge
 * outcome is the one the run recorded; a task without one (still running, or recorded before it was kept) counts as
 * not merged, and its worktrees as kept once it has ended without a merge.
 */
export function computeGraphMetricsForTask(db: Db, taskId: string): GraphMetricsJson | null {
  const task = getTask(db, taskId);
  if (!task) return null;
  const master = listNodes(db, taskId).find((n) => n.parentId === null);
  const merged = task.mergedToTarget === true;
  const started = Date.parse(task.createdAt);
  const ended = task.finishedAt === null ? Date.now() : Date.parse(task.finishedAt);
  return computeGraphMetrics(db, {
    taskId, status: task.status, error: task.error ?? undefined, summary: master?.summary ?? undefined,
    mergedToTarget: merged, keptWorktrees: task.status !== 'running' && task.mergedToTarget === false,
  }, started, ended);
}

/** A node's span: from its first event to its finish (its last event while unfinished); 0 for a node that never ran. */
function nodeSpan(node: NodeRecord, events: StoredEvent[]): [number, number] {
  const first = events[0];
  const last = events[events.length - 1];
  if (!first || !last) return [0, 0];
  return [Date.parse(first.at), Date.parse(node.finishedAt ?? last.at)];
}

/**
 * Metrics of one graph run: per-node metrics from each node's own events, their totals, and the task's metric
 * counters. A run refused before its task existed (`taskId === ''`) has no nodes and zero totals.
 */
export function computeGraphMetrics(db: Db, result: MetricsSource, startedAtMs: number, endedAtMs: number): GraphMetricsJson {
  const nodes: GraphMetricsJson['nodes'] = [];
  if (result.taskId !== '') {
    for (const n of listNodes(db, result.taskId)) {
      const events = listEvents(db, n.id);
      const [start, end] = nodeSpan(n, events);
      nodes.push({
        nodeId: n.id, key: n.key, title: n.title, parentId: n.parentId, depth: n.depth, vendor: n.vendor, model: n.model,
        version: n.version, status: n.status, gateAttempts: n.gateAttempts,
        metrics: computeNodeMetrics(events.map((e) => e.event), start, end),
      });
    }
  }
  const totals: GraphMetricsJson['totals'] = { turns: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: null,
    toolCalls: 0, fileChanges: 0 };
  for (const { metrics: m } of nodes) {
    totals.turns += m.turns;
    totals.inputTokens += m.inputTokens;
    totals.outputTokens += m.outputTokens;
    totals.cachedInputTokens += m.cachedInputTokens;
    if (m.costUsd !== null) totals.costUsd = (totals.costUsd ?? 0) + m.costUsd;
    totals.toolCalls += m.toolCalls;
    totals.fileChanges += m.fileChanges;
  }
  const counts = result.taskId === '' ? null : countMetrics(db, result.taskId);
  const n = (k: MetricKind): number => counts?.[k] ?? 0;
  return {
    taskId: result.taskId, mode: 'graph', status: result.status, durationMs: endedAtMs - startedAtMs,
    error: result.error ?? null, mergedToTarget: result.mergedToTarget, keptWorktrees: result.keptWorktrees,
    summary: result.summary ?? null, totals,
    counters: {
      humanNudges: n('human_nudge'), userInterventions: n('user_intervention'), kernelNudges: n('kernel_nudge'), autoApprovals: n('auto_approval'), askHuman: n('ask_human'),
      gateFailures: n('gate_fail'), mergeConflicts: n('merge_conflict'), reworks: n('reopen') + n('rerun'),
      stalls: n('stall'), replans: n('replan'), nodesAdded: n('node_added'),
    },
    memory: {
      hits: n('memory_hit'), recurrences: n('memory_recurrence'), writes: n('memory_write'),
      draftCostUsd: result.taskId === '' ? null : memoryDraftCost(db, result.taskId),
    },
    ownership: { overlaps: n('ownership_overlap') },
    channels: channelStats(db, result.taskId),
    waitCycles: n('wait_cycle'),
    depth: depthSection(db, result.taskId),
    review: reviewSection(db, result.taskId),
    nodes,
  };
}

/** Current work nodes per depth, shallowest first; `max` is 0 when the master has no children. */
function depthSection(db: Db, taskId: string): GraphMetricsJson['depth'] {
  if (taskId === '') return { max: 0, byDepth: [] };
  const all = listNodes(db, taskId);
  const superseded = new Set(all.flatMap((n) => (n.supersedes === null ? [] : [n.supersedes])));
  const counts = new Map<number, number>();
  for (const n of all) {
    if (n.parentId === null || n.kind === 'review' || superseded.has(n.id)) continue;
    counts.set(n.depth, (counts.get(n.depth) ?? 0) + 1);
  }
  const byDepth = [...counts].map(([depth, nodes]) => ({ depth, nodes })).sort((a, b) => a.depth - b.depth);
  return { max: byDepth.length === 0 ? 0 : byDepth[byDepth.length - 1]!.depth, byDepth };
}

/** The task's review rounds by outcome and its model pairs; off for a run refused before its task existed. */
function reviewSection(db: Db, taskId: string): GraphMetricsJson['review'] {
  if (taskId === '') return { enabled: false, rounds: 0, flagged: 0, errors: 0, pairs: [] };
  const rows = listReviews(db, { taskId });
  return {
    enabled: getTask(db, taskId)?.reviewEnabled === true, rounds: rows.length,
    flagged: rows.filter((r) => r.outcome === 'flag').length, errors: rows.filter((r) => r.outcome === 'error').length,
    pairs: reviewStats(db, { taskId }),
  };
}

/** The summed cost of the task's memory drafts; null when none of them recorded a number. */
function memoryDraftCost(db: Db, taskId: string): number | null {
  const row = db.prepare(`SELECT SUM(json_extract(detail_json, '$.costUsd')) AS cost FROM metric_events
    WHERE task_id = ? AND kind = 'memory_draft' AND json_type(detail_json, '$.costUsd') IN ('integer', 'real')`)
    .get(taskId) as { cost: number | null };
  return row.cost;
}

/** The task's questions between nodes by outcome, and the (asker, owner) pairs that asked at least twice. */
function channelStats(db: Db, taskId: string): GraphMetricsJson['channels'] {
  const out: GraphMetricsJson['channels'] = { asks: 0, answered: 0, refused: 0, failed: 0, provisionalDecisions: 0, repeated: [] };
  if (taskId === '') return out;
  const keys = new Map(listNodes(db, taskId).map((n) => [n.id, n.key ?? n.id]));
  const pairs = new Map<string, { from: string; to: string; count: number }>();
  for (const a of listAsks(db, taskId)) {
    if (a.status === 'open') continue;
    out.asks++;
    if (a.status === 'answered') out.answered++;
    else if (a.status === 'refused') out.refused++;
    else if (a.status === 'failed') out.failed++;
    if (a.decisionId) out.provisionalDecisions++;
    if (a.toNode === null) continue;
    const from = keys.get(a.fromNode) ?? a.fromNode;
    const to = keys.get(a.toNode) ?? a.toNode;
    const pairKey = JSON.stringify([from, to]);
    const p = pairs.get(pairKey) ?? { from, to, count: 0 };
    p.count++;
    pairs.set(pairKey, p);
  }
  out.repeated = [...pairs.values()].filter((p) => p.count >= 2);
  return out;
}

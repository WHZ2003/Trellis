import fs from 'node:fs';
import type { MetricKind, NodeMetrics, NodeRecord, NodeStatus, StoredEvent, TaskStatus } from '../core/types.js';
import { computeNodeMetrics } from '../run/metrics.js';
import type { Db } from '../store/db.js';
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
  counters: { humanNudges: 0; kernelNudges: number; autoApprovals: number; askHuman: number; gateFailures: number;
    mergeConflicts: number; reworks: number; stalls: number; replans: number; nodesAdded: number };
  nodes: { nodeId: string; key: string | null; title: string; parentId: string | null; depth: number; vendor: string;
    model: string | null; version: number; status: NodeStatus; gateAttempts: number; metrics: NodeMetrics }[];
}

/**
 * What the database shows of the end of a task: the final merge removes the master's worktree, so a done task whose
 * master worktree is still on disk was not merged. Null while the task runs (or is unknown); a failed or canceled
 * task never merged.
 */
export function taskMergeState(db: Db, taskId: string): { mergedToTarget: boolean | null; keptWorktrees: boolean } {
  const task = getTask(db, taskId);
  const master = listNodes(db, taskId).find((n) => n.parentId === null);
  const kept = master !== undefined && task?.status !== 'running' && fs.existsSync(master.cwd) && master.cwd !== task?.repoPath;
  if (!task || task.status === 'running') return { mergedToTarget: null, keptWorktrees: false };
  return { mergedToTarget: task.status === 'done' && !kept, keptWorktrees: kept };
}

/** Metrics of a task as the database knows them (a running task included); null for an unknown task. */
export function computeGraphMetricsForTask(db: Db, taskId: string): GraphMetricsJson | null {
  const task = getTask(db, taskId);
  if (!task) return null;
  const master = listNodes(db, taskId).find((n) => n.parentId === null);
  const merge = taskMergeState(db, taskId);
  const started = Date.parse(task.createdAt);
  const ended = task.finishedAt === null ? Date.now() : Date.parse(task.finishedAt);
  return computeGraphMetrics(db, {
    taskId, status: task.status, error: task.error ?? undefined, summary: master?.summary ?? undefined,
    mergedToTarget: merge.mergedToTarget === true, keptWorktrees: merge.keptWorktrees,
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
      humanNudges: 0, kernelNudges: n('kernel_nudge'), autoApprovals: n('auto_approval'), askHuman: n('ask_human'),
      gateFailures: n('gate_fail'), mergeConflicts: n('merge_conflict'), reworks: n('reopen') + n('rerun'),
      stalls: n('stall'), replans: n('replan'), nodesAdded: n('node_added'),
    },
    nodes,
  };
}

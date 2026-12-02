import crypto from 'node:crypto';
import type { Db } from './db.js';
import { METRIC_KINDS, type AgentEvent, type LedgerEntry, type MetricKind, type NodeRecord, type NodeStatus, type RunMode, type StoredEvent,
  type TaskRecord, type TaskStatus, type Vendor } from '../core/types.js';
import { assertTransition, isTerminal } from '../core/stateMachine.js';

const now = (): string => new Date().toISOString();

interface TaskRow { id: string; title: string; description: string; repo_path: string; mode: RunMode;
  status: TaskStatus; error: string | null; created_at: string; finished_at: string | null;
  target_branch: string | null; base_commit: string | null; plan_json: string | null }
interface NodeRow { id: string; task_id: string; parent_id: string | null; version: number; role: string;
  vendor: Vendor | 'fake'; model: string | null; status: NodeStatus; brief: string; cwd: string;
  session_id: string | null; error: string | null; created_at: string; finished_at: string | null;
  node_key: string | null; title: string; depth: number; read_only: number; done_commands_json: string;
  branch: string | null; base_commit: string | null; gate_attempts: number; summary: string | null; supersedes: string | null }

const toTask = (r: TaskRow): TaskRecord => ({ id: r.id, title: r.title, description: r.description, repoPath: r.repo_path,
  mode: r.mode, status: r.status, error: r.error, createdAt: r.created_at, finishedAt: r.finished_at,
  targetBranch: r.target_branch, baseCommit: r.base_commit, planJson: r.plan_json });
const toNode = (r: NodeRow): NodeRecord => ({ id: r.id, taskId: r.task_id, parentId: r.parent_id, version: r.version,
  role: r.role, vendor: r.vendor, model: r.model, status: r.status, brief: r.brief, cwd: r.cwd,
  sessionId: r.session_id, error: r.error, createdAt: r.created_at, finishedAt: r.finished_at,
  key: r.node_key, title: r.title, depth: r.depth, readOnly: r.read_only !== 0,
  doneCommands: JSON.parse(r.done_commands_json) as string[], branch: r.branch, baseCommit: r.base_commit,
  gateAttempts: r.gate_attempts, summary: r.summary, supersedes: r.supersedes });

export function createTask(db: Db, input: { title: string; description: string; repoPath: string; mode: RunMode }): TaskRecord {
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO tasks (id, title, description, repo_path, mode, status, created_at)
    VALUES (?, ?, ?, ?, ?, 'running', ?)`).run(id, input.title, input.description, input.repoPath, input.mode, now());
  return getTask(db, id)!;
}

export function getTask(db: Db, id: string): TaskRecord | undefined {
  const r = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
  return r ? toTask(r) : undefined;
}

export function setTaskStatus(db: Db, taskId: string, status: TaskStatus, error?: string): void {
  const finishedAt = status === 'running' ? null : now();
  db.prepare('UPDATE tasks SET status = ?, error = ?, finished_at = ? WHERE id = ?')
    .run(status, error ?? null, finishedAt, taskId);
}

export function setTaskGitInfo(db: Db, taskId: string, info: { targetBranch: string; baseCommit: string }): void {
  db.prepare('UPDATE tasks SET target_branch = ?, base_commit = ? WHERE id = ?').run(info.targetBranch, info.baseCommit, taskId);
}

export function setTaskPlan(db: Db, taskId: string, planJson: string): void {
  db.prepare('UPDATE tasks SET plan_json = ? WHERE id = ?').run(planJson, taskId);
}

export function createNode(db: Db, input: { taskId: string; parentId: string | null; role: string;
  vendor: Vendor | 'fake'; model: string | null; brief: string; cwd: string;
  key?: string; title?: string; depth?: number; readOnly?: boolean; doneCommands?: string[];
  version?: number; supersedes?: string }): NodeRecord {
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO nodes (id, task_id, parent_id, version, role, vendor, model, status, brief, cwd, created_at,
      node_key, title, depth, read_only, done_commands_json, supersedes)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, input.taskId, input.parentId, input.version ?? 1, input.role, input.vendor, input.model, input.brief, input.cwd, now(),
      input.key ?? null, input.title ?? '', input.depth ?? 0, input.readOnly ? 1 : 0,
      JSON.stringify(input.doneCommands ?? []), input.supersedes ?? null);
  return getNode(db, id)!;
}

export function listNodes(db: Db, taskId: string): NodeRecord[] {
  return (db.prepare('SELECT * FROM nodes WHERE task_id = ? ORDER BY rowid').all(taskId) as NodeRow[]).map(toNode);
}

export type NodePatch = Partial<Pick<NodeRecord, 'cwd' | 'branch' | 'baseCommit' | 'gateAttempts' | 'summary' | 'brief'
  | 'vendor' | 'model' | 'error'>>;
const PATCH_COLUMNS: Record<keyof NodePatch, string> = { cwd: 'cwd', branch: 'branch', baseCommit: 'base_commit',
  gateAttempts: 'gate_attempts', summary: 'summary', brief: 'brief', vendor: 'vendor', model: 'model', error: 'error' };

export function updateNode(db: Db, nodeId: string, patch: NodePatch): NodeRecord {
  return db.transaction((): NodeRecord => {
    const entries = (Object.keys(PATCH_COLUMNS) as (keyof NodePatch)[]).filter(k => patch[k] !== undefined);
    if (entries.length > 0) {
      const res = db.prepare(`UPDATE nodes SET ${entries.map(k => `${PATCH_COLUMNS[k]} = ?`).join(', ')} WHERE id = ?`)
        .run(...entries.map(k => patch[k] as string | number | null), nodeId);
      if (res.changes === 0) throw new Error(`Node not found: ${nodeId}`);
    }
    const n = getNode(db, nodeId);
    if (!n) throw new Error(`Node not found: ${nodeId}`);
    return n;
  })();
}

export type EdgeKind = 'dispatch' | 'depends_on';
export interface Edge { from: string; to: string; kind: EdgeKind }

/** For `depends_on`, `from` depends on `to`. */
export function addEdge(db: Db, input: { taskId: string; from: string; to: string; kind: EdgeKind }): void {
  db.prepare('INSERT INTO edges (task_id, from_node, to_node, kind) VALUES (?, ?, ?, ?)')
    .run(input.taskId, input.from, input.to, input.kind);
}

export function listEdges(db: Db, taskId: string): Edge[] {
  const rows = db.prepare('SELECT from_node, to_node, kind FROM edges WHERE task_id = ? ORDER BY rowid')
    .all(taskId) as { from_node: string; to_node: string; kind: EdgeKind }[];
  return rows.map(r => ({ from: r.from_node, to: r.to_node, kind: r.kind }));
}

const NOT_STARTED = `from_node IN (SELECT id FROM nodes WHERE status IN ('pending', 'approved', 'queued'))`;

/**
 * Re-point `depends_on` edges that target oldId to newId, but only for dependents that have not started yet.
 * A dependent that already depends on newId just loses its edge to oldId. Returns the number of dependents moved.
 */
export function repointDependencies(db: Db, oldId: string, newId: string): number {
  return db.transaction((): number => {
    const moved = db.prepare(`UPDATE OR IGNORE edges SET to_node = ? WHERE to_node = ? AND kind = 'depends_on' AND ${NOT_STARTED}`)
      .run(newId, oldId).changes;
    const merged = db.prepare(`DELETE FROM edges WHERE to_node = ? AND kind = 'depends_on' AND ${NOT_STARTED}`).run(oldId).changes;
    return moved + merged;
  })();
}

export function appendLedger(db: Db, input: { taskId: string; parentNodeId: string; round: number;
  source: 'agent' | 'kernel'; entry: LedgerEntry }): void {
  db.prepare('INSERT INTO ledger (task_id, parent_node_id, round, source, payload_json, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(input.taskId, input.parentNodeId, input.round, input.source, JSON.stringify(input.entry), now());
}

export function listLedger(db: Db, taskId: string, parentNodeId: string):
  { round: number; source: 'agent' | 'kernel'; entry: LedgerEntry; at: string }[] {
  const rows = db.prepare('SELECT round, source, payload_json, at FROM ledger WHERE task_id = ? AND parent_node_id = ? ORDER BY id')
    .all(taskId, parentNodeId) as { round: number; source: 'agent' | 'kernel'; payload_json: string; at: string }[];
  return rows.map(r => ({ round: r.round, source: r.source, entry: JSON.parse(r.payload_json) as LedgerEntry, at: r.at }));
}

export function recordMetric(db: Db, input: { taskId: string; nodeId?: string; kind: MetricKind; detail?: unknown }): void {
  db.prepare('INSERT INTO metric_events (task_id, node_id, kind, detail_json, at) VALUES (?, ?, ?, ?, ?)')
    .run(input.taskId, input.nodeId ?? null, input.kind, input.detail === undefined ? null : JSON.stringify(input.detail), now());
}

export function countMetrics(db: Db, taskId: string): Record<MetricKind, number> {
  const out = Object.fromEntries(METRIC_KINDS.map(k => [k, 0])) as Record<MetricKind, number>;
  const rows = db.prepare('SELECT kind, COUNT(*) AS n FROM metric_events WHERE task_id = ? GROUP BY kind')
    .all(taskId) as { kind: MetricKind; n: number }[];
  for (const r of rows) if (r.kind in out) out[r.kind] = r.n;
  return out;
}

export function getNode(db: Db, id: string): NodeRecord | undefined {
  const r = db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as NodeRow | undefined;
  return r ? toNode(r) : undefined;
}

export function transitionNode(db: Db, nodeId: string, to: NodeStatus, opts?: { error?: string }): NodeRecord {
  return db.transaction((): NodeRecord => {
    const cur = db.prepare('SELECT status FROM nodes WHERE id = ?').get(nodeId) as { status: NodeStatus } | undefined;
    if (!cur) throw new Error(`Node not found: ${nodeId}`);
    assertTransition(cur.status, to);
    db.prepare('UPDATE nodes SET status = ?, error = COALESCE(?, error), finished_at = ? WHERE id = ?')
      .run(to, opts?.error ?? null, isTerminal(to) ? now() : null, nodeId);
    return getNode(db, nodeId)!;
  })();
}

export function setNodeSession(db: Db, nodeId: string, sessionId: string): void {
  db.prepare('UPDATE nodes SET session_id = ? WHERE id = ?').run(sessionId, nodeId);
}

export function appendEvent(db: Db, nodeId: string, event: AgentEvent): number {
  return db.transaction((): number => {
    const row = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM events WHERE node_id = ?').get(nodeId) as { next: number };
    db.prepare('INSERT INTO events (node_id, seq, at, kind, payload_json) VALUES (?, ?, ?, ?, ?)')
      .run(nodeId, row.next, now(), event.kind, JSON.stringify(event));
    return row.next;
  })();
}

export function listEvents(db: Db, nodeId: string): StoredEvent[] {
  const rows = db.prepare('SELECT seq, at, payload_json FROM events WHERE node_id = ? ORDER BY seq')
    .all(nodeId) as { seq: number; at: string; payload_json: string }[];
  return rows.map(r => ({ seq: r.seq, at: r.at, event: JSON.parse(r.payload_json) as AgentEvent }));
}

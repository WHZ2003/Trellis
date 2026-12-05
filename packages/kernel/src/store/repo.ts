import crypto from 'node:crypto';
import type { Db } from './db.js';
import { METRIC_KINDS, type AgentEvent, type LedgerEntry, type MetricKind, type NodeKind, type NodeRecord, type Owns, type NodeStatus, type RunMode, type StoredEvent,
  type TaskRecord, type TaskStatus, type Vendor } from '../core/types.js';
import { emitStoreChange, inTransaction } from './changes.js';
import { assertTransition, isTerminal } from '../core/stateMachine.js';

/** Task id of a node (for node-level change notifications). */
const taskOf = (db: Db, nodeId: string): string | undefined =>
  (db.prepare('SELECT task_id FROM nodes WHERE id = ?').get(nodeId) as { task_id: string } | undefined)?.task_id;
const nodeChanged = (db: Db, nodeId: string, kind: 'node' | 'event'): void => {
  const taskId = taskOf(db, nodeId);
  if (taskId) emitStoreChange(db, { taskId, nodeId, kind });
};

const now = (): string => new Date().toISOString();

interface TaskRow { id: string; title: string; description: string; repo_path: string; mode: RunMode;
  status: TaskStatus; error: string | null; created_at: string; finished_at: string | null;
  target_branch: string | null; base_commit: string | null; plan_json: string | null; merged_to_target: number | null;
  review_enabled: number | null; archived_at: string | null; vendors_json: string | null }
interface NodeRow { id: string; task_id: string; parent_id: string | null; version: number; role: string;
  vendor: Vendor | 'fake'; model: string | null; effort: string | null; status: NodeStatus; brief: string; cwd: string;
  session_id: string | null; error: string | null; created_at: string; finished_at: string | null;
  node_key: string | null; title: string; depth: number; read_only: number; done_commands_json: string;
  branch: string | null; base_commit: string | null; gate_attempts: number; summary: string | null; supersedes: string | null;
  owns_json: string; kind: NodeKind; may_delegate: number }

function parseVendors(json: string | null): Vendor[] | null {
  if (json === null) return null;
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((x): x is Vendor => x === 'claude' || x === 'codex') : null;
  } catch { return null; }
}
const toTask = (r: TaskRow): TaskRecord => ({ id: r.id, title: r.title, description: r.description, repoPath: r.repo_path,
  mode: r.mode, status: r.status, error: r.error, createdAt: r.created_at, finishedAt: r.finished_at,
  targetBranch: r.target_branch, baseCommit: r.base_commit, planJson: r.plan_json,
  mergedToTarget: r.merged_to_target === null ? null : r.merged_to_target !== 0,
  reviewEnabled: r.review_enabled === null ? null : r.review_enabled !== 0, archivedAt: r.archived_at, vendors: parseVendors(r.vendors_json) });
function parseOwns(json: string): Owns {
  try {
    const o = JSON.parse(json) as Partial<Owns>;
    return { paths: Array.isArray(o.paths) ? o.paths : [], interfaces: Array.isArray(o.interfaces) ? o.interfaces : [] };
  } catch { return { paths: [], interfaces: [] }; }
}
const toNode = (r: NodeRow): NodeRecord => ({ id: r.id, taskId: r.task_id, parentId: r.parent_id, version: r.version,
  role: r.role, kind: r.kind === 'review' ? 'review' : 'work', vendor: r.vendor, model: r.model, effort: r.effort, status: r.status, brief: r.brief, cwd: r.cwd,
  sessionId: r.session_id, error: r.error, createdAt: r.created_at, finishedAt: r.finished_at,
  key: r.node_key, title: r.title, depth: r.depth, readOnly: r.read_only !== 0,
  doneCommands: JSON.parse(r.done_commands_json) as string[], branch: r.branch, baseCommit: r.base_commit,
  gateAttempts: r.gate_attempts, summary: r.summary, supersedes: r.supersedes,
  owns: parseOwns(r.owns_json), mayDelegate: r.may_delegate !== 0 });

export function createTask(db: Db, input: { title: string; description: string; repoPath: string; mode: RunMode;
  vendors?: Vendor[] }): TaskRecord {
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO tasks (id, title, description, repo_path, mode, status, created_at, vendors_json)
    VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`).run(id, input.title, input.description, input.repoPath, input.mode, now(),
    input.vendors ? JSON.stringify(input.vendors) : null);
  emitStoreChange(db, { taskId: id, kind: 'task' });
  return getTask(db, id)!;
}

export function getTask(db: Db, id: string): TaskRecord | undefined {
  const r = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
  return r ? toTask(r) : undefined;
}

/** Every task, newest first. */
export function listTasks(db: Db): TaskRecord[] {
  return (db.prepare('SELECT * FROM tasks ORDER BY rowid DESC').all() as TaskRow[]).map(toTask);
}

export function setTaskStatus(db: Db, taskId: string, status: TaskStatus, error?: string): void {
  const finishedAt = status === 'running' ? null : now();
  if (db.prepare('UPDATE tasks SET status = ?, error = ?, finished_at = ? WHERE id = ?')
    .run(status, error ?? null, finishedAt, taskId).changes > 0) emitStoreChange(db, { taskId, kind: 'task' });
}

export function setTaskGitInfo(db: Db, taskId: string, info: { targetBranch: string; baseCommit: string }): void {
  if (db.prepare('UPDATE tasks SET target_branch = ?, base_commit = ? WHERE id = ?').run(info.targetBranch, info.baseCommit, taskId).changes > 0) {
    emitStoreChange(db, { taskId, kind: 'task' });
  }
}

/** Records how the run ended: whether its result was merged into the target branch. */
export function setTaskMerged(db: Db, taskId: string, merged: boolean): void {
  if (db.prepare('UPDATE tasks SET merged_to_target = ? WHERE id = ?').run(merged ? 1 : 0, taskId).changes > 0) {
    emitStoreChange(db, { taskId, kind: 'task' });
  }
}

/**
 * Archives the task (hides it from the task list by default) or restores it. Archiving keeps the first archive time;
 * nothing else about the task changes. Returns false for an unknown task.
 */
export function setTaskArchived(db: Db, taskId: string, archived: boolean): boolean {
  if (!getTask(db, taskId)) return false;
  const res = archived
    ? db.prepare('UPDATE tasks SET archived_at = ? WHERE id = ? AND archived_at IS NULL').run(now(), taskId)
    : db.prepare('UPDATE tasks SET archived_at = NULL WHERE id = ? AND archived_at IS NOT NULL').run(taskId);
  if (res.changes > 0) emitStoreChange(db, { taskId, kind: 'task' });
  return true;
}

/** Whether the run reviews the work of its writing nodes (`--no-review` turns it off). */
export function setTaskReview(db: Db, taskId: string, enabled: boolean): void {
  if (db.prepare('UPDATE tasks SET review_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, taskId).changes > 0) {
    emitStoreChange(db, { taskId, kind: 'task' });
  }
}

export function setTaskPlan(db: Db, taskId: string, planJson: string): void {
  if (db.prepare('UPDATE tasks SET plan_json = ? WHERE id = ?').run(planJson, taskId).changes > 0) emitStoreChange(db, { taskId, kind: 'task' });
}

export function createNode(db: Db, input: { taskId: string; parentId: string | null; role: string;
  vendor: Vendor | 'fake'; model: string | null; effort?: string | null; brief: string; cwd: string;
  key?: string; title?: string; depth?: number; readOnly?: boolean; doneCommands?: string[];
  version?: number; supersedes?: string; owns?: Owns; kind?: NodeKind; mayDelegate?: boolean }): NodeRecord {
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO nodes (id, task_id, parent_id, version, role, vendor, model, status, brief, cwd, created_at,
      node_key, title, depth, read_only, done_commands_json, supersedes, owns_json, kind, may_delegate, effort)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, input.taskId, input.parentId, input.version ?? 1, input.role, input.vendor, input.model, input.brief, input.cwd, now(),
      input.key ?? null, input.title ?? '', input.depth ?? 0, input.readOnly ? 1 : 0,
      JSON.stringify(input.doneCommands ?? []), input.supersedes ?? null,
      JSON.stringify(input.owns ?? { paths: [], interfaces: [] }), input.kind ?? 'work', input.mayDelegate ? 1 : 0, input.effort ?? null);
  emitStoreChange(db, { taskId: input.taskId, nodeId: id, kind: 'node' });
  return getNode(db, id)!;
}

export function listNodes(db: Db, taskId: string): NodeRecord[] {
  return (db.prepare('SELECT * FROM nodes WHERE task_id = ? ORDER BY rowid').all(taskId) as NodeRow[]).map(toNode);
}

export type NodePatch = Partial<Pick<NodeRecord, 'cwd' | 'branch' | 'baseCommit' | 'gateAttempts' | 'summary' | 'brief'
  | 'vendor' | 'model' | 'effort' | 'error'>>;
const PATCH_COLUMNS: Record<keyof NodePatch, string> = { cwd: 'cwd', branch: 'branch', baseCommit: 'base_commit',
  gateAttempts: 'gate_attempts', summary: 'summary', brief: 'brief', vendor: 'vendor', model: 'model', effort: 'effort', error: 'error' };

export function updateNode(db: Db, nodeId: string, patch: NodePatch): NodeRecord {
  const n = inTransaction(db, (): NodeRecord => {
    const entries = (Object.keys(PATCH_COLUMNS) as (keyof NodePatch)[]).filter(k => patch[k] !== undefined);
    if (entries.length > 0) {
      const res = db.prepare(`UPDATE nodes SET ${entries.map(k => `${PATCH_COLUMNS[k]} = ?`).join(', ')} WHERE id = ?`)
        .run(...entries.map(k => patch[k] as string | number | null), nodeId);
      if (res.changes === 0) throw new Error(`Node not found: ${nodeId}`);
    }
    const n = getNode(db, nodeId);
    if (!n) throw new Error(`Node not found: ${nodeId}`);
    return n;
  });
  emitStoreChange(db, { taskId: n.taskId, nodeId, kind: 'node' });
  return n;
}

/** `review`: from the reviewed node to its review node (§10). */
export type EdgeKind = 'dispatch' | 'depends_on' | 'review';
export interface Edge { from: string; to: string; kind: EdgeKind }

/** For `depends_on`, `from` depends on `to`. */
export function addEdge(db: Db, input: { taskId: string; from: string; to: string; kind: EdgeKind }): void {
  db.prepare('INSERT INTO edges (task_id, from_node, to_node, kind) VALUES (?, ?, ?, ?)')
    .run(input.taskId, input.from, input.to, input.kind);
  emitStoreChange(db, { taskId: input.taskId, nodeId: input.from, kind: 'node' });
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
  const n = inTransaction(db, (): number => {
    const moved = db.prepare(`UPDATE OR IGNORE edges SET to_node = ? WHERE to_node = ? AND kind = 'depends_on' AND ${NOT_STARTED}`)
      .run(newId, oldId).changes;
    const merged = db.prepare(`DELETE FROM edges WHERE to_node = ? AND kind = 'depends_on' AND ${NOT_STARTED}`).run(oldId).changes;
    return moved + merged;
  });
  if (n > 0) {
    const taskId = taskOf(db, oldId);
    if (taskId) emitStoreChange(db, { taskId, nodeId: oldId, kind: 'node' });
  }
  return n;
}

export function appendLedger(db: Db, input: { taskId: string; parentNodeId: string; round: number;
  source: 'agent' | 'kernel'; entry: LedgerEntry }): void {
  db.prepare('INSERT INTO ledger (task_id, parent_node_id, round, source, payload_json, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(input.taskId, input.parentNodeId, input.round, input.source, JSON.stringify(input.entry), now());
  emitStoreChange(db, { taskId: input.taskId, nodeId: input.parentNodeId, kind: 'ledger' });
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
  emitStoreChange(db, input.nodeId ? { taskId: input.taskId, nodeId: input.nodeId, kind: 'metric' } : { taskId: input.taskId, kind: 'metric' });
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
  const n = inTransaction(db, (): NodeRecord => {
    const cur = db.prepare('SELECT status FROM nodes WHERE id = ?').get(nodeId) as { status: NodeStatus } | undefined;
    if (!cur) throw new Error(`Node not found: ${nodeId}`);
    assertTransition(cur.status, to);
    db.prepare('UPDATE nodes SET status = ?, error = COALESCE(?, error), finished_at = ? WHERE id = ?')
      .run(to, opts?.error ?? null, isTerminal(to) ? now() : null, nodeId);
    return getNode(db, nodeId)!;
  });
  emitStoreChange(db, { taskId: n.taskId, nodeId, kind: 'node' });
  return n;
}

export function setNodeSession(db: Db, nodeId: string, sessionId: string): void {
  if (db.prepare('UPDATE nodes SET session_id = ? WHERE id = ?').run(sessionId, nodeId).changes > 0) nodeChanged(db, nodeId, 'node');
}

export function appendEvent(db: Db, nodeId: string, event: AgentEvent): number {
  const seq = inTransaction(db, (): number => {
    const row = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM events WHERE node_id = ?').get(nodeId) as { next: number };
    db.prepare('INSERT INTO events (node_id, seq, at, kind, payload_json) VALUES (?, ?, ?, ?, ?)')
      .run(nodeId, row.next, now(), event.kind, JSON.stringify(event));
    return row.next;
  });
  nodeChanged(db, nodeId, 'event');
  return seq;
}

export function listEvents(db: Db, nodeId: string): StoredEvent[] {
  const rows = db.prepare('SELECT seq, at, payload_json FROM events WHERE node_id = ? ORDER BY seq')
    .all(nodeId) as { seq: number; at: string; payload_json: string }[];
  return rows.map(r => ({ seq: r.seq, at: r.at, event: JSON.parse(r.payload_json) as AgentEvent }));
}

/** Up to `limit` events of a node with `seq` greater than `after`, in order, and whether more follow. */
export function listEventsPage(db: Db, nodeId: string, after: number, limit: number): { events: StoredEvent[]; more: boolean } {
  const rows = db.prepare('SELECT seq, at, payload_json FROM events WHERE node_id = ? AND seq > ? ORDER BY seq LIMIT ?')
    .all(nodeId, after, limit + 1) as { seq: number; at: string; payload_json: string }[];
  const events = rows.slice(0, limit).map((r) => ({ seq: r.seq, at: r.at, event: JSON.parse(r.payload_json) as AgentEvent }));
  return { events, more: rows.length > limit };
}

/** The latest `limit` events of a node with `seq` below `before` (all of them when `before` is undefined), in order, and whether older ones exist. */
export function listEventsBefore(db: Db, nodeId: string, before: number | undefined, limit: number): { events: StoredEvent[]; more: boolean } {
  const rows = db.prepare('SELECT seq, at, payload_json FROM events WHERE node_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
    .all(nodeId, before ?? Number.MAX_SAFE_INTEGER, limit + 1) as { seq: number; at: string; payload_json: string }[];
  const events = rows.slice(0, limit).reverse().map((r) => ({ seq: r.seq, at: r.at, event: JSON.parse(r.payload_json) as AgentEvent }));
  return { events, more: rows.length > limit };
}

export type HumanRequestKind ='question' | 'approval' | 'plan_review';
export type HumanRequestStatus = 'open' | 'answered' | 'expired';
export interface HumanRequestRecord { id: string; taskId: string; nodeId: string | null; kind: HumanRequestKind;
  approvalKind: string | null; detail: unknown; status: HumanRequestStatus; response: unknown | null;
  createdAt: string; resolvedAt: string | null }
interface RequestRow { id: string; task_id: string; node_id: string | null; kind: HumanRequestKind; approval_kind: string | null;
  detail_json: string; status: HumanRequestStatus; response_json: string | null; created_at: string; resolved_at: string | null }

export class RequestClosedError extends Error {
  constructor(public readonly requestId: string, public readonly status: HumanRequestStatus) {
    super(`request ${requestId} is ${status}`);
    this.name = 'RequestClosedError';
  }
}

const toRequest = (r: RequestRow): HumanRequestRecord => ({ id: r.id, taskId: r.task_id, nodeId: r.node_id, kind: r.kind,
  approvalKind: r.approval_kind, detail: JSON.parse(r.detail_json) as unknown, status: r.status,
  response: r.response_json === null ? null : JSON.parse(r.response_json) as unknown,
  createdAt: r.created_at, resolvedAt: r.resolved_at });

const requestChanged = (db: Db, r: HumanRequestRecord): void =>
  emitStoreChange(db, r.nodeId ? { taskId: r.taskId, nodeId: r.nodeId, kind: 'request' } : { taskId: r.taskId, kind: 'request' });

export function getHumanRequest(db: Db, id: string): HumanRequestRecord | undefined {
  const r = db.prepare('SELECT * FROM human_requests WHERE id = ?').get(id) as RequestRow | undefined;
  return r ? toRequest(r) : undefined;
}

export function createHumanRequest(db: Db, input: { taskId: string; nodeId: string | null; kind: HumanRequestKind;
  approvalKind?: string; detail: unknown }): HumanRequestRecord {
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO human_requests (id, task_id, node_id, kind, approval_kind, detail_json, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`)
    .run(id, input.taskId, input.nodeId, input.kind, input.approvalKind ?? null, JSON.stringify(input.detail), now());
  const rec = getHumanRequest(db, id)!;
  requestChanged(db, rec);
  return rec;
}

/** Closes an open request; throws RequestClosedError when it is not open (so it can be answered once only). */
function closeRequest(db: Db, id: string, status: 'answered' | 'expired', response: unknown): HumanRequestRecord {
  const rec = inTransaction(db, (): HumanRequestRecord => {
    const cur = getHumanRequest(db, id);
    if (!cur) throw new Error(`Request not found: ${id}`);
    if (cur.status !== 'open') throw new RequestClosedError(id, cur.status);
    db.prepare('UPDATE human_requests SET status = ?, response_json = ?, resolved_at = ? WHERE id = ?')
      .run(status, response === undefined ? null : JSON.stringify(response), now(), id);
    return getHumanRequest(db, id)!;
  });
  requestChanged(db, rec);
  return rec;
}

export function resolveHumanRequest(db: Db, id: string, response: unknown): HumanRequestRecord {
  return closeRequest(db, id, 'answered', response);
}

/** Marks an open request expired. A request that is already closed is left alone. */
export function expireHumanRequest(db: Db, id: string): void {
  try { closeRequest(db, id, 'expired', undefined); } catch (e) { if (!(e instanceof RequestClosedError)) throw e; }
}

export function listHumanRequests(db: Db, taskId: string, status?: HumanRequestStatus): HumanRequestRecord[] {
  const rows = (status
    ? db.prepare('SELECT * FROM human_requests WHERE task_id = ? AND status = ? ORDER BY rowid').all(taskId, status)
    : db.prepare('SELECT * FROM human_requests WHERE task_id = ? ORDER BY rowid').all(taskId)) as RequestRow[];
  return rows.map(toRequest);
}

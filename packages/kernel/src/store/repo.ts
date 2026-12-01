import crypto from 'node:crypto';
import type { Db } from './db.js';
import type { AgentEvent, NodeRecord, NodeStatus, RunMode, StoredEvent, TaskRecord, TaskStatus, Vendor } from '../core/types.js';
import { assertTransition, isTerminal } from '../core/stateMachine.js';

const now = (): string => new Date().toISOString();

interface TaskRow { id: string; title: string; description: string; repo_path: string; mode: RunMode;
  status: TaskStatus; error: string | null; created_at: string; finished_at: string | null }
interface NodeRow { id: string; task_id: string; parent_id: string | null; version: number; role: string;
  vendor: Vendor | 'fake'; model: string | null; status: NodeStatus; brief: string; cwd: string;
  session_id: string | null; error: string | null; created_at: string; finished_at: string | null }

const toTask = (r: TaskRow): TaskRecord => ({ id: r.id, title: r.title, description: r.description, repoPath: r.repo_path,
  mode: r.mode, status: r.status, error: r.error, createdAt: r.created_at, finishedAt: r.finished_at });
const toNode = (r: NodeRow): NodeRecord => ({ id: r.id, taskId: r.task_id, parentId: r.parent_id, version: r.version,
  role: r.role, vendor: r.vendor, model: r.model, status: r.status, brief: r.brief, cwd: r.cwd,
  sessionId: r.session_id, error: r.error, createdAt: r.created_at, finishedAt: r.finished_at });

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

export function createNode(db: Db, input: { taskId: string; parentId: string | null; role: string;
  vendor: Vendor | 'fake'; model: string | null; brief: string; cwd: string }): NodeRecord {
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO nodes (id, task_id, parent_id, version, role, vendor, model, status, brief, cwd, created_at)
    VALUES (?, ?, ?, 1, ?, ?, ?, 'pending', ?, ?, ?)`)
    .run(id, input.taskId, input.parentId, input.role, input.vendor, input.model, input.brief, input.cwd, now());
  return getNode(db, id)!;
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

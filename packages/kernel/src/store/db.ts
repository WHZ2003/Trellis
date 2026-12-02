import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { inTransaction } from './changes.js';

export type Db = Database.Database;

export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    repo_path TEXT NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE TABLE nodes (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    parent_id TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    role TEXT NOT NULL,
    vendor TEXT NOT NULL,
    model TEXT,
    status TEXT NOT NULL,
    brief TEXT NOT NULL,
    cwd TEXT NOT NULL,
    session_id TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX idx_nodes_task ON nodes(task_id);
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    node_id TEXT NOT NULL REFERENCES nodes(id),
    seq INTEGER NOT NULL,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    UNIQUE(node_id, seq)
  );
  `,
  `
  ALTER TABLE tasks ADD COLUMN target_branch TEXT;
  ALTER TABLE tasks ADD COLUMN base_commit TEXT;
  ALTER TABLE tasks ADD COLUMN plan_json TEXT;
  ALTER TABLE nodes ADD COLUMN node_key TEXT;
  ALTER TABLE nodes ADD COLUMN title TEXT NOT NULL DEFAULT '';
  ALTER TABLE nodes ADD COLUMN depth INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE nodes ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE nodes ADD COLUMN done_commands_json TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE nodes ADD COLUMN branch TEXT;
  ALTER TABLE nodes ADD COLUMN base_commit TEXT;
  ALTER TABLE nodes ADD COLUMN gate_attempts INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE nodes ADD COLUMN summary TEXT;
  ALTER TABLE nodes ADD COLUMN supersedes TEXT;
  CREATE TABLE edges (
    task_id TEXT NOT NULL REFERENCES tasks(id),
    from_node TEXT NOT NULL REFERENCES nodes(id),
    to_node TEXT NOT NULL REFERENCES nodes(id),
    kind TEXT NOT NULL,
    UNIQUE(from_node, to_node, kind)
  );
  CREATE INDEX idx_edges_task ON edges(task_id);
  CREATE TABLE ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    parent_node_id TEXT NOT NULL REFERENCES nodes(id),
    round INTEGER NOT NULL,
    source TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    at TEXT NOT NULL
  );
  CREATE INDEX idx_ledger_parent ON ledger(task_id, parent_node_id);
  CREATE TABLE metric_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    node_id TEXT REFERENCES nodes(id),
    kind TEXT NOT NULL,
    detail_json TEXT,
    at TEXT NOT NULL
  );
  CREATE INDEX idx_metric_task ON metric_events(task_id);
  `,
  `
  CREATE TABLE human_requests (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    node_id TEXT REFERENCES nodes(id),
    kind TEXT NOT NULL,
    approval_kind TEXT,
    detail_json TEXT NOT NULL,
    status TEXT NOT NULL,
    response_json TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );
  CREATE INDEX idx_requests_task ON human_requests(task_id, status);
  `,
  `
  ALTER TABLE tasks ADD COLUMN merged_to_target INTEGER;
  `,
];

export function openDb(file: string): Db {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    inTransaction(db, () => {
      db.exec(MIGRATIONS[v]!);
      db.pragma(`user_version = ${v + 1}`);
    });
  }
  return db;
}

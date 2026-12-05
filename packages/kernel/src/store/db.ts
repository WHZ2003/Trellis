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
  `
  CREATE TABLE memory_entries (
    rid INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL,
    version INTEGER NOT NULL,
    is_latest INTEGER NOT NULL,
    type TEXT NOT NULL,
    scope TEXT NOT NULL,
    task_id TEXT,
    trust TEXT NOT NULL,
    status TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    correction_json TEXT,
    decision_json TEXT,
    triggers_json TEXT NOT NULL,
    code_refs_json TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    valid_from TEXT,
    source_json TEXT NOT NULL,
    supersedes_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (id, version)
  );
  CREATE INDEX idx_memory_latest ON memory_entries(is_latest, scope, task_id);
  CREATE TABLE memory_counters (prefix TEXT PRIMARY KEY, next INTEGER NOT NULL);
  CREATE VIRTUAL TABLE memory_fts USING fts5(
    title, body, wrong, right_text, signature, tokenize = 'trigram'
  );
  CREATE TABLE memory_reads (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    entry_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    via TEXT NOT NULL,
    match_kind TEXT,
    at TEXT NOT NULL
  );
  CREATE INDEX idx_memory_reads_node ON memory_reads(node_id);
  CREATE INDEX idx_memory_reads_task ON memory_reads(task_id);
  CREATE TABLE memory_cards (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    task_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    user_text TEXT NOT NULL,
    anchor_seq INTEGER,
    source TEXT NOT NULL,
    status TEXT NOT NULL,
    draft_json TEXT,
    entry_id TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );
  CREATE INDEX idx_memory_cards_node ON memory_cards(node_id);
  CREATE INDEX idx_memory_cards_task ON memory_cards(task_id);
  CREATE TABLE memory_proposals (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    task_id TEXT,
    entry_ids_json TEXT NOT NULL,
    detail_json TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );
  `,
  `
  CREATE TABLE roles (name TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE routes (role TEXT PRIMARY KEY, vendor TEXT NOT NULL, model TEXT, updated_at TEXT NOT NULL);
  `,
  `
  ALTER TABLE nodes ADD COLUMN owns_json TEXT NOT NULL DEFAULT '{"paths":[],"interfaces":[]}';
  CREATE TABLE registry_cards (node_id TEXT PRIMARY KEY REFERENCES nodes(id), task_id TEXT NOT NULL, card_json TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE registry_status (node_id TEXT PRIMARY KEY REFERENCES nodes(id), task_id TEXT NOT NULL, heartbeat_at TEXT NOT NULL, lease_until TEXT NOT NULL);
  CREATE TABLE ownership_leases (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, node_id TEXT NOT NULL,
    kind TEXT NOT NULL, pattern TEXT NOT NULL, granted_at TEXT NOT NULL, released_at TEXT);
  CREATE INDEX idx_leases_task ON ownership_leases(task_id, released_at);
  CREATE TABLE ownership_overlaps (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, lease_a INTEGER NOT NULL,
    lease_b INTEGER NOT NULL, created_at TEXT NOT NULL);
  `,
  `
  CREATE TABLE channel_asks (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, from_node TEXT NOT NULL, to_node TEXT,
    question TEXT NOT NULL, answer TEXT, status TEXT NOT NULL, reason TEXT, match TEXT, decision_id TEXT, cost_usd REAL,
    created_at TEXT NOT NULL, answered_at TEXT);
  CREATE INDEX idx_asks_task ON channel_asks(task_id);
  `,
  `
  ALTER TABLE nodes ADD COLUMN kind TEXT NOT NULL DEFAULT 'work';
  CREATE TABLE reviews (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, reviewed_node TEXT NOT NULL, review_node TEXT NOT NULL,
    round INTEGER NOT NULL, author_vendor TEXT NOT NULL, author_model TEXT, reviewer_vendor TEXT NOT NULL, reviewer_model TEXT,
    commit_sha TEXT NOT NULL, outcome TEXT NOT NULL, findings_json TEXT NOT NULL, added_files_json TEXT NOT NULL, error TEXT,
    created_at TEXT NOT NULL);
  CREATE INDEX idx_reviews_task ON reviews(task_id);
  `,
  `
  ALTER TABLE tasks ADD COLUMN review_enabled INTEGER;
  `,
  `
  ALTER TABLE nodes ADD COLUMN may_delegate INTEGER NOT NULL DEFAULT 0;
  `,
  `
  ALTER TABLE tasks ADD COLUMN archived_at TEXT;
  `,
  `
  ALTER TABLE nodes ADD COLUMN effort TEXT;
  ALTER TABLE routes ADD COLUMN effort TEXT;
  ALTER TABLE tasks ADD COLUMN vendors_json TEXT;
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

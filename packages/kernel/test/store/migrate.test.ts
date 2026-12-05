import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { MIGRATIONS, openDb } from '../../src/store/db.js';
import { getNode, getTask } from '../../src/store/repo.js';

let tmp: string;
beforeEach(() => { tmp = path.join(os.tmpdir(), `migrate ${crypto.randomUUID()}`); fs.mkdirSync(tmp, { recursive: true }); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

test('migrates a version-1 database without losing rows', () => {
  const file = path.join(tmp, 'ga.db');
  const id = crypto.randomUUID();
  const old = new Database(file);
  old.exec(MIGRATIONS[0]!);
  old.prepare(`INSERT INTO tasks (id, title, description, repo_path, mode, status, created_at)
    VALUES (?, 't', 'd', 'r', 'single-claude', 'running', 'now')`).run(id);
  old.pragma('user_version = 1');
  old.close();
  const db = openDb(file);
  expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
  expect(MIGRATIONS.length).toBeGreaterThanOrEqual(2);
  expect(getTask(db, id)).toMatchObject({ title: 't', targetBranch: null, baseCommit: null, planJson: null, archivedAt: null });
  db.close();
});

test('migration 13 keeps old rows: effort null, vendors null', () => {
  const file = path.join(tmp, 'ga.db');
  const id = crypto.randomUUID();
  const nodeId = crypto.randomUUID();
  const old = new Database(file);
  for (const m of MIGRATIONS.slice(0, 12)) old.exec(m);
  old.prepare(`INSERT INTO tasks (id, title, description, repo_path, mode, status, created_at)
    VALUES (?, 't', 'd', 'r', 'graph', 'running', 'now')`).run(id);
  old.prepare(`INSERT INTO nodes (id, task_id, parent_id, version, role, vendor, model, status, brief, cwd, created_at)
    VALUES (?, ?, NULL, 1, 'w', 'claude', 'claude-opus-4-1', 'pending', 'b', 'c', 'now')`).run(nodeId, id);
  old.pragma('user_version = 12');
  old.close();
  const db = openDb(file);
  expect(getNode(db, nodeId)).toMatchObject({ model: 'claude-opus-4-1', effort: null });
  expect(getTask(db, id)!.vendors).toBeNull();
  expect(db.prepare('SELECT effort FROM routes').all()).toEqual([]);
  db.close();
});

import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { MIGRATIONS, openDb } from '../../src/store/db.js';
import { getTask } from '../../src/store/repo.js';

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

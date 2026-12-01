import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb, type Db } from '../../src/store/db.js';
import { appendEvent, createNode, createTask, getNode, getTask, listEvents, setTaskStatus, transitionNode } from '../../src/store/repo.js';
import { IllegalTransitionError } from '../../src/core/stateMachine.js';

let tmp: string;
let f: string;
let db: Db | undefined;

beforeEach(() => {
  tmp = path.join(os.tmpdir(), `测试 目录 ${crypto.randomUUID()}`);
  fs.mkdirSync(tmp, { recursive: true });
  f = path.join(tmp, 'ga.db');
});
afterEach(() => {
  try { db?.close(); } catch { /* already closed */ }
  db = undefined;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function setup() {
  db = openDb(f);
  const d = db;
  const t = createTask(d, { title: 't', description: 'd', repoPath: 'D:/仓库', mode: 'single-claude' });
  const mk = () => createNode(d, { taskId: t.id, parentId: null, role: 'r', vendor: 'claude', model: null, brief: 'b', cwd: 'D:/仓库' });
  return { d, t, n: mk(), other: mk() };
}

test('opens db in a directory whose name has spaces and Chinese', () => {
  const p = path.join(tmp, '测试 目录', 'ga.db');
  db = openDb(p);
  expect(fs.existsSync(p)).toBe(true);
});

test('openDb is idempotent on the same file', () => {
  openDb(f).close();
  expect(() => { db = openDb(f); }).not.toThrow();
});

test('task and node round-trip with Chinese text', () => {
  db = openDb(f);
  const t = createTask(db, { title: '登录功能', description: '给 todo 应用加登录', repoPath: 'D:/仓库', mode: 'single-claude' });
  const n = createNode(db, { taskId: t.id, parentId: null, role: 'general-engineer', vendor: 'claude', model: null, brief: '实现登录页', cwd: 'D:/仓库' });
  expect(getTask(db, t.id)?.title).toBe('登录功能');
  expect(getTask(db, t.id)?.status).toBe('running');
  expect(getNode(db, n.id)).toMatchObject({ status: 'pending', version: 1, brief: '实现登录页' });
  setTaskStatus(db, t.id, 'failed', 'x');
  expect(getTask(db, t.id)).toMatchObject({ status: 'failed', error: 'x' });
  expect(getTask(db, t.id)?.finishedAt).not.toBeNull();
});

test('transitionNode applies legal transitions and sets finishedAt on terminal', () => {
  const { d, n } = setup();
  for (const s of ['approved', 'queued', 'running', 'failed'] as const) transitionNode(d, n.id, s, s === 'failed' ? { error: 'boom' } : undefined);
  expect(getNode(d, n.id)).toMatchObject({ status: 'failed', error: 'boom' });
  expect(getNode(d, n.id)?.finishedAt).not.toBeNull();
});

test('transitionNode rejects illegal transition and leaves row unchanged', () => {
  const { d, n } = setup();
  expect(() => transitionNode(d, n.id, 'running')).toThrow(IllegalTransitionError);
  expect(getNode(d, n.id)?.status).toBe('pending');
});

test('appendEvent assigns per-node seq starting at 1', () => {
  const { d, n, other } = setup();
  expect(appendEvent(d, n.id, { kind: 'assistant_text', text: 'a' })).toBe(1);
  expect(appendEvent(d, n.id, { kind: 'assistant_text', text: 'b' })).toBe(2);
  expect(appendEvent(d, other.id, { kind: 'assistant_text', text: 'c' })).toBe(1);
  expect(listEvents(d, n.id).map(e => e.event)).toEqual([{ kind: 'assistant_text', text: 'a' }, { kind: 'assistant_text', text: 'b' }]);
});

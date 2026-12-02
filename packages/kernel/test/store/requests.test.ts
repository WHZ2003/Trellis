import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb, type Db } from '../../src/store/db.js';
import { createHumanRequest, createNode, createTask, expireHumanRequest, getHumanRequest, listHumanRequests,
  RequestClosedError, resolveHumanRequest } from '../../src/store/repo.js';

let tmp: string;
let db: Db;
let taskId: string;
let nodeId: string;

beforeEach(() => {
  tmp = path.join(os.tmpdir(), `req ${crypto.randomUUID()}`);
  fs.mkdirSync(tmp, { recursive: true });
  db = openDb(path.join(tmp, 'ga.db'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: tmp, mode: 'graph' }).id;
  nodeId = createNode(db, { taskId, parentId: null, role: 'worker', vendor: 'fake', model: null, brief: 'b', cwd: tmp }).id;
});
afterEach(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('human requests: create, resolve once, expire', () => {
  const r = createHumanRequest(db, { taskId, nodeId, kind: 'question', detail: { question: 'Which DB?' } });
  expect(r.status).toBe('open');
  expect(r.detail).toEqual({ question: 'Which DB?' });
  expect(r.response).toBeNull();
  expect(r.approvalKind).toBeNull();
  expect(r.resolvedAt).toBeNull();
  const done = resolveHumanRequest(db, r.id, { answer: 'SQLite' });
  expect(done.status).toBe('answered');
  expect(done.response).toEqual({ answer: 'SQLite' });
  expect(done.resolvedAt).not.toBeNull();
  expect(() => resolveHumanRequest(db, r.id, { answer: 'x' })).toThrow(RequestClosedError);
  expect(() => resolveHumanRequest(db, r.id, { answer: 'x' })).toThrow(`request ${r.id} is answered`);
  const q = createHumanRequest(db, { taskId, nodeId: null, kind: 'approval', approvalKind: 'final_merge', detail: {} });
  expect(q.nodeId).toBeNull();
  expect(q.approvalKind).toBe('final_merge');
  expireHumanRequest(db, q.id);
  expect(getHumanRequest(db, q.id)!.status).toBe('expired');
  expect(() => resolveHumanRequest(db, q.id, {})).toThrow(RequestClosedError);
  expect(listHumanRequests(db, taskId, 'open')).toEqual([]);
  expect(listHumanRequests(db, taskId).map((x) => x.status)).toEqual(['answered', 'expired']);
});

test('get returns undefined for an unknown id; list is scoped to the task', () => {
  expect(getHumanRequest(db, 'nope')).toBeUndefined();
  const other = createTask(db, { title: 't2', description: 'd', repoPath: tmp, mode: 'graph' }).id;
  createHumanRequest(db, { taskId: other, nodeId: null, kind: 'plan_review', detail: { plan: 1 } });
  expect(listHumanRequests(db, taskId)).toEqual([]);
  expect(listHumanRequests(db, other, 'open')).toHaveLength(1);
});

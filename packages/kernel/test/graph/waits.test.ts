import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { WaitGraph } from '../../src/graph/waits.js';
import { openDb, type Db } from '../../src/store/db.js';
import { addEdge, createNode, createTask, transitionNode } from '../../src/store/repo.js';

let tmp: string;
let db: Db;
let taskId: string;
beforeEach(() => {
  tmp = path.join(os.tmpdir(), `waits ${crypto.randomUUID()}`);
  fs.mkdirSync(tmp, { recursive: true });
  db = openDb(path.join(tmp, 'trellis.db'));
  taskId = createTask(db, { title: 'T', description: 'd', repoPath: 'D:/repo', mode: 'graph' }).id;
});
afterEach(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const mk = (key: string): string => createNode(db, { taskId, parentId: null, role: 'worker', vendor: 'claude', model: null, brief: 'b',
  cwd: `D:/wt/${key}`, key, title: key, depth: 1 }).id;
const dep = (from: string, to: string): void => addEdge(db, { taskId, from, to, kind: 'depends_on' });
const finish = (id: string): void => {
  for (const s of ['approved', 'queued', 'running', 'verifying', 'done'] as const) transitionNode(db, id, s);
};

test('depends_on of nodes that have not started is a wait on nodes not done', () => {
  const a = mk('a'); const b = mk('b'); const c = mk('c');
  dep(b, a);
  dep(c, a);
  addEdge(db, { taskId, from: a, to: b, kind: 'dispatch' });
  transitionNode(db, c, 'approved');
  transitionNode(db, c, 'queued');
  transitionNode(db, c, 'running'); // c has started: no longer waits
  expect(new WaitGraph(db, taskId).edges()).toEqual([{ from: b, to: a, kind: 'depends_on' }]);
});

test('done dependencies are no longer waits', () => {
  const a = mk('a'); const b = mk('b');
  dep(b, a);
  const g = new WaitGraph(db, taskId);
  expect(g.edges()).toHaveLength(1);
  finish(a);
  expect(g.edges()).toEqual([]);
});

test('a transient edge that closes a cycle is reported with the cycle path', () => {
  const a = mk('a'); const b = mk('b'); const c = mk('c');
  dep(b, a); // b waits on a
  const g = new WaitGraph(db, taskId);
  expect(g.cycleWith({ from: a, to: b, kind: 'ask' })).toEqual([a, b, a]);
  expect(g.cycleWith({ from: a, to: c, kind: 'ask' })).toBeNull();
  g.add({ from: c, to: b, kind: 'ask' });
  expect(g.cycleWith({ from: a, to: c, kind: 'ask' })).toEqual([a, c, b, a]);
  expect(g.cycleWith({ from: a, to: a, kind: 'ask' })).toEqual([a, a]);
});

test('removing a transient edge forgets it', () => {
  const a = mk('a'); const b = mk('b');
  const g = new WaitGraph(db, taskId);
  const undo = g.add({ from: b, to: a, kind: 'ask' });
  expect(g.edges()).toEqual([{ from: b, to: a, kind: 'ask' }]);
  expect(g.cycleWith({ from: a, to: b, kind: 'ask' })).toEqual([a, b, a]);
  undo();
  undo();
  expect(g.edges()).toEqual([]);
  expect(g.cycleWith({ from: a, to: b, kind: 'ask' })).toBeNull();
});

test('waits on forks and review nodes never close a cycle', () => {
  const a = mk('a'); const b = mk('b');
  dep(b, a);
  const g = new WaitGraph(db, taskId);
  // Forks and review nodes never wait on anyone, so a wait on them has no way back.
  expect(g.cycleWith({ from: a, to: 'fork:ask-1', kind: 'ask' })).toBeNull();
  g.add({ from: a, to: 'fork:ask-1', kind: 'ask' });
  expect(g.cycleWith({ from: b, to: 'fork:ask-2', kind: 'ask' })).toBeNull();
  expect(g.cycleWith({ from: b, to: 'review-1', kind: 'review' })).toBeNull();
  g.add({ from: b, to: 'review-1', kind: 'review' });
  expect(g.cycleWith({ from: a, to: 'review-1', kind: 'review' })).toBeNull();
});

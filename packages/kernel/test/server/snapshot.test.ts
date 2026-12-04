import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { beat, grantLeases, LEASE_MS } from '../../src/registry/store.js';
import { listTaskSummaries, taskSnapshot } from '../../src/server/snapshot.js';
import { openDb, type Db } from '../../src/store/db.js';
import { addEdge, createNode, createTask, getNode, transitionNode } from '../../src/store/repo.js';

let tmp: string;
let db: Db;
beforeEach(() => {
  tmp = path.join(os.tmpdir(), `snap 快照 ${crypto.randomUUID()}`);
  fs.mkdirSync(tmp, { recursive: true });
  db = openDb(path.join(tmp, 'trellis.db'));
});
afterEach(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('node views carry owns, overlapping keys and lost', () => {
  const taskId = createTask(db, { title: 'T', description: 'd', repoPath: tmp, mode: 'graph' }).id;
  const master = createNode(db, { taskId, parentId: null, role: 'orchestrator', vendor: 'claude', model: null, brief: 'b', cwd: tmp, key: 'master', title: 'M' });
  const mk = (key: string, paths: string[]) => {
    const n = createNode(db, { taskId, parentId: master.id, role: 'general-engineer', vendor: 'claude', model: null, brief: 'b', cwd: tmp,
      key, title: key, depth: 1, owns: { paths, interfaces: [] } });
    for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, n.id, s);
    return getNode(db, n.id)!;
  };
  const a = mk('a', ['src/**']);
  const b = mk('b', ['src/x.ts']);
  const c = mk('c', ['docs/**']);
  for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, master.id, s);
  const now = Date.now();
  beat(db, [a, b, c], now);
  grantLeases(db, a, now, false);
  grantLeases(db, b, now, false);
  grantLeases(db, c, now, false);
  const views = new Map(taskSnapshot(db, taskId, true)!.nodes.map((n) => [n.key, n]));
  expect(views.get('a')).toMatchObject({ owns: { paths: ['src/**'], interfaces: [] }, overlaps: ['b'], lost: false });
  expect(views.get('b')!.overlaps).toEqual(['a']);
  expect(views.get('c')!.overlaps).toEqual([]);
  expect(views.get('master')!.lost).toBe(true); // working, never beaten
  // A lease that ran out marks a working node lost (checked against a later clock).
  beat(db, [a], now - 2 * LEASE_MS);
  expect(taskSnapshot(db, taskId, true)!.nodes.find((n) => n.key === 'a')!.lost).toBe(true);
});

test('review nodes and review edges appear and do not count toward progress', () => {
  const taskId = createTask(db, { title: 'T', description: 'd', repoPath: tmp, mode: 'graph' }).id;
  const master = createNode(db, { taskId, parentId: null, role: 'orchestrator', vendor: 'claude', model: null, brief: 'b', cwd: tmp, key: 'master', title: 'M' });
  const walk = (id: string, to: ('approved' | 'queued' | 'running' | 'verifying' | 'done' | 'paused')[]) => { for (const s of to) transitionNode(db, id, s); };
  const a = createNode(db, { taskId, parentId: master.id, role: 'general-engineer', vendor: 'claude', model: null, brief: 'b', cwd: tmp,
    key: 'a', title: 'A', depth: 1 });
  const b = createNode(db, { taskId, parentId: master.id, role: 'general-engineer', vendor: 'claude', model: null, brief: 'b', cwd: tmp,
    key: 'b', title: 'B', depth: 1 });
  walk(a.id, ['approved', 'queued', 'running', 'verifying', 'done']);
  walk(b.id, ['approved', 'queued', 'running', 'verifying']);
  addEdge(db, { taskId, from: master.id, to: a.id, kind: 'dispatch' });
  addEdge(db, { taskId, from: master.id, to: b.id, kind: 'dispatch' });
  const ra = createNode(db, { taskId, parentId: a.id, kind: 'review', role: 'reviewer', vendor: 'codex', model: null, brief: 'r', cwd: tmp,
    key: 'a-review', title: 'Review: A', depth: 2, readOnly: true });
  const rb = createNode(db, { taskId, parentId: b.id, kind: 'review', role: 'reviewer', vendor: 'codex', model: null, brief: 'r', cwd: tmp,
    key: 'b-review', title: 'Review: B', depth: 2, readOnly: true });
  walk(ra.id, ['approved', 'queued', 'running', 'verifying', 'done']);
  walk(rb.id, ['approved', 'queued', 'running', 'paused']);
  addEdge(db, { taskId, from: a.id, to: ra.id, kind: 'review' });
  addEdge(db, { taskId, from: b.id, to: rb.id, kind: 'review' });
  const snap = taskSnapshot(db, taskId, true)!;
  const views = new Map(snap.nodes.map((n) => [n.key, n]));
  expect(views.get('a-review')).toMatchObject({ kind: 'review', parentId: a.id, readOnly: true, status: 'done' });
  expect(views.get('b-review')).toMatchObject({ kind: 'review', parentId: b.id, status: 'paused' });
  expect(views.get('a')!.kind).toBe('work');
  expect(views.get('master')!.kind).toBe('work');
  expect(snap.edges).toContainEqual({ from: a.id, to: ra.id, kind: 'review' });
  expect(snap.edges).toContainEqual({ from: b.id, to: rb.id, kind: 'review' });
  // Progress counts the work nodes: a is done, b is not; neither review node counts.
  expect(snap.task).toMatchObject({ doneNodes: 1, totalNodes: 2 });
  expect(listTaskSummaries(db).find((t) => t.id === taskId)).toMatchObject({ doneNodes: 1, totalNodes: 2 });
});

test('snapshot NodeView.mayDelegate', () => {
  const taskId = createTask(db, { title: 'T', description: 'd', repoPath: tmp, mode: 'graph' }).id;
  const master = createNode(db, { taskId, parentId: null, role: 'orchestrator', vendor: 'claude', model: null, brief: 'b', cwd: tmp, key: 'master', title: 'M' });
  const mk = (key: string, mayDelegate?: boolean) => createNode(db, { taskId, parentId: master.id, role: 'general-engineer', vendor: 'claude',
    model: null, brief: 'b', cwd: tmp, key, title: key, depth: 1, ...(mayDelegate === undefined ? {} : { mayDelegate }) });
  expect(mk('lead', true).mayDelegate).toBe(true);
  expect(mk('plain', false).mayDelegate).toBe(false);
  expect(mk('unset').mayDelegate).toBe(false);
  const views = new Map(taskSnapshot(db, taskId, true)!.nodes.map((n) => [n.key, n]));
  expect(views.get('lead')!.mayDelegate).toBe(true);
  expect(views.get('plain')!.mayDelegate).toBe(false);
  expect(views.get('unset')!.mayDelegate).toBe(false);
  expect(views.get('master')!.mayDelegate).toBe(false);
});

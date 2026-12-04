import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { beat, grantLeases, LEASE_MS } from '../../src/registry/store.js';
import { taskSnapshot } from '../../src/server/snapshot.js';
import { openDb, type Db } from '../../src/store/db.js';
import { createNode, createTask, getNode, transitionNode } from '../../src/store/repo.js';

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

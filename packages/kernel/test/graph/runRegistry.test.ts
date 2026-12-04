import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { NodeRecord, NodeStatus } from '../../src/core/types.js';
import { RunRegistry } from '../../src/graph/runRegistry.js';
import { liveLeases, listOverlaps, statusRecord } from '../../src/registry/store.js';
import { openDb, type Db } from '../../src/store/db.js';
import { countMetrics, createNode, createTask, getNode } from '../../src/store/repo.js';

let db: Db;
let dir: string;
let taskId: string;
let notices: string[];
let at: number;
const T0 = Date.parse('2026-12-04T10:00:00.000Z');

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis-runreg-'));
  db = openDb(path.join(dir, 'x.db'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: dir, mode: 'graph' }).id;
  notices = [];
  at = T0;
});
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const registry = (): RunRegistry =>
  new RunRegistry({ db, taskId, now: () => at, notice: (t) => notices.push(t), caseInsensitive: false });

function mk(key: string, paths: string[], status: NodeStatus = 'running'): NodeRecord {
  const n = createNode(db, { taskId, parentId: null, role: 'general-engineer', vendor: 'claude', model: null, brief: 'b', cwd: dir,
    key, title: key, owns: { paths, interfaces: [] } });
  db.prepare('UPDATE nodes SET status = ? WHERE id = ?').run(status, n.id);
  return getNode(db, n.id)!;
}

test('RunRegistry.claim tells each overlap once and records ownership_overlap', () => {
  const reg = registry();
  const a = mk('a', ['src/**']);
  const b = mk('b', ['src/x/**']);
  reg.claim(a);
  expect(notices).toEqual([]);
  reg.claim(b);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain('Nodes "a" and "b" both claim src/** / src/x/**');
  expect(countMetrics(db, taskId).ownership_overlap).toBe(1);
  expect(listOverlaps(db, taskId, at)).toHaveLength(1);
  reg.claim(b); // renewed: the same overlap is not told or counted again
  expect(notices).toHaveLength(1);
  expect(countMetrics(db, taskId).ownership_overlap).toBe(1);
});

test('releaseEnded releases only terminal nodes; heartbeat skips terminal nodes', () => {
  const reg = registry();
  const live = mk('live', ['a/**']);
  const done = mk('done', ['b/**']);
  reg.claim(live);
  reg.claim(done);
  expect(liveLeases(db, taskId, at).map((l) => l.nodeId).sort()).toEqual([live.id, done.id].sort());
  db.prepare("UPDATE nodes SET status = 'done' WHERE id = ?").run(done.id);
  reg.releaseEnded();
  expect(liveLeases(db, taskId, at).map((l) => l.nodeId)).toEqual([live.id]);

  at = T0 + 60_000;
  reg.heartbeat();
  const beaten = statusRecord(db, getNode(db, live.id)!, at);
  const skipped = statusRecord(db, getNode(db, done.id)!, at);
  expect(beaten.heartbeatAt).not.toBeNull();
  expect(Date.parse(beaten.heartbeatAt!)).toBe(at);
  expect(skipped.heartbeatAt === null || Date.parse(skipped.heartbeatAt) < at).toBe(true);

  reg.releaseAll();
  expect(liveLeases(db, taskId, at)).toEqual([]);
});

test('beatOne renews one node; a missing node does nothing', () => {
  const reg = registry();
  const n = mk('one', []);
  at = T0 + 5_000;
  reg.beatOne(n.id);
  expect(Date.parse(statusRecord(db, getNode(db, n.id)!, at).heartbeatAt!)).toBe(at);
  expect(() => reg.beatOne('nope')).not.toThrow();
});

test('policyFor passes a read-only node or one with no base commit', async () => {
  const reg = registry();
  const n = mk('p', []);
  expect(await reg.policyFor(n)).toBeNull();
  expect(await reg.policyFor({ ...n, readOnly: true, baseCommit: 'abc' })).toBeNull();
});

test("the policy check does not treat ancestors' or descendants' leases as foreign", async () => {
  const git = (...a: string[]): string => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'README.md'), 'x');
  git('add', '-A'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  const reg = registry();
  const parent = mk('parent', ['src/**']);
  const kid = createNode(db, { taskId, parentId: parent.id, role: 'general-engineer', vendor: 'claude', model: null, brief: 'b', cwd: dir,
    key: 'kid', title: 'kid', owns: { paths: ['src/x/**'], interfaces: [] } });
  const other = mk('other', ['lib/**']);
  for (const n of [parent, getNode(db, kid.id)!, other]) { db.prepare("UPDATE nodes SET status = 'running' WHERE id = ?").run(n.id); reg.claim(getNode(db, n.id)!); }
  fs.mkdirSync(path.join(dir, 'src', 'x'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'lib'));
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), '1');
  fs.writeFileSync(path.join(dir, 'src', 'x', 'b.ts'), '1');
  db.prepare('UPDATE nodes SET base_commit = ? WHERE id IN (?, ?)').run(base, parent.id, kid.id);
  // the parent touching its sub-node's area, and the sub-node touching its parent's: neither is foreign
  expect(await reg.policyFor(getNode(db, parent.id)!)).toBeNull();
  expect(await reg.policyFor(getNode(db, kid.id)!)).toBeNull();
  // a file in an unrelated node's area still is
  fs.writeFileSync(path.join(dir, 'lib', 'c.ts'), '1');
  expect(await reg.policyFor(getNode(db, kid.id)!)).toContain('lib/c.ts: owned by node "other"');
});

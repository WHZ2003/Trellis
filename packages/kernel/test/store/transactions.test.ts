import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb, type Db } from '../../src/store/db.js';
import { inTransaction, onStoreChange, type StoreChange } from '../../src/store/changes.js';
import { addEdge, createNode, createTask, getNode, setNodeSession, setTaskGitInfo, setTaskPlan, setTaskStatus,
  transitionNode } from '../../src/store/repo.js';

let tmp: string;
let db: Db;
let taskId: string;
let nodeId: string;

beforeEach(() => {
  tmp = path.join(os.tmpdir(), `txn ${crypto.randomUUID()}`);
  fs.mkdirSync(tmp, { recursive: true });
  db = openDb(path.join(tmp, 'ga.db'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: tmp, mode: 'graph' }).id;
  nodeId = createNode(db, { taskId, parentId: null, role: 'worker', vendor: 'fake', model: null, brief: 'b', cwd: tmp }).id;
});
afterEach(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

function collect(): { seen: StoreChange[]; off: () => void } {
  const seen: StoreChange[] = [];
  return { seen, off: onStoreChange((c) => seen.push(c)) };
}
const nodeCount = (d: Db): number => (d.prepare('SELECT COUNT(*) AS n FROM nodes').get() as { n: number }).n;

function writeBatch(): void {
  const b = createNode(db, { taskId, parentId: nodeId, role: 'worker', vendor: 'fake', model: null, brief: 'b', cwd: tmp });
  addEdge(db, { taskId, from: nodeId, to: b.id, kind: 'depends_on' });
  transitionNode(db, b.id, 'approved');
}

test('writes inside inTransaction that roll back emit nothing and leave no rows', () => {
  const { seen, off } = collect();
  expect(() => inTransaction(db, () => { writeBatch(); throw new Error('rollback'); })).toThrow('rollback');
  off();
  expect(seen).toEqual([]);
  expect(nodeCount(db)).toBe(1);
});

test('writes inside inTransaction emit once each, after the outermost commit, visible from a second connection', () => {
  const other = openDb(path.join(tmp, 'ga.db'));
  const rowsSeen: number[] = [];
  const seen: StoreChange[] = [];
  const off = onStoreChange((c) => { seen.push(c); rowsSeen.push(nodeCount(other)); });
  let insideCount = -1;
  inTransaction(db, () => {
    inTransaction(db, () => { writeBatch(); });
    insideCount = seen.length; // the nested level flushed nothing
  });
  off();
  other.close();
  expect(insideCount).toBe(0);
  expect(seen.map((c) => c.kind)).toEqual(['node', 'node', 'node']);
  expect(rowsSeen).toEqual([2, 2, 2]);
});

test('a rolled-back inner level discards only its own changes when the outer level catches it', () => {
  const { seen, off } = collect();
  inTransaction(db, () => {
    setTaskStatus(db, taskId, 'running');
    try { inTransaction(db, () => { writeBatch(); throw new Error('inner'); }); } catch { /* caught */ }
  });
  off();
  expect(seen).toEqual([{ taskId, kind: 'task' }]);
  expect(getNode(db, nodeId)).toBeDefined();
  expect(nodeCount(db)).toBe(1);
});

test('writes that match no row emit nothing', () => {
  const { seen, off } = collect();
  setTaskStatus(db, 'nope', 'done');
  setTaskGitInfo(db, 'nope', { targetBranch: 'b', baseCommit: 'c' });
  setTaskPlan(db, 'nope', '{}');
  setNodeSession(db, 'nope', 's');
  off();
  expect(seen).toEqual([]);
});

test('no code outside the helper opens a transaction directly', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
  const offenders: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith('.ts') && e.name !== 'changes.ts' && fs.readFileSync(p, 'utf8').includes('db.transaction(')) offenders.push(p);
    }
  };
  walk(root);
  expect(offenders).toEqual([]);
});

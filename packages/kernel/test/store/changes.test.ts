import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb, type Db } from '../../src/store/db.js';
import { emitStoreChange, onStoreChange, type StoreChange } from '../../src/store/changes.js';
import { appendEvent, appendLedger, createHumanRequest, createNode, createTask, expireHumanRequest, recordMetric,
  resolveHumanRequest, setNodeSession, setTaskStatus, transitionNode, updateNode } from '../../src/store/repo.js';

let tmp: string;
let db: Db;
let taskId: string;
let nodeId: string;

beforeEach(() => {
  tmp = path.join(os.tmpdir(), `chg ${crypto.randomUUID()}`);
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

test('every repo write emits one change with its task id', () => {
  const { seen, off } = collect();
  transitionNode(db, nodeId, 'approved');
  appendEvent(db, nodeId, { kind: 'notice', level: 'warning', message: 'x' });
  off();
  expect(seen).toEqual([{ taskId, nodeId, kind: 'node' }, { taskId, nodeId, kind: 'event' }]);
});

test('task-level writes carry only the task id; other writers map to their kind', () => {
  const { seen, off } = collect();
  setTaskStatus(db, taskId, 'done');
  recordMetric(db, { taskId, kind: 'stall' });
  recordMetric(db, { taskId, nodeId, kind: 'stall' });
  appendLedger(db, { taskId, parentNodeId: nodeId, round: 1, source: 'kernel',
    entry: { satisfied: false, looping: false, progressing: true, next: 'n' } });
  setNodeSession(db, nodeId, 's1');
  updateNode(db, nodeId, { summary: 'x' });
  const r = createHumanRequest(db, { taskId, nodeId, kind: 'question', detail: {} });
  resolveHumanRequest(db, r.id, 'a');
  const r2 = createHumanRequest(db, { taskId, nodeId: null, kind: 'plan_review', detail: {} });
  expireHumanRequest(db, r2.id);
  off();
  expect(seen).toEqual([
    { taskId, kind: 'task' }, { taskId, kind: 'metric' }, { taskId, nodeId, kind: 'metric' },
    { taskId, nodeId, kind: 'ledger' }, { taskId, nodeId, kind: 'node' }, { taskId, nodeId, kind: 'node' },
    { taskId, nodeId, kind: 'request' }, { taskId, nodeId, kind: 'request' },
    { taskId, kind: 'request' }, { taskId, kind: 'request' },
  ]);
});

test('a failed write emits nothing', () => {
  const { seen, off } = collect();
  expect(() => transitionNode(db, nodeId, 'done')).toThrow();
  off();
  expect(seen).toEqual([]);
});

test('a throwing listener neither breaks the writer nor starves other listeners; off unsubscribes', () => {
  const offBad = onStoreChange(() => { throw new Error('boom'); });
  const { seen, off } = collect();
  expect(() => transitionNode(db, nodeId, 'approved')).not.toThrow();
  expect(seen).toHaveLength(1);
  offBad(); off();
  emitStoreChange(db, { taskId, kind: 'task' });
  expect(seen).toHaveLength(1);
});

test('listeners run after the write has committed', () => {
  let seenStatus: string | undefined;
  const off = onStoreChange(() => {
    seenStatus = (db.prepare('SELECT status FROM nodes WHERE id = ?').get(nodeId) as { status: string }).status;
  });
  transitionNode(db, nodeId, 'approved');
  off();
  expect(seenStatus).toBe('approved');
});

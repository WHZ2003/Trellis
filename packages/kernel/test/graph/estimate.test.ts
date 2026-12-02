import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { NodeStatus, Vendor } from '../../src/core/types.js';
import { estimatePlanUsd } from '../../src/graph/estimate.js';
import type { PlanNodeSpec, PlanSpec } from '../../src/graph/plan.js';
import { openDb, type Db } from '../../src/store/db.js';
import { appendEvent, createNode, createTask, transitionNode } from '../../src/store/repo.js';

let tmp: string;
let db: Db;

beforeEach(() => {
  tmp = path.join(os.tmpdir(), `est ${crypto.randomUUID()}`);
  fs.mkdirSync(tmp, { recursive: true });
  db = openDb(path.join(tmp, 'ga.db'));
});
afterEach(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const newTask = (): string => createTask(db, { title: 't', description: 'd', repoPath: tmp, mode: 'graph' }).id;

/** A node of `vendor` at `depth` that reported one usage event per entry of `costs`, ending in `status`. */
function pastNode(taskId: string, vendor: Vendor, costs: (number | null)[], opts: { depth?: number; status?: NodeStatus } = {}): void {
  const n = createNode(db, { taskId, parentId: null, role: 'worker', vendor, model: null, brief: 'b', cwd: tmp, depth: opts.depth ?? 1 });
  for (const costUsd of costs) appendEvent(db, n.id, { kind: 'usage', inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, costUsd });
  appendEvent(db, n.id, { kind: 'turn_completed', ok: true });
  const status = opts.status ?? 'done';
  for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, n.id, s);
  if (status === 'done') transitionNode(db, n.id, 'verifying');
  if (status !== 'running') transitionNode(db, n.id, status);
}

const node = (key: string, vendor?: Vendor): PlanNodeSpec =>
  ({ key, title: key, goal: 'g', deliverables: 'd', doneCommands: ['npm test'], ...(vendor ? { vendor } : {}) });

test('estimate: median historical node cost per vendor, null without history', () => {
  const plan: PlanSpec = { nodes: [node('a'), node('b', 'codex'), node('c', 'claude')] };
  expect(estimatePlanUsd(db, plan, 'claude')).toBeNull(); // no history at all

  const t1 = newTask();
  pastNode(t1, 'claude', [1]);
  pastNode(t1, 'claude', [3]);
  pastNode(t1, 'claude', [10]);
  pastNode(t1, 'claude', [0.5, 1.5]); // costs of one node add up: 2
  // Not counted: the master (depth 0), a node that did not finish as done, a node still running, a node with no cost.
  pastNode(t1, 'claude', [100], { depth: 0 });
  pastNode(t1, 'claude', [50], { status: 'failed' });
  pastNode(t1, 'claude', [70], { status: 'running' });
  pastNode(t1, 'claude', [null]);

  // claude history 1, 2, 3, 10 → median 2.5; codex has none yet.
  expect(estimatePlanUsd(db, { nodes: [node('a'), node('c', 'claude')] }, 'claude')).toBe(5);
  expect(estimatePlanUsd(db, plan, 'claude')).toBeNull();
  expect(estimatePlanUsd(db, { nodes: [node('a')] }, 'codex')).toBeNull(); // the default vendor counts for unset vendors

  pastNode(newTask(), 'codex', [4], { depth: 2 }); // any task, any depth below the master
  expect(estimatePlanUsd(db, plan, 'claude')).toBe(2.5 + 4 + 2.5);
  expect(estimatePlanUsd(db, plan, 'codex')).toBe(4 + 4 + 2.5);
});

test('estimate: a plan that is not well formed has no estimate', () => {
  pastNode(newTask(), 'claude', [1]);
  expect(estimatePlanUsd(db, { nodes: 'a' } as unknown as PlanSpec, 'claude')).toBeNull();
  expect(estimatePlanUsd(db, { nodes: [null] } as unknown as PlanSpec, 'claude')).toBeNull();
  expect(estimatePlanUsd(db, null as unknown as PlanSpec, 'claude')).toBeNull();
  expect(estimatePlanUsd(db, { nodes: [node('a', 'gemini' as Vendor)] }, 'claude')).toBeNull();
});

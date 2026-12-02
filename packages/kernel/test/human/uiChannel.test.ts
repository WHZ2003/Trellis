import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { HumanContext } from '../../src/graph/human.js';
import type { PlanSpec } from '../../src/graph/plan.js';
import { createUiHumanChannel, type HumanResponse, type UiHumanChannel } from '../../src/human/uiChannel.js';
import { onStoreChange } from '../../src/store/changes.js';
import { openDb, type Db } from '../../src/store/db.js';
import { createHumanRequest, createNode, createTask, getHumanRequest, listHumanRequests, RequestClosedError } from '../../src/store/repo.js';

let tmp: string;
let db: Db;
let taskId: string;
let nodeId: string;
let ctx: HumanContext;
let ch: UiHumanChannel;

beforeEach(() => {
  tmp = path.join(os.tmpdir(), `ui ${crypto.randomUUID()}`);
  fs.mkdirSync(tmp, { recursive: true });
  db = openDb(path.join(tmp, 'ga.db'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: tmp, mode: 'graph' }).id;
  nodeId = createNode(db, { taskId, parentId: null, role: 'worker', vendor: 'fake', model: null, brief: 'b', cwd: tmp }).id;
  ctx = { taskId, nodeId, signal: new AbortController().signal };
  ch = createUiHumanChannel(db);
});
afterEach(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const plan: PlanSpec = { nodes: [{ key: 'a', title: 'A', goal: 'g', deliverables: 'd', doneCommands: ['npm test'] }] };
const onlyOpen = () => {
  const open = listHumanRequests(db, taskId, 'open');
  expect(open).toHaveLength(1);
  return open[0]!;
};

test('a question waits for the web answer', async () => {
  const p = ch.ask(ctx, 'Which DB?');
  const [req] = listHumanRequests(db, taskId, 'open');
  expect(req).toMatchObject({ kind: 'question', nodeId, approvalKind: null, detail: { question: 'Which DB?' } });
  ch.respond(req!.id, { answer: 'SQLite' });
  expect(await p).toBe('SQLite');
  expect(getHumanRequest(db, req!.id)).toMatchObject({ status: 'answered', response: { answer: 'SQLite' } });
  expect(() => ch.respond(req!.id, { answer: 'again' })).toThrow(RequestClosedError);
});

test('aborting the turn expires the request; a late answer is refused', async () => {
  const ac = new AbortController();
  const p = ch.ask({ ...ctx, signal: ac.signal }, 'q');
  ac.abort();
  expect(await p).toBeNull();
  const [req] = listHumanRequests(db, taskId);
  expect(req!.status).toBe('expired');
  expect(() => ch.respond(req!.id, { answer: 'late' })).toThrow(RequestClosedError);
  expect(getHumanRequest(db, req!.id)).toMatchObject({ status: 'expired', response: null });
});

test('a signal that is already aborted expires the request at once', async () => {
  const signal = AbortSignal.abort('turn-ended');
  expect(await ch.ask({ ...ctx, signal }, 'q')).toBeNull();
  expect(await ch.approve({ ...ctx, signal }, 'rerun', 'r')).toBe(false);
  await expect(ch.reviewPlan({ ...ctx, signal }, plan, null)).rejects.toThrow(RequestClosedError);
  expect(listHumanRequests(db, taskId).map((r) => r.status)).toEqual(['expired', 'expired', 'expired']);
});

test('approvals carry their kind and detail; a refusal is false; an aborted approval is a refusal and expires', async () => {
  const granted = ch.approve({ ...ctx, nodeId: null }, 'final_merge', 'Merge trellis/x into main');
  const req = onlyOpen();
  expect(req).toMatchObject({ kind: 'approval', approvalKind: 'final_merge', nodeId: null, detail: { text: 'Merge trellis/x into main' } });
  ch.respond(req.id, { approved: true });
  expect(await granted).toBe(true);

  const refused = ch.approve(ctx, 'rerun', 'Rerun a');
  ch.respond(onlyOpen().id, { approved: false });
  expect(await refused).toBe(false);

  const ac = new AbortController();
  const aborted = ch.approve({ ...ctx, signal: ac.signal }, 'node_add', 'Add b');
  const pending = onlyOpen();
  ac.abort();
  expect(await aborted).toBe(false);
  expect(getHumanRequest(db, pending.id)!.status).toBe('expired');
  expect(() => ch.respond(pending.id, { approved: true })).toThrow(RequestClosedError);
});

test('plan review: approve returns the plan the user sent, revise the feedback; problems are shown with the plan', async () => {
  const edited: PlanSpec = { nodes: [{ ...plan.nodes[0]!, title: 'A, edited' }] };
  const first = ch.reviewPlan(ctx, plan, 1.25);
  const req = onlyOpen();
  expect(req).toMatchObject({ kind: 'plan_review', nodeId, detail: { plan, estimateUsd: 1.25 } });
  ch.respond(req.id, { decision: 'approve', plan: edited });
  expect(await first).toEqual({ decision: 'approve', plan: edited });

  const second = ch.reviewPlan(ctx, edited, null, ['Node "a" needs a non-empty goal.']);
  const again = onlyOpen();
  expect(again.detail).toEqual({ plan: edited, estimateUsd: null, errors: ['Node "a" needs a non-empty goal.'] });
  ch.respond(again.id, { decision: 'revise', feedback: 'Split it in two.' });
  expect(await second).toEqual({ decision: 'revise', feedback: 'Split it in two.' });
});

test('plan review rejects with RequestClosedError when its turn ends first', async () => {
  const ac = new AbortController();
  const p = ch.reviewPlan({ ...ctx, signal: ac.signal }, plan, null);
  const req = onlyOpen();
  ac.abort('turn-ended');
  await expect(p).rejects.toThrow(RequestClosedError);
  expect(getHumanRequest(db, req.id)!.status).toBe('expired');
});

test('a response of the wrong type is a TypeError and leaves the request open', async () => {
  const q = ch.ask(ctx, 'q');
  const a = ch.approve(ctx, 'replan', 'r');
  const r = ch.reviewPlan(ctx, plan, null);
  const [qr, ar, rr] = listHumanRequests(db, taskId, 'open');
  const wrong: [string, unknown][] = [
    [qr!.id, { approved: true }], [qr!.id, { answer: 42 }], [qr!.id, null], [qr!.id, 'SQLite'],
    [ar!.id, { answer: 'yes' }], [ar!.id, { approved: 'yes' }],
    [rr!.id, { decision: 'approve' }], [rr!.id, { decision: 'approve', plan: null }],
    [rr!.id, { decision: 'revise', feedback: 3 }], [rr!.id, { decision: 'maybe' }], [rr!.id, { answer: 'x' }],
  ];
  for (const [id, response] of wrong) expect(() => ch.respond(id, response as HumanResponse)).toThrow(TypeError);
  expect(listHumanRequests(db, taskId, 'open')).toHaveLength(3);
  ch.respond(qr!.id, { answer: 'fine', approved: true } as unknown as HumanResponse);
  ch.respond(ar!.id, { approved: true });
  ch.respond(rr!.id, { decision: 'revise', feedback: 'no' });
  expect(await q).toBe('fine');
  expect(await a).toBe(true);
  expect(await r).toEqual({ decision: 'revise', feedback: 'no' });
  expect(getHumanRequest(db, qr!.id)!.response).toEqual({ answer: 'fine' }); // only the fields of its kind are kept
});

test('an unknown request throws; an open request nobody here waits for is expired and refused', () => {
  expect(() => ch.respond('nope', { answer: 'x' })).toThrow('Request not found: nope');
  // Left open by an earlier process (or another channel): answering it would reach nobody.
  const stray = createHumanRequest(db, { taskId, nodeId, kind: 'question', detail: { question: 'old' } });
  expect(() => ch.respond(stray.id, { answer: 'x' })).toThrow(RequestClosedError);
  expect(getHumanRequest(db, stray.id)!.status).toBe('expired');
});

test('a listener that answers as soon as the request appears is heard', async () => {
  const off = onStoreChange((c) => {
    if (c.kind !== 'request') return;
    for (const r of listHumanRequests(db, taskId, 'open')) ch.respond(r.id, { answer: 'right away' });
  });
  try {
    expect(await ch.ask(ctx, 'q')).toBe('right away');
  } finally {
    off();
  }
});

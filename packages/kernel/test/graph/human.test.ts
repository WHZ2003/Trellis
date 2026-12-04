import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { NodeRecord, TurnOutcome } from '../../src/core/types.js';
import {
  headlessHuman, requestApproval, requestPlanReview, TurnScopes, type HumanChannel, type HumanContext,
} from '../../src/graph/human.js';
import type { TurnExecutor, TurnInput } from '../../src/graph/nodeRunner.js';
import type { PlanSpec } from '../../src/graph/plan.js';
import { HEADLESS_ANSWER } from '../../src/graph/prompts.js';
import { createUiHumanChannel } from '../../src/human/uiChannel.js';
import { openDb, type Db } from '../../src/store/db.js';
import {
  countMetrics, createHumanRequest, createNode, createTask, getNode, listHumanRequests, transitionNode,
} from '../../src/store/repo.js';

let tmp: string;
let db: Db;
let taskId: string;
let ctx: HumanContext;

beforeEach(() => {
  tmp = path.join(os.tmpdir(), `human ${crypto.randomUUID()}`);
  fs.mkdirSync(tmp, { recursive: true });
  db = openDb(path.join(tmp, 'ga.db'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: tmp, mode: 'graph' }).id;
  ctx = { taskId, nodeId: null, signal: new AbortController().signal };
});
afterEach(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const plan: PlanSpec = { nodes: [{ key: 'a', title: 'A', goal: 'g', deliverables: 'd', doneCommands: ['npm test'] }] };
const OK: TurnOutcome = { ok: true, exitCode: 0, timedOut: false, canceled: false };

function runningNode(): NodeRecord {
  const n = createNode(db, { taskId, parentId: null, role: 'worker', vendor: 'fake', model: null, brief: 'b', cwd: tmp });
  for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, n.id, s);
  return getNode(db, n.id)!;
}
const turn = (node: NodeRecord, signal: AbortSignal): TurnInput => ({
  node, prompt: 'p', resume: false, autonomy: 'edits', allowCommands: [], noSubagents: true, timeoutMs: 1000, signal,
});

test('headless: the fixed answer, every approval but permission, the plan unchanged', async () => {
  const h = headlessHuman();
  expect(h.headless).toBe(true);
  expect(await h.ask(ctx, 'Which DB?')).toBe(HEADLESS_ANSWER);
  for (const kind of ['node_add', 'rerun', 'replan', 'final_merge'] as const) expect(await h.approve(ctx, kind, 'd')).toBe(true);
  expect(await h.approve(ctx, 'permission', 'Bash: rm -rf build')).toBe(false);
  expect(await h.reviewPlan(ctx, plan, 2)).toEqual({ decision: 'approve', plan });
});

test('automatic headless approvals and plan reviews count as auto_approval; a person\'s answers do not', async () => {
  const headless = headlessHuman();
  expect(await requestApproval(db, headless, ctx, 'rerun', 'Rerun a')).toBe(true);
  expect(await requestApproval(db, headless, ctx, 'permission', 'Bash: ls')).toBe(false); // refused: nothing approved
  expect(await requestPlanReview(db, headless, ctx, plan, null)).toEqual({ decision: 'approve', plan });
  expect(countMetrics(db, taskId).auto_approval).toBe(2);

  const person: HumanChannel = {
    headless: false, ask: async () => 'x', approve: async () => true, reviewPlan: async (_c, p) => ({ decision: 'approve', plan: p }),
  };
  expect(await requestApproval(db, person, ctx, 'final_merge', 'Merge')).toBe(true);
  expect(await requestPlanReview(db, person, ctx, plan, null)).toEqual({ decision: 'approve', plan });
  expect(countMetrics(db, taskId).auto_approval).toBe(2);
});

test("an auto_approval row carries the owning node's id: the asking node's, none for the kernel's own approvals", async () => {
  const headless = headlessHuman();
  const master = runningNode();
  const lead = runningNode();
  expect(await requestPlanReview(db, headless, { ...ctx, nodeId: master.id }, plan, null)).toEqual({ decision: 'approve', plan });
  expect(await requestPlanReview(db, headless, { ...ctx, nodeId: lead.id }, plan, null)).toEqual({ decision: 'approve', plan });
  expect(await requestApproval(db, headless, { ...ctx, nodeId: lead.id }, 'node_add', 'Add k-b')).toBe(true);
  expect(await requestApproval(db, headless, ctx, 'final_merge', 'Merge')).toBe(true);
  const rows = db.prepare("SELECT node_id AS nodeId, detail_json AS detail FROM metric_events WHERE kind = 'auto_approval' ORDER BY id")
    .all() as { nodeId: string | null; detail: string }[];
  expect(rows.map((r) => [r.nodeId, JSON.parse(r.detail).kind])).toEqual([
    [master.id, 'plan'], [lead.id, 'plan'], [lead.id, 'node_add'], [null, 'final_merge'],
  ]);
});

test('a channel that ignores the signal: the approval is refused and the review is null once the signal aborts', async () => {
  const deaf: HumanChannel = {
    headless: false, ask: () => new Promise(() => {}), approve: () => new Promise(() => {}), reviewPlan: () => new Promise(() => {}),
  };
  const ac = new AbortController();
  const approval = requestApproval(db, deaf, { ...ctx, signal: ac.signal }, 'replan', 'r');
  const review = requestPlanReview(db, deaf, { ...ctx, signal: ac.signal }, plan, null);
  ac.abort();
  expect(await approval).toBe(false);
  expect(await review).toBeNull();
});

test('a node turn has its own signal; when the turn ends its requests expire and a waiting node runs again before the caller sees the outcome', async () => {
  const node = runningNode();
  const ch = createUiHumanChannel(db);
  let turnSignal: AbortSignal | undefined;
  let asked: Promise<string | null> | undefined;
  const inner: TurnExecutor = {
    async run(input) {
      turnSignal = scopes.signal(input.node.id);
      transitionNode(db, input.node.id, 'waiting_input');
      asked = ch.ask({ taskId, nodeId: input.node.id, signal: turnSignal }, 'Which colour?');
      return OK;
    },
  };
  const scopes = new TurnScopes(db, inner);
  expect(scopes.signal(node.id).aborted).toBe(true); // no turn in flight

  const outcome = await scopes.executor.run(turn(node, new AbortController().signal));

  // What the runner sees when the outcome reaches it:
  expect(outcome).toEqual(OK);
  expect(getNode(db, node.id)!.status).toBe('running');
  expect(listHumanRequests(db, taskId).map((r) => r.status)).toEqual(['expired']);
  expect(turnSignal!.aborted).toBe(true);
  expect(turnSignal!.reason).toBe('turn-ended');
  expect(await asked!).toBeNull();
  expect(scopes.signal(node.id).aborted).toBe(true);
});

test('R9: requests the run keeps outlive the turn; the rest of the node\'s requests still expire with it', async () => {
  const node = runningNode();
  let kept: string | undefined;
  const inner: TurnExecutor = {
    async run(input) {
      kept = createHumanRequest(db, { taskId, nodeId: input.node.id, kind: 'question', detail: { question: 'q' } }).id;
      createHumanRequest(db, { taskId, nodeId: input.node.id, kind: 'approval', approvalKind: 'permission', detail: { text: 'Bash: ls' } });
      return OK;
    },
  };
  const scopes = new TurnScopes(db, inner, { keep: (r) => r.kind === 'question' });

  await scopes.executor.run(turn(node, new AbortController().signal));

  expect(listHumanRequests(db, taskId).map((r) => [r.kind, r.status])).toEqual([['question', 'open'], ['approval', 'expired']]);
  expect(listHumanRequests(db, taskId, 'open').map((r) => r.id)).toEqual([kept]);
});

test('aborting the run aborts the turn signal; a node in needs_attention runs again; other nodes\' requests stay open', async () => {
  const node = runningNode();
  const other = runningNode();
  const elsewhere = createHumanRequest(db, { taskId, nodeId: other.id, kind: 'question', detail: { question: 'q' } });
  const run = new AbortController();
  let turnSignal: AbortSignal | undefined;
  const inner: TurnExecutor = {
    run: (input) => new Promise((resolve) => {
      turnSignal = scopes.signal(input.node.id);
      transitionNode(db, input.node.id, 'needs_attention');
      // A request no channel watches: the turn's end still expires it.
      createHumanRequest(db, { taskId, nodeId: input.node.id, kind: 'approval', approvalKind: 'permission', detail: { text: 'Bash: ls' } });
      input.signal.addEventListener('abort', () => resolve({ ...OK, ok: false, canceled: true }), { once: true });
    }),
  };
  const scopes = new TurnScopes(db, inner);

  const outcome = scopes.executor.run(turn(node, run.signal));
  await Promise.resolve();
  expect(turnSignal!.aborted).toBe(false);
  run.abort('stop');
  expect(turnSignal!.aborted).toBe(true);
  expect(turnSignal!.reason).toBe('stop');
  expect((await outcome).canceled).toBe(true);

  expect(getNode(db, node.id)!.status).toBe('running');
  const byNode = new Map(listHumanRequests(db, taskId).map((r) => [r.nodeId, r.status]));
  expect(byNode.get(node.id)).toBe('expired');
  expect(byNode.get(other.id)).toBe('open');
  expect(listHumanRequests(db, taskId, 'open').map((r) => r.id)).toEqual([elsewhere.id]);
});

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { FALLBACK } from '../helpers/catalog.js';
import type { AgentSession, SessionOpen } from '../../src/adapters/session.js';
import type { Vendor } from '../../src/core/types.js';
import type { GraphControl } from '../../src/graph/control.js';
import type { TurnInput } from '../../src/graph/nodeRunner.js';
import { runGraphTask, type GraphRunInput } from '../../src/graph/orchestrator.js';
import type { PlanNodeSpec, PlanSpec } from '../../src/graph/plan.js';
import { tag } from '../../src/graph/prompts.js';
import { DEFAULT_LIMITS, type GraphLimits } from '../../src/graph/scheduler.js';
import { createSessionExecutor } from '../../src/graph/sessionExecutor.js';
import { createUiHumanChannel, type HumanResponse, type UiHumanChannel } from '../../src/human/uiChannel.js';
import type { ToolHandlers, ToolReply } from '../../src/mcp/toolServer.js';
import { onStoreChange } from '../../src/store/changes.js';
import { openDb, type Db } from '../../src/store/db.js';
import {
  countMetrics, getHumanRequest, getNode, getTask, listEdges, listHumanRequests, listLedger, listNodes,
  type HumanRequestKind, type HumanRequestRecord,
} from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo } from '../helpers/gitRepo.js';
import { memoryToolHost, scriptedExecutor, type ScriptResult } from '../helpers/graphHarness.js';

const T = 30_000;
let db: Db;
let repo: { dir: string; head: string };
let dataDir: string;
let ch: UiHumanChannel;
const offs: (() => void)[] = [];

beforeEach(async () => {
  const r = await makeTempRepo();
  repo = { dir: r.dir, head: r.head! };
  dataDir = path.join(path.dirname(r.dir), 'data 数据');
  db = openDb(path.join(dataDir, 'trellis.db'));
  ch = createUiHumanChannel(db);
});
afterEach(() => {
  for (const off of offs.splice(0)) off();
  db.close();
  cleanupTempRepos();
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
/** Gate command: exits 0 when every file exists in the node's worktree. */
const exists = (...files: string[]): string =>
  `node -e "process.exit(${files.map((f) => `require('fs').existsSync('${f}')`).join('&&')}?0:1)"`;
const spec = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec => ({
  key, title: `Title ${key}`, goal: `Goal of ${key}`, deliverables: `${key}.txt`, doneCommands: [exists(`${key}.txt`)], ...over,
});
// R1: the master is scripted by prompt content, never by call index.
const isPlanning = (p: string): boolean => p.startsWith('[from: kernel]\nYou are the master agent');
const isWake = (p: string): boolean => p.startsWith('[from: kernel]\nChild nodes have finished');
/** R9: the user's decision on the master's plan, delivered as a turn of its own. */
const isPlanDecision = (p: string): boolean => p.startsWith('[from: kernel]\nThe user reviewed your plan');
const isUser = (p: string): boolean => p.startsWith('[from: user]\n');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await sleep(10);
};
const writeOwnFile = async (i: TurnInput): Promise<ScriptResult> =>
  ({ writes: { [`${i.node.key}.txt`]: `${i.node.key}\n` }, finalText: `wrote ${i.node.key}.txt` });

/** R9: the immediate tool replies of an interactive run. */
const SUBMITTED = "Submitted for the user's review. End your turn now; you will be woken with the decision.";
const QUESTION_SENT = 'Your question was sent to the user. End your turn now; you will be resumed with the answer.';
const APPROVAL_NEEDED = "This needs the user's approval. End your turn now; you will be woken with the decision.";

type Script = (i: TurnInput, tools: ToolHandlers) => Promise<ScriptResult>;

/** A graph run whose human channel is the web-backed one (`ch`); every node gets the tool handlers. */
function harness(master: Script, child: Script,
  over: Partial<Omit<GraphRunInput, 'limits'>> & { limits?: Partial<GraphLimits> } = {}) {
  const host = memoryToolHost();
  let control: GraphControl | undefined;
  const exec = scriptedExecutor((i) => (i.node.key === 'master' ? master : child)(i, host.handlers()));
  const { limits, ...rest } = over;
  const input: GraphRunInput = {
    db, repoPath: repo.dir, dataDir, taskTitle: 'Demo task', taskText: 'Build the demo.', masterVendor: 'claude',
    vendors: ['claude', 'codex'], models: {}, efforts: {}, catalog: FALLBACK, autonomy: 'edits', review: false, exec, startTools: host.start, human: ch,
    limits: { ...DEFAULT_LIMITS, gateFixMax: 0, checkTimeoutMs: 20_000, ...limits },
    turnTimeoutMs: 20_000, taskTimeoutMs: 60_000, signal: new AbortController().signal,
    onControl: (c) => { control = c; }, ...rest,
  };
  /** The task's id, once its first turn has started. */
  const taskId = async (): Promise<string> => {
    await until(() => exec.calls.length > 0);
    return exec.calls[0]!.node.taskId;
  };
  return {
    host, exec, input, taskId,
    control: (): GraphControl => control!,
    masterCalls: () => exec.calls.filter((c) => c.node.key === 'master'),
    childCalls: (key: string) => exec.calls.filter((c) => c.node.key === key),
  };
}

/** Master that submits `plan` when asked to plan and finishes with `outcome` when woken. */
const planThenFinish = (plan: PlanSpec, outcome: 'done' | 'failed' = 'done'): Script => async (i, tools) => {
  if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, plan);
  else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome, summary: `finished ${outcome}` });
  return {};
};

const children = (taskId: string) => listNodes(db, taskId).filter((n) => n.key !== 'master');
const childByKey = (taskId: string, key: string) => listNodes(db, taskId).filter((n) => n.key === key);
const statuses = (taskId: string): [string | null, string][] => listNodes(db, taskId).map((n) => [n.key, n.status]);
const planOf = (r: HumanRequestRecord): PlanSpec => (r.detail as { plan: PlanSpec }).plan;

/** The open request of `kind` (and matching `which`) in the task, once there is one. */
async function openRequest(taskId: string, kind: HumanRequestKind,
  which: (r: HumanRequestRecord) => boolean = () => true): Promise<HumanRequestRecord> {
  let found: HumanRequestRecord | undefined;
  await until(() => (found = listHumanRequests(db, taskId, 'open').find((r) => r.kind === kind && which(r))) !== undefined);
  if (!found) throw new Error(`no open ${kind} request`);
  return found;
}

/** Answers requests like a person at the web page, a moment after they appear; `decide` returns undefined to leave one. */
function webUser(decide: (r: HumanRequestRecord) => HumanResponse | undefined): void {
  let active = true;
  const off = onStoreChange((c) => {
    if (c.kind !== 'request') return;
    setTimeout(() => {
      if (!active) return;
      for (const r of listHumanRequests(db, c.taskId, 'open')) {
        const response = decide(r);
        if (response) ch.respond(r.id, response);
      }
    }, 5);
  });
  offs.push(() => { active = false; off(); });
}
const approveAll = (r: HumanRequestRecord): HumanResponse | undefined =>
  (r.kind === 'plan_review' ? { decision: 'approve', plan: planOf(r) } : r.kind === 'approval' ? { approved: true } : undefined);
const approveFinalMerge = (r: HumanRequestRecord): HumanResponse | undefined =>
  (r.approvalKind === 'final_merge' ? { approved: true } : undefined);

/** Each node's distinct statuses in order, as the store reported its changes. */
function statusTrail(): Map<string, string[]> {
  const trail = new Map<string, string[]>();
  offs.push(onStoreChange((c) => {
    if (c.kind !== 'node' || !c.nodeId) return;
    const s = getNode(db, c.nodeId)?.status;
    if (!s) return;
    const list = trail.get(c.nodeId) ?? [];
    if (list.at(-1) !== s) list.push(s);
    trail.set(c.nodeId, list);
  }));
  return trail;
}

test('plan review: edited plan is re-validated before nodes exist', async () => {
  const submitted: PlanSpec = { nodes: [spec('a'), spec('b', { dependsOn: ['a'], doneCommands: [exists('a.txt', 'b.txt')] })] };
  // The user drops b's dependency on a and its check on a.txt.
  const edited: PlanSpec = { nodes: [spec('a'), spec('b', { doneCommands: [exists('b.txt')] })] };
  let reply: ToolReply | undefined;
  const decisions: string[] = [];
  webUser(approveFinalMerge);
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) reply = await tools.planSubmit(i.node.id, submitted);
    else if (isPlanDecision(i.prompt)) decisions.push(i.prompt);
    else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile);

  const run = runGraphTask(h.input);
  const review = await openRequest(await h.taskId(), 'plan_review');
  const childrenAtReview = children(review.taskId).length;
  ch.respond(review.id, { decision: 'approve', plan: edited });
  const r = await run;

  expect(review).toMatchObject({ nodeId: r.masterNodeId, detail: { plan: submitted, estimateUsd: null } });
  expect(childrenAtReview).toBe(0);
  expect(reply).toEqual({ ok: true, text: SUBMITTED });
  expect(decisions).toHaveLength(1);
  expect(decisions[0]).toContain(tag('user', 'Approved.'));
  expect(decisions[0]).toContain('The user changed your plan before approving it');
  expect(decisions[0]).toContain('- b: Title b (writes code)');
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['a', 'done'], ['b', 'done']]);
  expect(childByKey(r.taskId, 'b')[0]!.doneCommands).toEqual([exists('b.txt')]);
  expect(listEdges(db, r.taskId).filter((e) => e.kind === 'depends_on')).toEqual([]);
  expect(JSON.parse(getTask(db, r.taskId)!.planJson!)).toEqual(edited);
  expect(listHumanRequests(db, r.taskId).map((x) => [x.kind, x.status])).toEqual([['plan_review', 'answered'], ['approval', 'answered']]);
  expect(countMetrics(db, r.taskId).auto_approval).toBe(0); // a person answered
}, T);

test('plan review: an invalid edited plan is refused and nothing is created', async () => {
  const submitted: PlanSpec = { nodes: [spec('a'), spec('b', { dependsOn: ['a'], doneCommands: [exists('a.txt', 'b.txt')] })] };
  const invalid: PlanSpec = { nodes: [spec('a', { doneCommands: [] }), spec('b', { dependsOn: ['ghost'] })] };
  const decisions: string[] = [];
  webUser(approveFinalMerge);
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, submitted);
    else if (isPlanDecision(i.prompt)) decisions.push(i.prompt);
    else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile);

  const run = runGraphTask(h.input);
  const taskId = await h.taskId();
  const first = await openRequest(taskId, 'plan_review');
  ch.respond(first.id, { decision: 'approve', plan: invalid });
  const second = await openRequest(taskId, 'plan_review', (x) => x.id !== first.id);
  await sleep(100);
  const afterInvalid = { children: children(taskId).length, first: getHumanRequest(db, first.id)?.status, masterTurns: h.masterCalls().length };
  ch.respond(second.id, { decision: 'approve', plan: submitted });
  const r = await run;

  expect(second).toMatchObject({ nodeId: r.masterNodeId, kind: 'plan_review', detail: { plan: invalid, estimateUsd: null } });
  expect((second.detail as { errors: string[] }).errors).toEqual([
    expect.stringContaining('Node "a" writes code, so it needs at least one command in doneCommands'),
    expect.stringContaining('Node "b" has unknown dependency "ghost"'),
  ]);
  expect(afterInvalid).toEqual({ children: 0, first: 'answered', masterTurns: 1 }); // no wake for the invalid edit
  expect(decisions).toHaveLength(1);
  expect(decisions[0]).not.toContain('changed');
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  const [a, b] = [childByKey(r.taskId, 'a')[0]!, childByKey(r.taskId, 'b')[0]!];
  expect(listEdges(db, r.taskId).filter((e) => e.kind === 'depends_on')).toEqual([{ from: b.id, to: a.id, kind: 'depends_on' }]);
}, T);

test('F9: an approved plan with a non-string optional field is a validation error (a new review), and the run goes on', async () => {
  const submitted: PlanSpec = { nodes: [spec('a')] };
  const bad = { nodes: [{ ...spec('a'), resources: 5 }] } as unknown as PlanSpec;
  webUser(approveFinalMerge);
  const h = harness(planThenFinish(submitted), writeOwnFile);

  const run = runGraphTask(h.input);
  const taskId = await h.taskId();
  const first = await openRequest(taskId, 'plan_review');
  ch.respond(first.id, { decision: 'approve', plan: bad });
  const second = await openRequest(taskId, 'plan_review', (x) => x.id !== first.id);
  const childrenAfterBad = children(taskId).length;
  ch.respond(second.id, { decision: 'approve', plan: submitted });
  const r = await run;

  expect((second.detail as { errors: string[] }).errors).toEqual([expect.stringMatching(/node "a": resources must be a text/i)]);
  expect(childrenAfterBad).toBe(0);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['a', 'done']]);
}, T);

test('F9: a reply that cannot be applied is reported to the user and to the node, and the run goes on', async () => {
  const submitted: PlanSpec = { nodes: [spec('a')] };
  // A plan JSON cannot store (a BigInt): applying the approval throws inside the loop.
  const unstorable = { nodes: [{ ...spec('a'), extra: 1n }] } as unknown as PlanSpec;
  let reviews = 0;
  const human = { ...ch, headless: false, reviewPlan: async (...args: Parameters<UiHumanChannel['reviewPlan']>) =>
    (reviews++ === 0 ? { decision: 'approve' as const, plan: unstorable } : ch.reviewPlan(...args)) };
  const notices: string[] = [];
  const prompts: string[] = [];
  webUser((x) => (x.kind === 'plan_review' ? { decision: 'approve', plan: planOf(x) } : approveFinalMerge(x)));
  const h = harness(async (i, tools) => {
    prompts.push(i.prompt);
    if (isPlanning(i.prompt) || i.prompt.includes('could not be processed')) await tools.planSubmit(i.node.id, submitted);
    else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile, { human, onNotice: (t) => notices.push(t) });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(notices).toEqual([expect.stringMatching(/could not apply the user's reply to a request of node master: .*BigInt/)]);
  expect(prompts.filter((p) => p.includes('could not be processed'))).toHaveLength(1);
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['a', 'done']]);
}, T);

test('plan review: revise wakes the master with the feedback tagged as user', async () => {
  const replies: ToolReply[] = [];
  const revisions: string[] = [];
  let childrenAfterRevise = -1;
  let reviewed = 0;
  webUser((x) => (x.kind === 'plan_review'
    ? (reviewed++ === 0 ? { decision: 'revise', feedback: 'Split it into a and b.' } : { decision: 'approve', plan: planOf(x) })
    : approveFinalMerge(x)));
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) replies.push(await tools.planSubmit(i.node.id, { nodes: [spec('ab')] }));
    else if (isPlanDecision(i.prompt) && i.prompt.includes('revise')) {
      revisions.push(i.prompt);
      childrenAfterRevise = children(i.node.taskId).length;
      replies.push(await tools.planSubmit(i.node.id, { nodes: [spec('a'), spec('b')] }));
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile);

  const r = await runGraphTask(h.input);

  expect(replies).toEqual([{ ok: true, text: SUBMITTED }, { ok: true, text: SUBMITTED }]);
  expect(revisions).toHaveLength(1);
  expect(revisions[0]).toContain('[from: user]\nSplit it into a and b.');
  expect(childrenAfterRevise).toBe(0);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['a', 'done'], ['b', 'done']]);
  const reviews = listHumanRequests(db, r.taskId).filter((x) => x.kind === 'plan_review');
  expect(reviews.map((x) => [x.status, x.response])).toEqual([
    ['answered', { decision: 'revise', feedback: 'Split it into a and b.' }],
    ['answered', { decision: 'approve', plan: { nodes: [spec('a'), spec('b')] } }],
  ]);
}, T);

test('R9: plan_submit replies at once; the review outlives the master turn; the approval starts the plan and wakes the master once', async () => {
  let reply: ToolReply | undefined;
  const decisions: string[] = [];
  const kinds: string[] = [];
  webUser(approveFinalMerge);
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      kinds.push('plan');
      reply = await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    } else if (isPlanDecision(i.prompt)) {
      kinds.push('decision');
      decisions.push(i.prompt);
    } else if (isWake(i.prompt)) {
      kinds.push('wake');
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    } else kinds.push('other');
    return {}; // every turn ends at once
  }, writeOwnFile);

  const run = runGraphTask(h.input);
  const taskId = await h.taskId();
  const review = await openRequest(taskId, 'plan_review');
  await sleep(300); // the master's turn is long over: the user takes their time
  const meanwhile = {
    review: getHumanRequest(db, review.id)!.status, children: children(taskId).length, masterTurns: h.masterCalls().length,
    nudges: countMetrics(db, taskId).kernel_nudge,
  };
  ch.respond(review.id, { decision: 'approve', plan: planOf(review) });
  const r = await run;

  expect(reply).toEqual({ ok: true, text: SUBMITTED });
  expect(meanwhile).toEqual({ review: 'open', children: 0, masterTurns: 1, nudges: 0 });
  expect(kinds).toEqual(['plan', 'decision', 'wake']);
  expect(decisions[0]).toBe(tag('kernel', [
    'The user reviewed your plan:', tag('user', 'Approved.'), '',
    'Plan accepted with 1 node(s): alpha. The nodes start now. End your turn; you will be woken when they have results.',
  ].join('\n')));
  expect(h.masterCalls()[1]!.resume).toBe(true);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['alpha', 'done']]);
  expect(countMetrics(db, r.taskId)).toMatchObject({ kernel_nudge: 0, auto_approval: 0 });
}, T);

test.each([
  ['refused before', false, 'Not approved.', 'Continue with the nodes you have, or revise the addition.'],
  ['approved after', true, 'Approved.', 'You had already called task_finish, so the nodes were not added. Call node_add again if you still need them.'],
] as const)('R11: a decision on the master\'s request %s its task_finish call is delivered before the task finishes', async (_when, approve, word, after) => {
  const finishes: ToolReply[] = [];
  const mail: string[] = [];
  let wakes = 0;
  webUser((x) => (x.approvalKind === 'node_add' ? { approved: approve } : approveAll(x)));
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt) && wakes++ === 0) {
      await tools.nodeAdd(i.node.id, { nodes: [spec('beta')] });
      const request = await openRequest(i.node.taskId, 'approval', (x) => x.approvalKind === 'node_add');
      if (!approve) await until(() => getHumanRequest(db, request.id)!.status === 'answered');
      finishes.push(await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'alpha is enough' }));
      if (approve) await until(() => getHumanRequest(db, request.id)!.status === 'answered');
      await sleep(100); // the loop has handled the decision: it waits in the master's inbox
    } else if (i.prompt.startsWith(tag('kernel', 'You called task_finish'))) {
      mail.push(i.prompt);
      finishes.push(await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'alpha is enough, really' }));
    }
    return {};
  }, writeOwnFile, { limits: { autoMaxFanout: 1 } });

  const r = await runGraphTask(h.input);

  expect(finishes.map((f) => f.ok)).toEqual([true, true]);
  expect(mail).toEqual([[
    tag('kernel', 'You called task_finish, but the user sent the message below before you finished. Read it, act on it, and call task_finish again if it still applies.'),
    tag('kernel', ['The user decided on the nodes you asked to add:', tag('user', word), '', after].join('\n')),
  ].join('\n\n')]);
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['alpha', 'done']]); // beta was never added
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true, summary: 'alpha is enough, really' });
}, T);

test('R10f: turns that carry the user\'s decisions do not count against maxMasterRounds', async () => {
  webUser(approveAll);
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), writeOwnFile, { limits: { maxMasterRounds: 2 } });

  const r = await runGraphTask(h.input);

  expect(h.masterCalls().map((c) => (isPlanning(c.prompt) ? 'plan' : isPlanDecision(c.prompt) ? 'decision' : isWake(c.prompt) ? 'wake' : 'other')))
    .toEqual(['plan', 'decision', 'wake']);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('R9: ask_human does not block; the child waits without its gate and resumes with the answer', async () => {
  const trail = statusTrail();
  let reply: ToolReply | undefined;
  let wake = '';
  webUser(approveAll);
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt)) {
      wake = i.prompt;
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, async (i, tools) => {
    if (isUser(i.prompt)) return writeOwnFile(i);
    reply = await tools.askHuman(i.node.id, { question: 'Which colour?' });
    return { finalText: 'asked about the colour' }; // the turn ends; the gate would fail now
  });

  const run = runGraphTask(h.input);
  const taskId = await h.taskId();
  const question = await openRequest(taskId, 'question');
  await until(() => getNode(db, question.nodeId!)!.status === 'waiting_input');
  await sleep(200);
  const before = [...(trail.get(question.nodeId!) ?? [])];
  ch.respond(question.id, { answer: 'Blue.' });
  const r = await run;

  expect(reply).toEqual({ ok: true, text: QUESTION_SENT });
  expect(before).toEqual(['queued', 'running', 'waiting_input']); // no gate ran
  const calls = h.childCalls('alpha');
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ resume: true, prompt: tag('user', 'Blue.') });
  expect(calls[1]!.node).toMatchObject({ id: calls[0]!.node.id, cwd: calls[0]!.node.cwd, sessionId: 's-alpha' });
  expect(trail.get(question.nodeId!)).toEqual(['queued', 'running', 'waiting_input', 'running', 'verifying', 'done']);
  expect(getHumanRequest(db, question.id)).toMatchObject({ status: 'answered', response: { answer: 'Blue.' } });
  expect(wake).toContain('alpha asked the user:\n[from: node alpha]\nWhich colour?\nThe user answered:\n[from: user]\nBlue.');
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(countMetrics(db, r.taskId).ask_human).toBe(0); // a person was asked
}, T);

test('R9: a message to a child waiting for an answer answers its question', async () => {
  let reply: { ok: boolean; text: string } | undefined;
  webUser(approveAll);
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i, tools) => {
    if (isUser(i.prompt)) return writeOwnFile(i);
    await tools.askHuman(i.node.id, { question: 'Which colour?' });
    return {};
  });

  const run = runGraphTask(h.input);
  const question = await openRequest(await h.taskId(), 'question');
  await until(() => getNode(db, question.nodeId!)!.status === 'waiting_input');
  reply = await h.control().message(question.nodeId!, 'Green.');
  const r = await run;

  expect(reply).toEqual({ ok: true, text: 'Node alpha continues with your message.' });
  expect(getHumanRequest(db, question.id)).toMatchObject({ status: 'answered', response: { answer: 'Green.' } });
  expect(h.childCalls('alpha').map((c) => c.prompt)).toEqual([expect.stringMatching(/^\[from: parent\]/), tag('user', 'Green.')]);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(countMetrics(db, r.taskId).user_intervention).toBe(1);
}, T);

test('R9: a turn that fails with a question open fails the node and expires the question', async () => {
  const trail = statusTrail();
  let reply: ToolReply | undefined;
  let wake = '';
  webUser(approveAll);
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt)) {
      wake = i.prompt;
      await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'alpha timed out' });
    }
    return {};
  }, async (i, tools) => {
    reply = await tools.askHuman(i.node.id, { question: 'Which colour?' });
    return { ok: false, timedOut: true, error: 'turn timed out', exitCode: null };
  });

  const r = await runGraphTask(h.input);

  expect(reply).toEqual({ ok: true, text: QUESTION_SENT });
  const alpha = childByKey(r.taskId, 'alpha')[0]!;
  expect(listHumanRequests(db, r.taskId).find((x) => x.kind === 'question')).toMatchObject({ nodeId: alpha.id, status: 'expired' });
  expect(alpha).toMatchObject({ status: 'failed', error: 'turn timed out' });
  expect(trail.get(alpha.id)).toEqual(['queued', 'running', 'failed']);
  expect(wake).toContain('Error: turn timed out');
  expect(r).toMatchObject({ status: 'failed', error: 'master reported failure' });
  expect(listHumanRequests(db, r.taskId, 'open')).toEqual([]);
}, T);

test('R9: canceling the run while a question is open expires it and cancels the task cleanly', async () => {
  const ac = new AbortController();
  webUser(approveAll);
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i, tools) => {
    await tools.askHuman(i.node.id, { question: 'Which colour?' });
    return { writes: { 'alpha.txt': 'half\n' } };
  }, { signal: ac.signal });

  const run = runGraphTask(h.input);
  const question = await openRequest(await h.taskId(), 'question');
  await until(() => getNode(db, question.nodeId!)!.status === 'waiting_input');
  ac.abort();
  const r = await run;

  expect(r).toMatchObject({ status: 'canceled', mergedToTarget: false });
  expect(getHumanRequest(db, question.id)!.status).toBe('expired');
  expect(listHumanRequests(db, r.taskId, 'open')).toEqual([]);
  expect(statuses(r.taskId)).toEqual([['master', 'canceled'], ['alpha', 'canceled']]);
  expect(h.childCalls('alpha')).toHaveLength(1);
  expect(fs.existsSync(path.join(repo.dir, 'alpha.txt'))).toBe(false);
}, T);

test('R9: a master waiting for the decision on its own request is neither nudged nor stall-counted', async () => {
  let rerunReply: ToolReply | undefined;
  const decisions: string[] = [];
  let wakes = 0;
  webUser((x) => (x.approvalKind === 'rerun' ? undefined : approveAll(x)));
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha', { doneCommands: [exists('ok.txt')] })] });
    else if (isWake(i.prompt) && wakes++ === 0) {
      rerunReply = await tools.nodeRerun(i.node.id, { key: 'alpha', doneCommands: [exists('alpha.txt')] });
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    else if (!isPlanDecision(i.prompt)) decisions.push(i.prompt);
    return {};
  }, writeOwnFile, { limits: { stallThreshold: 1 } });

  const run = runGraphTask(h.input);
  const taskId = await h.taskId();
  const approval = await openRequest(taskId, 'approval', (x) => x.approvalKind === 'rerun');
  await sleep(300); // the master's wake-up turn is over; without R9 it would be nudged and counted as stalled
  const meanwhile = {
    metrics: countMetrics(db, taskId), master: getNode(db, approval.nodeId!)!.status,
    otherRequests: listHumanRequests(db, taskId, 'open').filter((x) => x.id !== approval.id).length,
    kernelLedger: listLedger(db, taskId, approval.nodeId!).filter((e) => e.source === 'kernel').length,
  };
  ch.respond(approval.id, { approved: true });
  const r = await run;

  expect(rerunReply).toEqual({ ok: true, text: APPROVAL_NEEDED });
  expect(meanwhile).toMatchObject({ master: 'running', otherRequests: 0, kernelLedger: 0 });
  expect(meanwhile.metrics).toMatchObject({ kernel_nudge: 0, stall: 0 });
  expect(decisions).toHaveLength(1);
  expect(decisions[0]).toContain(tag('user', 'Approved.'));
  expect(decisions[0]).toContain('Node alpha runs again as version 2');
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(childByKey(r.taskId, 'alpha').map((n) => [n.version, n.status])).toEqual([[1, 'failed'], [2, 'done']]);
  expect(countMetrics(db, r.taskId)).toMatchObject({ kernel_nudge: 0, stall: 0, rerun: 1 });
}, T);

test('R9: node_add beyond the auto limits waits for the user; a refusal reaches the master as their decision', async () => {
  let addReply: ToolReply | undefined;
  const decisions: string[] = [];
  let wakes = 0;
  webUser((x) => (x.approvalKind === 'node_add' ? { approved: false } : approveAll(x)));
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt) && wakes++ === 0) addReply = await tools.nodeAdd(i.node.id, { nodes: [spec('beta')] });
    else if (isWake(i.prompt)) decisions.push('unexpected wake');
    else if (!isPlanDecision(i.prompt)) {
      decisions.push(i.prompt);
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'alpha is enough' });
    }
    return {};
  }, writeOwnFile, { limits: { autoMaxFanout: 1 } });

  const r = await runGraphTask(h.input);

  expect(addReply).toEqual({ ok: true, text: APPROVAL_NEEDED });
  expect(decisions).toEqual([tag('kernel', [
    'The user decided on the nodes you asked to add:', tag('user', 'Not approved.'), '',
    'Continue with the nodes you have, or revise the addition.',
  ].join('\n'))]);
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['alpha', 'done']]);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('canceling the run while the final merge waits for approval expires it and leaves the target alone', async () => {
  const ac = new AbortController();
  webUser((r) => {
    if (r.approvalKind === 'final_merge') ac.abort();
    return r.kind === 'plan_review' ? approveAll(r) : undefined;
  });
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), writeOwnFile, { signal: ac.signal });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'canceled', mergedToTarget: false });
  expect(listHumanRequests(db, r.taskId).find((x) => x.approvalKind === 'final_merge')).toMatchObject({ nodeId: null, status: 'expired' });
  expect(listHumanRequests(db, r.taskId, 'open')).toEqual([]);
  expect(git(repo.dir, 'rev-parse', 'main')).toBe(repo.head);
  expect(fs.existsSync(path.join(repo.dir, 'alpha.txt'))).toBe(false);
}, T);

/** Ways the user's checkout can stop the final merge while the task runs. */
const spoilers: Record<string, () => void> = {
  moved: () => {
    fs.writeFileSync(path.join(repo.dir, 'user.txt'), 'mine\n');
    git(repo.dir, 'add', 'user.txt');
    git(repo.dir, 'commit', '-q', '-m', 'user work');
  },
  dirty: () => fs.writeFileSync(path.join(repo.dir, 'README.md'), '# edited, not committed\n'),
  'unfinished merge': () => {
    git(repo.dir, 'checkout', '-q', '-b', 'side');
    fs.writeFileSync(path.join(repo.dir, 'side.txt'), 'side\n');
    git(repo.dir, 'add', 'side.txt');
    git(repo.dir, 'commit', '-q', '-m', 'side');
    git(repo.dir, 'checkout', '-q', 'main');
    git(repo.dir, 'merge', '--no-commit', '--no-ff', 'side');
  },
};

test.each([
  ['moved', 'main has new commits since the task started'],
  ['dirty', 'working tree has uncommitted changes to tracked files'],
  ['unfinished merge', 'your repository has an unfinished merge'],
])('the final merge is not offered for approval when the target cannot take it (%s)', async (kind, why) => {
  const notices: string[] = [];
  webUser(approveAll);
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt)) {
      spoilers[kind]!();
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, writeOwnFile, { onNotice: (t) => notices.push(t) });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: false, keptWorktrees: true });
  expect(listHumanRequests(db, r.taskId).filter((x) => x.kind === 'approval')).toEqual([]);
  const branch = getNode(db, r.masterNodeId)!.branch!;
  expect(notices.some((n) => n.includes(why) && n.includes(`git merge ${branch}`))).toBe(true);
  expect(fs.existsSync(path.join(repo.dir, 'alpha.txt'))).toBe(false);
}, T);

// ---- F1: persistent sessions and the node's kernel MCP endpoint ----

test('F1: a child answered after waiting continues on a session opened with its new endpoint; the waiting session was released', async () => {
  webUser(approveAll);
  const host = memoryToolHost({ mint: true });
  /** Each session the executor opened: its node, endpoint and resume id, its prompts, and the node's status at close. */
  interface Opened { nodeId: string; url: string; resume: string | undefined; prompts: string[]; closedAt?: string }
  const opened: Opened[] = [];
  const openSession = async (_v: Vendor, o: SessionOpen): Promise<AgentSession> => {
    const url = o.req.mcp!.url;
    const nodeId = /^memory:\/\/([^/]+)\/\d+$/.exec(url)![1]!;
    const rec: Opened = { nodeId, url, resume: o.req.resumeSessionId, prompts: [] };
    opened.push(rec);
    const sessionId = `s-${nodeId}`;
    let alive = true;
    return {
      get sessionId() { return sessionId; },
      get alive() { return alive; },
      async turn(prompt) {
        rec.prompts.push(prompt);
        o.onEvent({ kind: 'session_started', sessionId });
        const node = getNode(db, nodeId)!;
        const tools = host.handlers();
        if (isPlanning(prompt)) await tools.planSubmit(nodeId, { nodes: [spec('alpha')] });
        else if (isWake(prompt)) await tools.taskFinish(nodeId, { outcome: 'done', summary: 'ok' });
        else if (node.key === 'alpha' && isUser(prompt)) fs.writeFileSync(path.join(o.cwd, 'alpha.txt'), 'alpha\n');
        else if (node.key === 'alpha') await tools.askHuman(nodeId, { question: 'Which colour?' });
        return { ok: true, exitCode: 0, timedOut: false, canceled: false, finalText: 'did it', sessionId };
      },
      interject: () => 'no_turn',
      async close() {
        if (alive) rec.closedAt = getNode(db, nodeId)!.status;
        alive = false;
      },
    };
  };
  const input: GraphRunInput = {
    db, repoPath: repo.dir, dataDir, taskTitle: 'Demo task', taskText: 'Build the demo.', masterVendor: 'claude',
    vendors: ['claude', 'codex'], models: {}, efforts: {}, catalog: FALLBACK, autonomy: 'edits', review: false, exec: createSessionExecutor({ db, openSession }),
    startTools: host.start, human: ch, limits: { ...DEFAULT_LIMITS, gateFixMax: 0, checkTimeoutMs: 20_000 },
    turnTimeoutMs: 20_000, taskTimeoutMs: 60_000, signal: new AbortController().signal,
  };

  const run = runGraphTask(input);
  await until(() => opened.length > 0);
  const question = await openRequest(getNode(db, opened[0]!.nodeId)!.taskId, 'question');
  await until(() => getNode(db, question.nodeId!)!.status === 'waiting_input');
  ch.respond(question.id, { answer: 'Blue.' });
  const r = await run;

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(opened.filter((s) => s.nodeId === r.masterNodeId)).toHaveLength(1); // the master's endpoint never changes
  const alpha = opened.filter((s) => s.nodeId === question.nodeId);
  expect(alpha).toHaveLength(2);
  expect(alpha[0]).toMatchObject({ resume: undefined, prompts: [expect.stringMatching(/^\[from: parent\]/)], closedAt: 'waiting_input' });
  expect(alpha[1]).toMatchObject({ resume: `s-${question.nodeId}`, prompts: [tag('user', 'Blue.')] });
  expect(alpha[1]!.url).not.toBe(alpha[0]!.url);
}, T);

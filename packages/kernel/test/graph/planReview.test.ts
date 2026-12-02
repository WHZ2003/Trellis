import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { TurnInput } from '../../src/graph/nodeRunner.js';
import { runGraphTask, type GraphRunInput } from '../../src/graph/orchestrator.js';
import type { PlanNodeSpec, PlanSpec } from '../../src/graph/plan.js';
import { DEFAULT_LIMITS, type GraphLimits } from '../../src/graph/scheduler.js';
import { createUiHumanChannel, type HumanResponse, type UiHumanChannel } from '../../src/human/uiChannel.js';
import type { ToolHandlers, ToolReply } from '../../src/mcp/toolServer.js';
import { onStoreChange } from '../../src/store/changes.js';
import { openDb, type Db } from '../../src/store/db.js';
import {
  countMetrics, getHumanRequest, getNode, getTask, listEdges, listHumanRequests, listNodes,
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
const isPlanNudge = (p: string): boolean => p.startsWith('[from: kernel]\nYou ended your turn without submitting a plan');
const isWake = (p: string): boolean => p.startsWith('[from: kernel]\nChild nodes have finished');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await sleep(10);
};
const writeOwnFile = async (i: TurnInput): Promise<ScriptResult> =>
  ({ writes: { [`${i.node.key}.txt`]: `${i.node.key}\n` }, finalText: `wrote ${i.node.key}.txt` });

type Script = (i: TurnInput, tools: ToolHandlers) => Promise<ScriptResult>;

/** A graph run whose human channel is the web-backed one (`ch`); every node gets the tool handlers. */
function harness(master: Script, child: Script,
  over: Partial<Omit<GraphRunInput, 'limits'>> & { limits?: Partial<GraphLimits> } = {}) {
  const host = memoryToolHost();
  const exec = scriptedExecutor((i) => (i.node.key === 'master' ? master : child)(i, host.handlers()));
  const { limits, ...rest } = over;
  const input: GraphRunInput = {
    db, repoPath: repo.dir, dataDir, taskTitle: 'Demo task', taskText: 'Build the demo.', masterVendor: 'claude',
    vendors: ['claude', 'codex'], models: {}, autonomy: 'edits', exec, startTools: host.start, human: ch,
    limits: { ...DEFAULT_LIMITS, gateFixMax: 0, checkTimeoutMs: 20_000, ...limits },
    turnTimeoutMs: 20_000, taskTimeoutMs: 60_000, signal: new AbortController().signal, ...rest,
  };
  return { host, exec, input };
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

/** The open request of `kind` in the task, once there is one. */
async function openRequest(taskId: string, kind: HumanRequestKind): Promise<HumanRequestRecord> {
  let found: HumanRequestRecord | undefined;
  await until(() => (found = listHumanRequests(db, taskId, 'open').find((r) => r.kind === kind)) !== undefined);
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
  let review: HumanRequestRecord | undefined;
  let childrenAtReview = -1;
  let reply: ToolReply | undefined;
  webUser(approveFinalMerge);
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      const pending = tools.planSubmit(i.node.id, submitted);
      review = await openRequest(i.node.taskId, 'plan_review');
      childrenAtReview = children(i.node.taskId).length;
      ch.respond(review.id, { decision: 'approve', plan: edited });
      reply = await pending;
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile);

  const r = await runGraphTask(h.input);

  expect(review).toMatchObject({ nodeId: r.masterNodeId, detail: { plan: submitted, estimateUsd: null } });
  expect(childrenAtReview).toBe(0);
  expect(reply!.ok).toBe(true);
  expect(reply!.text).toContain('The user changed your plan before approving it');
  expect(reply!.text).toContain('- b: Title b (writes code)');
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
  let first: HumanRequestRecord | undefined;
  let second: HumanRequestRecord | undefined;
  let afterInvalid: { children: number; first: string | undefined; settled: boolean } | undefined;
  let reply: ToolReply | undefined;
  webUser(approveFinalMerge);
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      let settled = false;
      const pending = tools.planSubmit(i.node.id, submitted).finally(() => { settled = true; });
      first = await openRequest(i.node.taskId, 'plan_review');
      ch.respond(first.id, { decision: 'approve', plan: invalid });
      second = await openRequest(i.node.taskId, 'plan_review');
      afterInvalid = { children: children(i.node.taskId).length, first: getHumanRequest(db, first.id)?.status, settled };
      ch.respond(second.id, { decision: 'approve', plan: submitted });
      reply = await pending;
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile);

  const r = await runGraphTask(h.input);

  expect(second!.id).not.toBe(first!.id);
  expect(second).toMatchObject({ nodeId: r.masterNodeId, kind: 'plan_review', detail: { plan: invalid, estimateUsd: null } });
  expect((second!.detail as { errors: string[] }).errors).toEqual([
    expect.stringContaining('Node "a" writes code, so it needs at least one command in doneCommands'),
    expect.stringContaining('Node "b" has unknown dependency "ghost"'),
  ]);
  expect(afterInvalid).toEqual({ children: 0, first: 'answered', settled: false });
  expect(reply!.ok).toBe(true);
  expect(reply!.text).not.toContain('changed');
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  const [a, b] = [childByKey(r.taskId, 'a')[0]!, childByKey(r.taskId, 'b')[0]!];
  expect(listEdges(db, r.taskId).filter((e) => e.kind === 'depends_on')).toEqual([{ from: b.id, to: a.id, kind: 'depends_on' }]);
}, T);

test('plan review: revise returns the feedback to the master tagged as user', async () => {
  const replies: ToolReply[] = [];
  let childrenAfterRevise = -1;
  webUser(approveFinalMerge);
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      const first = tools.planSubmit(i.node.id, { nodes: [spec('ab')] });
      ch.respond((await openRequest(i.node.taskId, 'plan_review')).id, { decision: 'revise', feedback: 'Split it into a and b.' });
      replies.push(await first);
      childrenAfterRevise = children(i.node.taskId).length;
      const second = tools.planSubmit(i.node.id, { nodes: [spec('a'), spec('b')] });
      const review = await openRequest(i.node.taskId, 'plan_review');
      ch.respond(review.id, { decision: 'approve', plan: planOf(review) });
      replies.push(await second);
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile);

  const r = await runGraphTask(h.input);

  expect(replies[0]).toEqual({ ok: false, text: '[from: user]\nSplit it into a and b.' });
  expect(childrenAfterRevise).toBe(0);
  expect(replies[1]!.ok).toBe(true);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['a', 'done'], ['b', 'done']]);
  const reviews = listHumanRequests(db, r.taskId).filter((x) => x.kind === 'plan_review');
  expect(reviews.map((x) => [x.status, x.response])).toEqual([
    ['answered', { decision: 'revise', feedback: 'Split it into a and b.' }],
    ['answered', { decision: 'approve', plan: { nodes: [spec('a'), spec('b')] } }],
  ]);
}, T);

test('ask_human expiring at turn end leaves the node running, not waiting_input', async () => {
  const trail = statusTrail();
  let reply: Promise<ToolReply> | undefined;
  webUser(approveAll);
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i, tools) => {
    reply = tools.askHuman(i.node.id, { question: 'Which colour?' });
    await openRequest(i.node.taskId, 'question');
    return writeOwnFile(i); // the turn ends with the question unanswered
  });

  const r = await runGraphTask(h.input);

  expect(await reply!).toEqual({ ok: false, text: 'the question expired because your turn ended' });
  const alpha = childByKey(r.taskId, 'alpha')[0]!;
  expect(listHumanRequests(db, r.taskId).find((x) => x.kind === 'question'))
    .toMatchObject({ nodeId: alpha.id, status: 'expired', detail: { question: 'Which colour?' } });
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(trail.get(alpha.id)).toEqual(['queued', 'running', 'waiting_input', 'running', 'verifying', 'done']);
  expect(countMetrics(db, r.taskId).ask_human).toBe(0); // a person was asked
}, T);

test('a question pending when the turn times out expires; the node runs again before the runner fails it', async () => {
  const trail = statusTrail();
  let reply: Promise<ToolReply> | undefined;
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
    reply = tools.askHuman(i.node.id, { question: 'Which colour?' });
    await openRequest(i.node.taskId, 'question');
    return { ok: false, timedOut: true, error: 'turn timed out', exitCode: null };
  });

  const r = await runGraphTask(h.input);

  expect(await reply!).toEqual({ ok: false, text: 'the question expired because your turn ended' });
  const alpha = childByKey(r.taskId, 'alpha')[0]!;
  expect(listHumanRequests(db, r.taskId).find((x) => x.kind === 'question')!.status).toBe('expired');
  expect(alpha).toMatchObject({ status: 'failed', error: 'turn timed out' }); // no illegal waiting_input -> failed
  expect(trail.get(alpha.id)).toEqual(['queued', 'running', 'waiting_input', 'running', 'failed']);
  expect(wake).toContain('Error: turn timed out');
  expect(r).toMatchObject({ status: 'failed', error: 'master reported failure' });
  expect(listHumanRequests(db, r.taskId, 'open')).toEqual([]);
}, T);

test('a plan review still open when the master turn ends expires; the plan can be submitted again', async () => {
  let first: Promise<ToolReply> | undefined;
  let firstReply: ToolReply | undefined;
  webUser(approveFinalMerge);
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      first = tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
      await openRequest(i.node.taskId, 'plan_review');
      return {}; // the turn ends while the user is still looking at the plan
    }
    if (isPlanNudge(i.prompt)) {
      firstReply = await first;
      const second = tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
      const review = await openRequest(i.node.taskId, 'plan_review');
      ch.respond(review.id, { decision: 'approve', plan: planOf(review) });
      await second;
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile);

  const r = await runGraphTask(h.input);

  expect(firstReply).toEqual({ ok: false, text: 'the plan review expired because your turn ended' });
  expect(listHumanRequests(db, r.taskId).filter((x) => x.kind === 'plan_review').map((x) => x.status)).toEqual(['expired', 'answered']);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['alpha', 'done']]);
  expect(countMetrics(db, r.taskId).kernel_nudge).toBe(1);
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

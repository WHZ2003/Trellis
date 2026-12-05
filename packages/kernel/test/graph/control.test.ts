import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { FALLBACK } from '../helpers/catalog.js';
import type { NodeRecord } from '../../src/core/types.js';
import { createGraphControl, type ControlAction, type ControlReply, type GraphControl } from '../../src/graph/control.js';
import { headlessHuman, type ApprovalKind, type HumanChannel } from '../../src/graph/human.js';
import type { TurnInput } from '../../src/graph/nodeRunner.js';
import { runGraphTask, type GraphRunInput } from '../../src/graph/orchestrator.js';
import type { PlanNodeSpec, PlanSpec } from '../../src/graph/plan.js';
import { tag } from '../../src/graph/prompts.js';
import { DEFAULT_LIMITS, type GraphLimits } from '../../src/graph/scheduler.js';
import type { ToolHandlers, ToolReply } from '../../src/mcp/toolServer.js';
import { saveRole } from '../../src/roles/store.js';
import { BUILTIN_ROLES } from '../../src/roles/types.js';
import { onStoreChange } from '../../src/store/changes.js';
import { openDb, type Db } from '../../src/store/db.js';
import { countMetrics, getNode, getTask, listEvents, listNodes, setNodeSession, updateNode } from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo } from '../helpers/gitRepo.js';
import { memoryToolHost, scriptedExecutor, type ScriptResult } from '../helpers/graphHarness.js';

const T = 30_000;
let db: Db;
let repo: { dir: string; head: string };
let dataDir: string;
const offs: (() => void)[] = [];

beforeEach(async () => {
  const r = await makeTempRepo();
  repo = { dir: r.dir, head: r.head! };
  dataDir = path.join(path.dirname(r.dir), 'data 数据');
  db = openDb(path.join(dataDir, 'trellis.db'));
});
afterEach(() => {
  for (const off of offs.splice(0)) off();
  db.close();
  cleanupTempRepos();
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const gitBranches = (dir: string, pattern: string): string[] =>
  git(dir, 'branch', '--list', pattern, '--format=%(refname:short)').split('\n').filter((b) => b !== '');
/** Gate command: exits 0 when every file exists in the node's worktree. */
const exists = (...files: string[]): string =>
  `node -e "process.exit(${files.map((f) => `require('fs').existsSync('${f}')`).join('&&')}?0:1)"`;
/** Gate command: passes at once when `file` exists, otherwise hangs (until it is killed). */
const hangsWithout = (file: string): string =>
  `node -e "if(require('fs').existsSync('${file}'))process.exit(0);setTimeout(()=>process.exit(1),30000)"`;
const spec = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec => ({
  key, title: `Title ${key}`, goal: `Goal of ${key}`, deliverables: `${key}.txt`, doneCommands: [exists(`${key}.txt`)], ...over,
});
// R1: the master is scripted by prompt content, never by call index.
const isPlanning = (p: string): boolean => p.startsWith('[from: kernel]\nYou are the master agent');
const isWake = (p: string): boolean => p.startsWith('[from: kernel]\nChild nodes have finished');
const isUser = (p: string): boolean => p.startsWith('[from: user]\n');
const isConflict = (p: string): boolean => p.startsWith('[from: kernel]\nMerging the work of node');
const turnKind = (p: string): string =>
  (isPlanning(p) ? 'plan' : isWake(p) ? 'wake' : isUser(p) ? 'user' : isConflict(p) ? 'conflict' : 'other');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await sleep(10);
  if (!cond()) throw new Error('condition not reached');
};
const writeOwnFile = async (i: TurnInput): Promise<ScriptResult> =>
  ({ writes: { [`${i.node.key}.txt`]: `${i.node.key}\n` }, finalText: `wrote ${i.node.key}.txt` });
const untilAborted = (s: AbortSignal): Promise<ScriptResult> => new Promise((resolve) => {
  const done = (): void => resolve({ ok: false, canceled: true, exitCode: null });
  if (s.aborted) done(); else s.addEventListener('abort', done, { once: true });
});

type Script = (i: TurnInput, tools: ToolHandlers, control: GraphControl) => Promise<ScriptResult>;

/** A graph run whose GraphControl the scripts and the test get; nodes store their session id as their turn starts. */
function harness(master: Script, child: Script,
  over: Partial<Omit<GraphRunInput, 'limits'>> & { limits?: Partial<GraphLimits> } = {}) {
  const host = memoryToolHost();
  let control: GraphControl | undefined;
  const exec = scriptedExecutor((i) => {
    // Like the CLI executor, which stores the session id when the session starts, long before the turn ends.
    setNodeSession(db, i.node.id, `s-${i.node.key}`);
    return (i.node.key === 'master' ? master : child)(i, host.handlers(), control!);
  });
  const { limits, ...rest } = over;
  const input: GraphRunInput = {
    db, repoPath: repo.dir, dataDir, taskTitle: 'Demo task', taskText: 'Build the demo.', masterVendor: 'claude',
    vendors: ['claude', 'codex'], models: {}, efforts: {}, catalog: FALLBACK, autonomy: 'edits', review: false, exec, startTools: host.start, human: headlessHuman(),
    limits: { ...DEFAULT_LIMITS, gateFixMax: 0, checkTimeoutMs: 20_000, ...limits },
    turnTimeoutMs: 20_000, taskTimeoutMs: 60_000, signal: new AbortController().signal,
    onControl: (c) => { control = c; }, ...rest,
  };
  /** The node with `key` as of its latest turn (it must have had one). */
  const node = (key: string): NodeRecord => {
    const call = [...exec.calls].reverse().find((c) => c.node.key === key);
    if (!call) throw new Error(`node ${key} never ran`);
    return getNode(db, call.node.id)!;
  };
  return {
    host, exec, input, node,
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

/** Each node's distinct statuses in order, by key, as the store reported its changes. */
function statusTrail(): Map<string, string[]> {
  const trail = new Map<string, string[]>();
  offs.push(onStoreChange((c) => {
    if (c.kind !== 'node' || !c.nodeId) return;
    const n = getNode(db, c.nodeId);
    if (!n?.key) return;
    const list = trail.get(n.key) ?? [];
    if (list.at(-1) !== n.status) list.push(n.status);
    trail.set(n.key, list);
  }));
  return trail;
}

test('pause during the gate leaves the node paused without a gate failure', async () => {
  const trail = statusTrail();
  const replies: ControlReply[] = [];
  let pausedStatus: string | undefined;
  const h = harness(planThenFinish({ nodes: [spec('alpha', { doneCommands: [hangsWithout('alpha.txt')] })] }),
    async (i) => (i.prompt === tag('user', 'Continue.') ? writeOwnFile(i) : { finalText: 'not yet' }));

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1 && h.node('alpha').status === 'verifying');
  await sleep(100); // the check is running
  const alpha = h.node('alpha');
  replies.push(...await Promise.all([h.control().pause(alpha.id), h.control().pause(alpha.id)])); // a double click
  pausedStatus = getNode(db, alpha.id)!.status;
  replies.push(await h.control().pause(alpha.id));
  replies.push(await h.control().resume(alpha.id));
  const r = await run;

  expect(replies).toEqual([
    { ok: true, text: 'Node alpha is paused.' },
    { ok: false, text: 'node alpha is being paused already' },
    { ok: false, text: 'node alpha is already paused' },
    { ok: true, text: 'Node alpha continues.' },
  ]);
  expect(pausedStatus).toBe('paused');
  expect(trail.get('alpha')).toEqual(['queued', 'running', 'verifying', 'paused', 'running', 'verifying', 'done']);
  expect(countMetrics(db, r.taskId)).toMatchObject({ gate_fail: 0, user_intervention: 2 });
  const calls = h.childCalls('alpha');
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ resume: true, prompt: tag('user', 'Continue.') });
  expect(calls[1]!.node).toMatchObject({ id: alpha.id, cwd: alpha.cwd, sessionId: 's-alpha', gateAttempts: 0 });
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(getTask(db, r.taskId)?.mergedToTarget).toBe(true);
}, T);

test('message to a running child interrupts and resumes the same session with the user text', async () => {
  const trail = statusTrail();
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }),
    async (i) => (isUser(i.prompt) ? writeOwnFile(i) : untilAborted(i.signal)));

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  const reply = await h.control().message(h.node('alpha').id, 'Use blue.');
  const r = await run;

  expect(reply).toEqual({ ok: true, text: 'Node alpha continues with your message.' });
  const calls = h.childCalls('alpha');
  expect(calls).toHaveLength(2);
  expect(calls[1]!.resume).toBe(true);
  expect(calls[1]!.prompt.startsWith('[from: user]')).toBe(true);
  expect(calls[1]!.prompt).toBe(tag('user', 'Use blue.'));
  expect(calls[1]!.node).toMatchObject({ id: calls[0]!.node.id, cwd: calls[0]!.node.cwd, sessionId: 's-alpha' });
  expect(trail.get('alpha')).toEqual(['queued', 'running', 'paused', 'running', 'verifying', 'done']);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(countMetrics(db, r.taskId)).toMatchObject({ user_intervention: 1, gate_fail: 0, human_nudge: 0 });
  // §7.5: the parent hears of the conversation at its next wake-up.
  const wake = h.masterCalls().find((c) => isWake(c.prompt))!.prompt;
  expect(wake).toContain('The user talked to your child nodes directly');
  expect(wake).toContain('To alpha:\n[from: user]\nUse blue.');
}, T);

test('message to a done child reopens it, merges again, and the parent sees the new report and the chat', async () => {
  const trail = statusTrail();
  const wakes: string[] = [];
  let reply: ControlReply | undefined;
  const h = harness(async (i, tools, control) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt)) {
      wakes.push(i.prompt);
      // The user talks to the finished child while the master is in its wake-up turn.
      if (wakes.length === 1) reply = await control.message(h.node('alpha').id, 'Add a second line.');
      else await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, async (i) => (isUser(i.prompt)
    ? { writes: { 'alpha.txt': 'alpha\nsecond\n' }, finalText: 'added the second line' }
    : writeOwnFile(i)));

  const r = await runGraphTask(h.input);

  expect(reply).toEqual({ ok: true, text: 'Node alpha is reopened with your message.' });
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(trail.get('alpha')).toEqual(['queued', 'running', 'verifying', 'done', 'running', 'verifying', 'done']);
  const calls = h.childCalls('alpha');
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ resume: true, prompt: tag('user', 'Add a second line.') });
  expect(calls[1]!.node).toMatchObject({ id: calls[0]!.node.id, cwd: calls[0]!.node.cwd, gateAttempts: 0 });
  expect(listNodes(db, r.taskId).filter((n) => n.key === 'alpha')).toHaveLength(1); // the same node, no new version
  expect(wakes).toHaveLength(2);
  expect(wakes[1]).toContain('### alpha: Title alpha [done]\n[from: node alpha]\nadded the second line');
  expect(wakes[1]).toContain('To alpha:\n[from: user]\nAdd a second line.');
  expect(fs.readFileSync(path.join(repo.dir, 'alpha.txt'), 'utf8')).toBe('alpha\nsecond\n');
  expect(countMetrics(db, r.taskId)).toMatchObject({ reopen: 1, user_intervention: 1 });
}, T);

test('message to an idle master wakes it at once and counts a human nudge', async () => {
  let release = (): void => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  let alphaDuringUserTurn: string | undefined;
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isUser(i.prompt)) {
      alphaDuringUserTurn = h.node('alpha').status;
      release();
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, async (i) => {
    await released;
    return writeOwnFile(i);
  });

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  const reply = await h.control().message(h.node('master').id, 'Prefer small commits.');
  const r = await run;

  expect(reply).toEqual({ ok: true, text: 'The master is woken with your message.' });
  const master = h.masterCalls();
  expect(master.map((c) => turnKind(c.prompt))).toEqual(['plan', 'user', 'wake']);
  expect(master[1]).toMatchObject({ resume: true, prompt: tag('user', 'Prefer small commits.') });
  expect(alphaDuringUserTurn).toBe('running'); // the barrier does not hold back the user's message
  expect(countMetrics(db, r.taskId)).toMatchObject({ human_nudge: 1, user_intervention: 1, kernel_nudge: 0 });
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('revert of an unmerged child removes its branch; revert of a merged child is refused', async () => {
  let wake = '';
  const replies: Record<string, ControlReply> = {};
  const h = harness(async (i, tools, control) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha'), spec('beta')] });
    else if (isWake(i.prompt)) {
      wake = i.prompt;
      replies.again = await control.revert(h.node('beta').id);
      await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'beta was reverted' });
    }
    return {};
  }, async (i) => (i.node.key === 'beta' ? { ...(await untilAborted(i.signal)), writes: { 'beta.txt': 'half\n' } } : writeOwnFile(i)));

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('beta').length === 1 && h.childCalls('alpha').length === 1 && h.node('alpha').status === 'done');
  const beta = h.node('beta');
  expect(gitBranches(repo.dir, beta.branch!)).toEqual([beta.branch]);
  replies.alpha = await h.control().revert(h.node('alpha').id);
  replies.beta = await h.control().revert(beta.id);
  const r = await run;

  expect(replies.alpha).toEqual({ ok: false, text: 'already merged; use rerun' });
  expect(replies.beta).toEqual({ ok: true, text: 'Node beta is reverted: its worktree and branch are removed.' });
  expect(replies.again).toEqual({ ok: false, text: 'node beta is already canceled' });
  expect(getNode(db, beta.id)).toMatchObject({ status: 'canceled', error: 'reverted by the user' });
  expect(gitBranches(repo.dir, beta.branch!)).toEqual([]);
  expect(fs.existsSync(beta.cwd)).toBe(false);
  expect(wake).toContain('### beta: Title beta [canceled]');
  expect(wake).toContain('Error: reverted by the user');
  expect(wake).toContain('The user reverted beta');
  expect(r).toMatchObject({ status: 'failed', error: 'master reported failure' });
  expect(countMetrics(db, r.taskId).user_intervention).toBe(1);
  expect(fs.existsSync(path.join(repo.dir, 'beta.txt'))).toBe(false);
}, T);

/** Child script: beta waits until it is stopped (the user reverts it) unless it is a rerun; every other run writes its file. */
const betaWaitsFirstTime = async (i: TurnInput): Promise<ScriptResult> =>
  (i.node.key === 'beta' && i.node.version === 1 ? { ...(await untilAborted(i.signal)), writes: { 'beta.txt': 'half\n' } } : writeOwnFile(i));

test('F3: after the user reverts a child, the master can finish as done and the final merge happens', async () => {
  const finishes: ToolReply[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha'), spec('beta')] });
    else if (isWake(i.prompt)) finishes.push(await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'alpha is enough' }));
    return {};
  }, betaWaitsFirstTime);

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('beta').length === 1 && h.childCalls('alpha').length === 1 && h.node('alpha').status === 'done');
  const beta = h.node('beta');
  expect(await h.control().revert(beta.id)).toEqual({ ok: true, text: 'Node beta is reverted: its worktree and branch are removed.' });
  const r = await run;

  expect(finishes[0]).toEqual({ ok: true, text: 'Finish accepted. End your turn now.' });
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(getNode(db, beta.id)).toMatchObject({ status: 'canceled', error: 'reverted by the user' });
  expect(git(repo.dir, 'show', 'main:alpha.txt')).toBe('alpha');
  expect(fs.existsSync(path.join(repo.dir, 'beta.txt'))).toBe(false);
}, T);

test('F3: the master can node_rerun a child the user reverted', async () => {
  const reruns: ToolReply[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha'), spec('beta')] });
    else if (isWake(i.prompt) && i.prompt.includes('### beta: Title beta [canceled]')) {
      reruns.push(await tools.nodeRerun(i.node.id, { key: 'beta', note: 'Do it after all.' }));
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'both done' });
    return {};
  }, betaWaitsFirstTime);

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('beta').length === 1 && h.childCalls('alpha').length === 1 && h.node('alpha').status === 'done');
  const beta1 = h.node('beta');
  await h.control().revert(beta1.id);
  const r = await run;

  expect(reruns).toEqual([{ ok: true, text: 'Node beta runs again as version 2 after your turn ends; you will be woken with its report.' }]);
  const betas = listNodes(db, r.taskId).filter((n) => n.key === 'beta');
  expect(betas.map((n) => [n.version, n.status])).toEqual([[1, 'canceled'], [2, 'done']]);
  expect(betas[1]!.supersedes).toBe(beta1.id);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(git(repo.dir, 'show', 'main:beta.txt')).toBe('beta');
}, T);

test('pause racing a gate pass: no illegal transition, the report is not lost', async () => {
  const trail = statusTrail();
  const wakes: string[] = [];
  let pausing: Promise<void> | undefined;
  let reply: ControlReply | undefined;
  let resumed: ControlReply | undefined;
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt)) {
      wakes.push(i.prompt);
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, writeOwnFile);
  // The user clicks pause just as alpha's (quick) check runs.
  offs.push(onStoreChange((c) => {
    if (pausing || c.kind !== 'node' || !c.nodeId) return;
    const n = getNode(db, c.nodeId);
    if (n?.key !== 'alpha' || n.status !== 'verifying') return;
    pausing = h.control().pause(n.id).then(async (x) => {
      reply = x;
      if (x.ok) resumed = await h.control().resume(n.id);
    });
  }));

  const r = await runGraphTask(h.input);
  await pausing;

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  if (reply!.ok) {
    expect(trail.get('alpha')).toEqual(['queued', 'running', 'verifying', 'paused', 'running', 'verifying', 'done']);
    expect(resumed).toMatchObject({ ok: true });
  } else {
    expect(reply!.text).toContain('passed its checks');
    expect(trail.get('alpha')).toEqual(['queued', 'running', 'verifying', 'done']);
  }
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain('### alpha: Title alpha [done]');
  expect(countMetrics(db, r.taskId).gate_fail).toBe(0);
}, T);

test('a pause after the gate passed is refused; the node is merged and reported once', async () => {
  const trail = statusTrail();
  const wakes: string[] = [];
  let pauseReply: ControlReply | undefined;
  let messaged = false;
  const h = harness(async (i, tools, control) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isUser(i.prompt)) {
      // While this turn runs no merge happens: alpha passes its check and waits for its merge.
      const alpha = h.node('alpha');
      await until(() => git(alpha.cwd, 'rev-parse', 'HEAD') !== alpha.baseCommit);
      await sleep(150);
      pauseReply = await control.pause(alpha.id);
    } else if (isWake(i.prompt)) {
      wakes.push(i.prompt);
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, async (i) => {
    await until(() => messaged);
    return writeOwnFile(i);
  });

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  await h.control().message(h.node('master').id, 'Status?');
  messaged = true;
  const r = await run;

  expect(pauseReply).toEqual({ ok: false, text: 'node alpha passed its checks and is being merged' });
  expect(trail.get('alpha')).toEqual(['queued', 'running', 'verifying', 'done']);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain('### alpha: Title alpha [done]');
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('message while the master is mid-turn is delivered once, after that turn', async () => {
  let planned = (): void => {};
  const submitted = new Promise<void>((resolve) => { planned = resolve; });
  let replied = false;
  let planTurnCut: boolean | undefined;
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
      planned();
      await until(() => replied); // the turn goes on after the message came (R10: never interrupted)
      await sleep(100);
      planTurnCut = i.signal.aborted;
      return {};
    }
    if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile);

  const run = runGraphTask(h.input);
  await submitted;
  const reply = await h.control().message(h.node('master').id, 'Also keep a changelog.');
  replied = true;
  const r = await run;

  expect(reply).toEqual({ ok: true, text: 'The master gets your message when its current turn ends.' });
  expect(planTurnCut).toBe(false);
  const master = h.masterCalls();
  expect(master.filter((c) => c.prompt.includes('Also keep a changelog.'))).toHaveLength(1);
  expect(master.map((c) => turnKind(c.prompt))).toEqual(['plan', 'user', 'wake']);
  expect(master[1]).toMatchObject({ resume: true, prompt: tag('user', 'Also keep a changelog.') });
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(countMetrics(db, r.taskId)).toMatchObject({ human_nudge: 1, user_intervention: 1 });
}, T);

test('rerun from the user asks no approval and writes its edits into the new version', async () => {
  const asked: ApprovalKind[] = [];
  const base = headlessHuman();
  const human: HumanChannel = { ...base, approve: async (ctx, kind, detail) => { asked.push(kind); return base.approve(ctx, kind, detail); } };
  saveRole(db, { ...BUILTIN_ROLES[0]!, name: 'qa', title: 'qa' });
  const replies: ControlReply[] = [];
  const wakes: string[] = [];
  const h = harness(async (i, tools, control) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha', { doneCommands: [exists('ok.txt')] })] });
    else if (isWake(i.prompt)) {
      wakes.push(i.prompt);
      if (wakes.length === 1) {
        const alpha = h.node('alpha').id;
        replies.push(await control.rerun(alpha, { doneCommands: [] }));
        replies.push(await control.rerun(alpha, {
          vendor: 'codex', role: 'qa', brief: 'Write alpha.txt and nothing else.', doneCommands: [exists('alpha.txt')], note: 'The check was wrong.',
        }));
      } else await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, writeOwnFile, { human });

  const r = await runGraphTask(h.input);

  expect(replies[0]!.ok).toBe(false);
  expect(replies[0]!.text).toContain('Node "alpha" writes code, so it needs at least one command in doneCommands');
  expect(replies[1]).toEqual({ ok: true, text: 'Node alpha runs again as version 2.' });
  const [v1, v2] = listNodes(db, r.taskId).filter((n) => n.key === 'alpha');
  expect(v1).toMatchObject({ status: 'failed', version: 1 });
  expect(v2).toMatchObject({
    status: 'done', version: 2, supersedes: v1!.id, vendor: 'codex', role: 'qa', doneCommands: [exists('alpha.txt')],
  });
  expect(v2!.brief.startsWith(tag('user', 'Write alpha.txt and nothing else.'))).toBe(true);
  expect(v2!.brief).toContain(tag('user', 'The check was wrong.'));
  expect(v2!.branch).not.toBe(v1!.branch);
  expect(asked).toEqual(['final_merge']); // the user's rerun needed no approval
  expect(wakes[1]).toContain('The user reran alpha as version 2');
  expect(countMetrics(db, r.taskId)).toMatchObject({ rerun: 1, user_intervention: 1 });
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('controls the node cannot take are refused without side effects; after the run every control is refused', async () => {
  const replies: Record<string, ControlReply> = {};
  const h = harness(async (i, tools, control) => {
    if (isPlanning(i.prompt)) {
      await tools.planSubmit(i.node.id, { nodes: [spec('alpha'), spec('beta', { dependsOn: ['alpha'] })] });
      replies.masterPause = await control.pause(i.node.id);
      replies.unknown = await control.message('no-such-node', 'hi');
    } else if (isWake(i.prompt)) {
      replies.resumeDone = await control.resume(h.node('alpha').id);
      replies.pauseDone = await control.pause(h.node('alpha').id);
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
      replies.afterFinish = await control.message(h.node('alpha').id, 'one more thing');
    }
    return {};
  }, writeOwnFile);

  const r = await runGraphTask(h.input);
  const late = await h.control().message(r.masterNodeId, 'hello?');

  expect(replies.masterPause).toEqual({ ok: false, text: "the master can't be paused; cancel the task or message it instead" });
  expect(replies.unknown).toEqual({ ok: false, text: 'no node no-such-node in this task' });
  expect(replies.resumeDone).toEqual({ ok: false, text: 'node alpha is not paused' });
  expect(replies.pauseDone).toEqual({ ok: false, text: 'node alpha is not running (done)' });
  expect(replies.afterFinish).toEqual({ ok: false, text: 'the task is finishing' });
  expect(late).toEqual({ ok: false, text: 'the task is not running' });
  expect(countMetrics(db, r.taskId).user_intervention).toBe(0);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('cancel stops the run like Ctrl+C', async () => {
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i) => untilAborted(i.signal));

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  h.control().cancel();
  const r = await run;

  expect(r).toMatchObject({ status: 'canceled', mergedToTarget: false });
  expect(getTask(db, r.taskId)?.mergedToTarget).toBe(false);
  expect(listNodes(db, r.taskId).map((n) => [n.key, n.status])).toEqual([['master', 'canceled'], ['alpha', 'canceled']]);
  expect(git(repo.dir, 'rev-parse', 'main')).toBe(repo.head);
}, T);

test('the control object checks its arguments before anything reaches the run', async () => {
  const submitted: ControlAction[] = [];
  const c = createGraphControl(async (a) => { submitted.push(a); return { ok: true, text: 'applied' }; }, () => {}, ['claude']);
  const bad: [string, Promise<ControlReply>][] = [
    ['empty id', c.pause('')],
    ['blank message', c.message('n1', '   ')],
    ['no edits object', c.rerun('n1', null as never)],
    ['unknown vendor', c.rerun('n1', { vendor: 'codex' })],
    ['unknown field', c.rerun('n1', { colour: 'blue' } as never)],
    ['commands not strings', c.rerun('n1', { doneCommands: [1] as never })],
    ['blank brief', c.rerun('n1', { brief: ' ' })],
  ];
  for (const [what, p] of bad) {
    const reply = await p;
    expect(reply.ok, what).toBe(false);
  }
  expect(submitted).toEqual([]);
  expect(await c.message('n1', 'hi')).toEqual({ ok: true, text: 'applied' });
  expect(await c.rerun('n1', { vendor: 'claude', doneCommands: [], note: '' })).toEqual({ ok: true, text: 'applied' });
  expect(submitted).toEqual([
    { kind: 'message', nodeId: 'n1', text: 'hi' },
    { kind: 'rerun', nodeId: 'n1', edits: { vendor: 'claude', doneCommands: [], note: '' } },
  ]);
  const failing = createGraphControl(async () => { throw new Error('boom'); }, () => {}, ['claude']);
  expect(await failing.resume('n1')).toEqual({ ok: false, text: 'internal error: boom' });
});

// ---- Ruling R10 ----

test('R10a: a message during the master\'s conflict turn waits for that turn; the conflict is resolved normally', async () => {
  const replies: Record<string, ControlReply> = {};
  let conflictTurnCut: boolean | undefined;
  const h = harness(async (i, tools, control) => {
    if (isPlanning(i.prompt)) {
      await tools.planSubmit(i.node.id, { nodes: [spec('left', { doneCommands: [exists('README.md')] }), spec('right', { doneCommands: [exists('README.md')] })] });
    } else if (isConflict(i.prompt)) {
      const key = /node "([a-z0-9-]+)"/.exec(i.prompt)![1]!;
      replies.message = await control.message(i.node.id, 'Keep both lines.');
      replies.revert = await control.revert(h.node(key).id); // its merge is in progress (R10d)
      await sleep(100);
      conflictTurnCut = i.signal.aborted;
      return { writes: { 'README.md': '# left\n# right\n' } }; // resolved: no markers left
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, async (i) => ({ writes: { 'README.md': `# ${i.node.key}\n` }, finalText: `${i.node.key} rewrote README` }));

  const r = await runGraphTask(h.input);

  expect(replies.message).toEqual({ ok: true, text: 'The master gets your message when its current turn ends.' });
  expect(replies.revert).toEqual({ ok: false, text: 'a merge of this node is in progress' });
  expect(conflictTurnCut).toBe(false);
  expect(h.masterCalls().map((c) => turnKind(c.prompt))).toEqual(['plan', 'conflict', 'user', 'wake']);
  expect(h.masterCalls()[2]!.prompt).toBe(tag('user', 'Keep both lines.'));
  expect(listNodes(db, r.taskId).map((n) => [n.key, n.status])).toEqual([['master', 'done'], ['left', 'done'], ['right', 'done']]);
  expect(fs.readFileSync(path.join(repo.dir, 'README.md'), 'utf8')).toBe('# left\n# right\n');
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('R10b: a resume sent while a pause is still stopping the run waits for it: the child never runs twice', async () => {
  let releaseAlpha = (): void => {};
  const alphaStopped = new Promise<void>((resolve) => { releaseAlpha = resolve; });
  let decideReplan = (_: boolean): void => {};
  let replanAsked = false;
  const base = headlessHuman();
  const human: HumanChannel = {
    ...base,
    approve: (ctx, kind, detail) => {
      if (kind !== 'replan') return base.approve(ctx, kind, detail);
      replanAsked = true; // the loop waits here: it is busy
      return new Promise<boolean>((resolve) => { decideReplan = resolve; });
    },
  };
  let pausing: Promise<ControlReply> | undefined;
  let endpointWhileResumed: boolean | undefined;
  let wakes = 0;
  const h = harness(async (i, tools, control) => {
    if (isPlanning(i.prompt)) {
      await tools.planSubmit(i.node.id, { nodes: [spec('alpha'), spec('beta', { doneCommands: [exists('never.txt')] })] });
    } else if (isWake(i.prompt) && wakes++ === 0) {
      pausing = control.pause(h.node('alpha').id); // stops alpha's turn; the run settles only when released
      await until(() => h.childCalls('alpha')[0]!.signal.aborted);
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'beta failed' });
    return {};
  }, async (i) => {
    if (i.node.key === 'beta') return { finalText: 'no luck' };
    if (!isUser(i.prompt)) return untilAborted(i.signal);
    await sleep(300); // the stale result of the first run has been handled by now
    endpointWhileResumed = h.host.registered().has(i.node.id);
    return writeOwnFile(i);
  }, { human, limits: { barrier: false, stallThreshold: 1 } });
  const scripted = h.input.exec;
  h.input.exec = {
    run: async (i) => {
      const outcome = await scripted.run(i);
      if (i.node.key === 'alpha' && outcome.canceled) await alphaStopped; // a CLI that takes its time to exit
      return outcome;
    },
  };

  const run = runGraphTask(h.input);
  await until(() => replanAsked); // beta failed, the round made no progress: the loop waits for the replan decision
  const resuming = h.control().resume(h.node('alpha').id);
  await sleep(50);
  releaseAlpha(); // the runner writes `paused` now, and its result queues behind the resume
  await until(() => h.node('alpha').status === 'paused');
  await sleep(50);
  decideReplan(true);
  const paused = await pausing!;
  const resumed = await resuming;
  const r = await run;

  expect(paused).toEqual({ ok: true, text: 'Node alpha is paused.' });
  expect(resumed).toEqual({ ok: true, text: 'Node alpha continues.' });
  expect(h.childCalls('alpha').map((c) => c.prompt)).toEqual([expect.stringMatching(/^\[from: parent\]/), tag('user', 'Continue.')]);
  expect(endpointWhileResumed).toBe(true);
  expect(h.node('alpha').status).toBe('done');
  expect(r).toMatchObject({ status: 'failed', error: 'master reported failure' });
}, T);

test('R10c: a pause queued behind a message is applied to the node as the message left it', async () => {
  let statusAtPauseReply: string | undefined;
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i) =>
    (i.prompt === tag('user', 'Continue.') ? writeOwnFile(i) : untilAborted(i.signal)));

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  const alpha = h.node('alpha').id;
  const [messaged, paused] = await Promise.all([
    h.control().message(alpha, 'Use blue.'),
    h.control().pause(alpha).then((x) => { statusAtPauseReply = getNode(db, alpha)!.status; return x; }),
  ]);
  const resumed = await h.control().resume(alpha);
  const r = await run;

  expect(messaged).toEqual({ ok: true, text: 'Node alpha continues with your message.' });
  expect(paused).toEqual({ ok: true, text: 'Node alpha is paused.' });
  expect(statusAtPauseReply).toBe('paused');
  expect(resumed).toEqual({ ok: true, text: 'Node alpha continues.' });
  expect(h.childCalls('alpha').map((c) => c.prompt).slice(1)).toEqual([tag('user', 'Use blue.'), tag('user', 'Continue.')]);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('R10c: messages queued behind the run join into one continuation', async () => {
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i) =>
    (isUser(i.prompt) ? writeOwnFile(i) : untilAborted(i.signal)));

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  const alpha = h.node('alpha').id;
  const replies = await Promise.all([h.control().message(alpha, 'Use blue.'), h.control().message(alpha, 'And keep it short.')]);
  const r = await run;

  expect(replies).toEqual([
    { ok: true, text: 'Node alpha continues with your message.' },
    { ok: true, text: 'Node alpha continues with your message.' },
  ]);
  const calls = h.childCalls('alpha');
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ resume: true, prompt: `${tag('user', 'Use blue.')}\n\n${tag('user', 'And keep it short.')}` });
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(countMetrics(db, r.taskId).user_intervention).toBe(2);
}, T);

test('R10d: revert of a child waiting for its merge takes it out of the merge queue', async () => {
  let wake = '';
  let revertReply: ControlReply | undefined;
  let messaged = false;
  let alpha: NodeRecord | undefined;
  const h = harness(async (i, tools, control) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isUser(i.prompt)) {
      // No merge happens while this turn runs: alpha passes its checks and waits in the merge queue.
      alpha = h.node('alpha');
      await until(() => git(alpha!.cwd, 'rev-parse', 'HEAD') !== alpha!.baseCommit);
      await sleep(150);
      revertReply = await control.revert(alpha.id);
    } else if (isWake(i.prompt)) {
      wake = i.prompt;
      await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'alpha was reverted' });
    }
    return {};
  }, async (i) => {
    await until(() => messaged);
    return writeOwnFile(i);
  });

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  await h.control().message(h.node('master').id, 'Status?');
  messaged = true;
  const r = await run;

  expect(revertReply).toEqual({ ok: true, text: 'Node alpha is reverted: its worktree and branch are removed.' });
  expect(getNode(db, alpha!.id)).toMatchObject({ status: 'canceled', error: 'reverted by the user' });
  expect(gitBranches(repo.dir, alpha!.branch!)).toEqual([]);
  expect(fs.existsSync(alpha!.cwd)).toBe(false);
  expect(fs.existsSync(path.join(getNode(db, r.masterNodeId)!.cwd, 'alpha.txt'))).toBe(false); // never merged
  expect(wake).toContain('### alpha: Title alpha [canceled]');
  expect(r).toMatchObject({ status: 'failed', error: 'master reported failure' });
}, T);

test('R10e: a message left for a child during its merge does not lose the report of that merge', async () => {
  const wakes: string[] = [];
  let parkReply: ControlReply | undefined;
  let messaged = false;
  const h = harness(async (i, tools, control) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isUser(i.prompt)) {
      const alpha = h.node('alpha');
      await until(() => git(alpha.cwd, 'rev-parse', 'HEAD') !== alpha.baseCommit);
      await sleep(150);
      parkReply = await control.message(alpha.id, 'Add a second line.'); // alpha waits for its merge
    } else if (isWake(i.prompt)) {
      wakes.push(i.prompt);
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, async (i) => {
    if (isUser(i.prompt)) return { writes: { 'alpha.txt': 'alpha\nsecond\n' }, finalText: 'added the second line' };
    await until(() => messaged);
    return writeOwnFile(i);
  });

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  await h.control().message(h.node('master').id, 'Status?');
  messaged = true;
  const r = await run;

  expect(parkReply).toEqual({ ok: true, text: 'Node alpha passed its checks and is being merged; it continues with your message once merged.' });
  expect(wakes).toHaveLength(1);
  expect(wakes[0]!.split('### alpha: Title alpha [done]').length - 1).toBe(2); // the first merge's report too
  expect(wakes[0]).toContain('[from: node alpha]\nwrote alpha.txt');
  expect(wakes[0]).toContain('[from: node alpha]\nadded the second line');
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('R10f: the user\'s turns do not count against maxMasterRounds', async () => {
  let release = (): void => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isUser(i.prompt)) release();
    else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, async (i) => {
    await released;
    return writeOwnFile(i);
  }, { limits: { maxMasterRounds: 2 } });

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  await h.control().message(h.node('master').id, 'Hello.');
  const r = await run;

  expect(h.masterCalls().map((c) => turnKind(c.prompt))).toEqual(['plan', 'user', 'wake']);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('R10g: a paused child holds neither a parallel slot nor the barrier', async () => {
  const wakes: { prompt: string; alpha: string }[] = [];
  let betaStartedWhileAlphaPaused: boolean | undefined;
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha'), spec('beta')] });
    else if (isWake(i.prompt)) {
      wakes.push({ prompt: i.prompt, alpha: h.node('alpha').status });
      if (wakes.length === 2) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, async (i) => {
    if (i.node.key === 'beta') betaStartedWhileAlphaPaused = h.node('alpha').status === 'paused';
    return i.node.key === 'alpha' && !isUser(i.prompt) ? untilAborted(i.signal) : writeOwnFile(i);
  }, { limits: { maxParallel: 1 } });

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  const paused = await h.control().pause(h.node('alpha').id);
  await until(() => wakes.length === 1); // beta ran and its report woke the master, alpha still paused
  await sleep(200);
  const nudgesWhilePaused = countMetrics(db, h.node('master').taskId).kernel_nudge;
  const resumed = await h.control().resume(h.node('alpha').id);
  const r = await run;

  expect(paused.ok && resumed.ok).toBe(true);
  expect(betaStartedWhileAlphaPaused).toBe(true);
  expect(wakes[0]!.alpha).toBe('paused');
  expect(wakes[0]!.prompt).toContain('### beta: Title beta [done]');
  expect(wakes[0]!.prompt).toContain('- alpha: Title alpha — paused');
  expect(nudgesWhilePaused).toBe(0); // a paused child is the user's business: the master is not told to finish
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

// ---- Ruling R11 ----

const FINISH_WITHDRAWN = 'You called task_finish, but the user sent the message below before you finished. Read it, act on it, and call task_finish again if it still applies.';
const isFinishWithdrawn = (p: string): boolean => p.startsWith(tag('kernel', 'You called task_finish'));

test('R11: a message that reaches the master during the turn in which it calls task_finish is delivered before the task finishes', async () => {
  const finishes: { ok: boolean; text: string }[] = [];
  let reply: ControlReply | undefined;
  const kinds: string[] = [];
  const h = harness(async (i, tools, control) => {
    if (isPlanning(i.prompt)) {
      kinds.push('plan');
      await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    } else if (isWake(i.prompt)) {
      kinds.push('wake');
      reply = await control.message(i.node.id, 'Add a changelog entry.'); // the master is busy: it waits
      finishes.push(await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'first try' }));
    } else if (isFinishWithdrawn(i.prompt)) {
      kinds.push('mail');
      finishes.push(await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'after the changelog' }));
    } else kinds.push('other');
    return {};
  }, writeOwnFile);

  const r = await runGraphTask(h.input);

  expect(reply).toEqual({ ok: true, text: 'The master gets your message when its current turn ends.' });
  expect(kinds).toEqual(['plan', 'wake', 'mail']);
  expect(h.masterCalls()[2]!.prompt).toBe(`${tag('kernel', FINISH_WITHDRAWN)}\n\n${tag('user', 'Add a changelog entry.')}`);
  expect(h.masterCalls().filter((c) => c.prompt.includes('Add a changelog entry.'))).toHaveLength(1);
  expect(finishes.map((f) => f.ok)).toEqual([true, true]);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true, summary: 'after the changelog' });
}, T);

test('R11: messages queued behind a run keep their order: [message A, pause, message B]', async () => {
  const trail = statusTrail();
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i) =>
    (i.prompt === tag('user', 'B.') ? writeOwnFile(i) : untilAborted(i.signal)));

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  const alpha = h.node('alpha').id;
  const replies = await Promise.all([h.control().message(alpha, 'A.'), h.control().pause(alpha), h.control().message(alpha, 'B.')]);
  const r = await run;

  // A continues the node, the pause stops that turn, then B continues the paused node (a message continues a paused child).
  expect(replies).toEqual([
    { ok: true, text: 'Node alpha continues with your message.' },
    { ok: true, text: 'Node alpha is paused.' },
    { ok: true, text: 'Node alpha continues with your message.' },
  ]);
  expect(h.childCalls('alpha').map((c) => c.prompt).slice(1)).toEqual([tag('user', 'A.'), tag('user', 'B.')]);
  // brief, stopped for A; A, stopped by the pause; B, to the end
  expect(trail.get('alpha')).toEqual(['queued', 'running', 'paused', 'running', 'paused', 'running', 'verifying', 'done']);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('R11: messages queued behind a run keep their order: [message A, revert, message B]', async () => {
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }, 'failed'), async (i) => untilAborted(i.signal));

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  const alpha = h.node('alpha').id;
  const replies = await Promise.all([h.control().message(alpha, 'A.'), h.control().revert(alpha), h.control().message(alpha, 'B.')]);
  const r = await run;

  expect(replies).toEqual([
    { ok: true, text: 'Node alpha continues with your message.' },
    { ok: true, text: 'Node alpha is reverted: its worktree and branch are removed.' },
    { ok: false, text: 'node alpha was canceled; use rerun' },
  ]);
  expect(h.childCalls('alpha').map((c) => c.prompt).slice(1)).toEqual([tag('user', 'A.')]);
  expect(getNode(db, alpha)).toMatchObject({ status: 'canceled', error: 'reverted by the user' });
  expect(r).toMatchObject({ status: 'failed', error: 'master reported failure' });
}, T);

// ---- D3: messages interjected into a child's turn in flight ----

/**
 * A persistent-session executor's interjection, faked and recorded. `live`: a message reaches a turn that waits in
 * `heard(i)` ('sent'), otherwise 'no_turn' (no turn to take it). `no_turn`: every interjection finds no turn.
 */
function interjections(h: ReturnType<typeof harness>, mode: 'live' | 'no_turn' = 'live') {
  const calls: [string, string][] = [];
  const turns = new Map<string, (text: string) => void>();
  h.exec.interject = (nodeId, text) => {
    calls.push([nodeId, text]);
    const deliver = turns.get(nodeId);
    if (mode === 'no_turn' || !deliver) return 'no_turn';
    turns.delete(nodeId);
    deliver(text);
    return 'sent';
  };
  return {
    calls,
    /** Waits in the node's turn until a message is interjected into it. */
    heard: (i: TurnInput): Promise<string> => new Promise((resolve) => { turns.set(i.node.id, resolve); }),
  };
}

test('a message to a child in a turn is interjected: no pause, the run goes on, the master\'s chat note has it', async () => {
  const trail = statusTrail();
  const heard: string[] = [];
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i) => {
    heard.push(await ij.heard(i));
    return writeOwnFile(i);
  });
  const ij = interjections(h);

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  const alpha = h.node('alpha');
  const reply = await h.control().message(alpha.id, 'Use blue.');
  const r = await run;

  expect(reply).toEqual({ ok: true, text: 'Node alpha got your message during its current turn.' });
  expect(ij.calls).toEqual([[alpha.id, tag('user', 'Use blue.')]]);
  expect(heard).toEqual([tag('user', 'Use blue.')]);
  expect(h.childCalls('alpha')).toHaveLength(1); // the same turn went on: nothing was stopped or started again
  expect(trail.get('alpha')).toEqual(['queued', 'running', 'verifying', 'done']);
  // §7.5: the parent still hears of the conversation at its next wake-up.
  const wake = h.masterCalls().find((c) => isWake(c.prompt))!.prompt;
  expect(wake).toContain('The user talked to your child nodes directly');
  expect(wake).toContain('To alpha:\n[from: user]\nUse blue.');
  expect(countMetrics(db, r.taskId)).toMatchObject({ user_intervention: 1, human_nudge: 0 });
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('interject \'no_turn\' falls back to pause-and-continue', async () => {
  const trail = statusTrail();
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }),
    async (i) => (isUser(i.prompt) ? writeOwnFile(i) : untilAborted(i.signal)));
  const ij = interjections(h, 'no_turn');

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  const alpha = h.node('alpha');
  const reply = await h.control().message(alpha.id, 'Use blue.');
  const r = await run;

  expect(ij.calls).toEqual([[alpha.id, tag('user', 'Use blue.')]]);
  expect(reply).toEqual({ ok: true, text: 'Node alpha continues with your message.' });
  const calls = h.childCalls('alpha');
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ resume: true, prompt: tag('user', 'Use blue.') });
  expect(trail.get('alpha')).toEqual(['queued', 'running', 'paused', 'running', 'verifying', 'done']);
  const wake = h.masterCalls().find((c) => isWake(c.prompt))!.prompt;
  expect(wake.split('To alpha:').length - 1).toBe(1); // the interjection that found no turn left no chat line of its own
  expect(countMetrics(db, r.taskId).user_intervention).toBe(1);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('a message while the child is verifying waits as before', async () => {
  const trail = statusTrail();
  const h = harness(planThenFinish({ nodes: [spec('alpha', { doneCommands: [hangsWithout('alpha.txt')] })] }),
    async (i) => (isUser(i.prompt) ? writeOwnFile(i) : { finalText: 'not yet' }));
  const ij = interjections(h);

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1 && h.node('alpha').status === 'verifying');
  await sleep(100); // the check is running
  const reply = await h.control().message(h.node('alpha').id, 'Use blue.');
  const r = await run;

  expect(ij.calls).toEqual([]);
  expect(reply).toEqual({ ok: true, text: 'Node alpha continues with your message.' });
  expect(h.childCalls('alpha').map((c) => c.prompt).slice(1)).toEqual([tag('user', 'Use blue.')]);
  expect(trail.get('alpha')).toEqual(['queued', 'running', 'verifying', 'paused', 'running', 'verifying', 'done']);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('a message queued behind a pause is not interjected', async () => {
  const trail = statusTrail();
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }),
    async (i) => (isUser(i.prompt) ? writeOwnFile(i) : untilAborted(i.signal)));
  const ij = interjections(h);

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  const alpha = h.node('alpha').id;
  const replies = await Promise.all([h.control().pause(alpha), h.control().message(alpha, 'Use blue.')]);
  const r = await run;

  expect(ij.calls).toEqual([]);
  expect(replies).toEqual([
    { ok: true, text: 'Node alpha is paused.' },
    { ok: true, text: 'Node alpha continues with your message.' },
  ]);
  expect(h.childCalls('alpha').map((c) => c.prompt).slice(1)).toEqual([tag('user', 'Use blue.')]);
  expect(trail.get('alpha')).toEqual(['queued', 'running', 'paused', 'running', 'verifying', 'done']);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

/**
 * A persistent-session executor whose turns end before they take an interjection in (as one that is paused or fails
 * mid-tool-call): a message goes in ('sent') only while the script runs `turn(i, body)`, and every such text is handed
 * back by takeUndelivered, as the session reports it once that turn has stopped or failed.
 */
function lostInterjections(h: ReturnType<typeof harness>) {
  const inTurn = new Set<string>();
  const lost = new Map<string, string[]>();
  h.exec.interject = (nodeId, text) => {
    if (!inTurn.has(nodeId)) return 'no_turn';
    lost.set(nodeId, [...(lost.get(nodeId) ?? []), text]);
    return 'sent';
  };
  h.exec.takeUndelivered = (nodeId) => {
    const texts = lost.get(nodeId) ?? [];
    lost.delete(nodeId);
    return texts;
  };
  return {
    lost,
    async turn(i: TurnInput, body: () => Promise<ScriptResult>): Promise<ScriptResult> {
      inTurn.add(i.node.id);
      try { return await body(); } finally { inTurn.delete(i.node.id); }
    },
  };
}

test('interjected, then paused before taken in → delivered on continue', async () => {
  const notices: string[] = [];
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i) =>
    (i.prompt.endsWith(tag('user', 'Continue.')) ? writeOwnFile(i) : lf.turn(i, () => untilAborted(i.signal))),
  { onNotice: (t) => notices.push(t) });
  const lf = lostInterjections(h);

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  const alpha = h.node('alpha').id;
  const sent = await h.control().message(alpha, 'Use blue.');
  const paused = await h.control().pause(alpha); // the turn stops before it took the message in
  const resumed = await h.control().resume(alpha);
  const r = await run;

  expect(sent).toEqual({ ok: true, text: 'Node alpha got your message during its current turn.' });
  expect(paused).toEqual({ ok: true, text: 'Node alpha is paused.' });
  expect(resumed).toEqual({ ok: true, text: 'Node alpha continues.' });
  const calls = h.childCalls('alpha');
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ resume: true, prompt: `${tag('user', 'Use blue.')}\n\n${tag('user', 'Continue.')}` });
  expect(notices.filter((n) => n.includes('not delivered'))).toEqual([]);
  const wake = h.masterCalls().find((c) => isWake(c.prompt))!.prompt;
  expect(wake.split('To alpha:').length - 1).toBe(1);
  expect(wake).not.toContain('Not delivered');
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('interjected, then the child fails → notice says not delivered', async () => {
  const notices: string[] = [];
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }, 'failed'), async (i) => lf.turn(i, async () => {
    await until(() => (lf.lost.get(i.node.id)?.length ?? 0) > 0);
    return { ok: false, error: 'the CLI crashed', exitCode: 1 }; // before it took the message in
  }), { onNotice: (t) => notices.push(t) });
  const lf = lostInterjections(h);

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  const alpha = h.node('alpha').id;
  const sent = await h.control().message(alpha, 'Use blue.');
  const r = await run;

  expect(sent).toEqual({ ok: true, text: 'Node alpha got your message during its current turn.' });
  expect(notices).toContain('Your message to node alpha was not delivered because its run stopped (failed).');
  expect(h.childCalls('alpha')).toHaveLength(1);
  expect(getNode(db, alpha)).toMatchObject({ status: 'failed', error: 'the CLI crashed' });
  const wake = h.masterCalls().find((c) => isWake(c.prompt))!.prompt;
  expect(wake).toContain('To alpha:\n[from: user]\nUse blue.');
  expect(wake).toContain(`Not delivered to alpha, because its run stopped (failed) first:\n${tag('user', 'Use blue.')}`);
  expect(r).toMatchObject({ status: 'failed', error: 'master reported failure' });
}, T);

test('messages to the master are never interjected (R10)', async () => {
  let planned = (): void => {};
  const submitted = new Promise<void>((resolve) => { planned = resolve; });
  let replied = false;
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
      planned();
      // A turn that would take an interjection, and ends a moment after the reply came.
      await Promise.race([ij.heard(i), until(() => replied).then(() => sleep(100))]);
      return {};
    }
    if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile);
  const ij = interjections(h);

  const run = runGraphTask(h.input);
  await submitted;
  const reply = await h.control().message(h.node('master').id, 'Also keep a changelog.');
  replied = true;
  const r = await run;

  expect(ij.calls).toEqual([]);
  expect(reply).toEqual({ ok: true, text: 'The master gets your message when its current turn ends.' });
  expect(h.masterCalls().map((c) => turnKind(c.prompt))).toEqual(['plan', 'user', 'wake']);
  expect(h.masterCalls()[1]).toMatchObject({ resume: true, prompt: tag('user', 'Also keep a changelog.') });
  expect(countMetrics(db, r.taskId)).toMatchObject({ human_nudge: 1, user_intervention: 1 });
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

// ---- Plan 6a Task 4: rerun with an effort, and retune ----

const versions = (taskId: string, key: string): NodeRecord[] => listNodes(db, taskId).filter((n) => n.key === key && n.kind !== 'review');
const infoNotices = (nodeId: string): string[] =>
  listEvents(db, nodeId).flatMap((e) => (e.event.kind === 'notice' && e.event.level === 'info' ? [e.event.message] : []));

test("rerun takes effort, including null for the default; on another vendor without an effort it takes the new vendor's task default", async () => {
  const replies: ControlReply[] = [];
  let wakes = 0;
  const h = harness(async (i, tools, control) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha', { doneCommands: [exists('ok.txt')] })] });
    else if (isWake(i.prompt)) {
      wakes += 1;
      const alpha = h.node('alpha').id;
      if (wakes === 1) {
        replies.push(await control.rerun(alpha, { vendor: 'codex', effort: 'max' })); // codex does not offer max
        replies.push(await control.rerun(alpha, { effort: 'high' }));
      } else if (wakes === 2) replies.push(await control.rerun(alpha, { effort: null }));
      else if (wakes === 3) replies.push(await control.rerun(alpha, { vendor: 'codex', doneCommands: [exists('alpha.txt')] }));
      else await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, writeOwnFile, { efforts: { claude: 'low', codex: 'medium' } });

  const r = await runGraphTask(h.input);

  expect(replies.map((x) => x.ok)).toEqual([false, true, true, true]);
  expect(replies[0]!.text).toContain('effort "max" is not supported by codex');
  expect(versions(r.taskId, 'alpha').map((n) => [n.version, n.vendor, n.effort])).toEqual([
    [1, 'claude', 'low'], [2, 'claude', 'high'], [3, 'claude', null], [4, 'codex', 'medium'],
  ]);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('a rerun that changes only the effort of a node with a legacy model name is accepted', async () => {
  const replies: ControlReply[] = [];
  let wakes = 0;
  const h = harness(async (i, tools, control) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha', { doneCommands: [exists('ok.txt')] })] });
    else if (isWake(i.prompt)) {
      wakes += 1;
      const alpha = h.node('alpha');
      if (wakes === 1) {
        updateNode(db, alpha.id, { model: 'claude-opus-4-1' }); // typed by hand before the dropdowns
        replies.push(await control.rerun(alpha.id, { effort: 'high' }));
      } else await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, writeOwnFile);

  const r = await runGraphTask(h.input);

  expect(replies).toEqual([{ ok: true, text: 'Node alpha runs again as version 2.' }]);
  expect(versions(r.taskId, 'alpha').map((n) => [n.version, n.model, n.effort])).toEqual([[1, 'claude-opus-4-1', null], [2, 'claude-opus-4-1', 'high']]);
}, T);

test('retune checks its arguments: at least one of model and effort, texts or null, nothing else', async () => {
  const submitted: ControlAction[] = [];
  const c = createGraphControl(async (a) => { submitted.push(a); return { ok: true, text: 'applied' }; }, () => {}, ['claude']);
  const bad: [string, Promise<ControlReply>][] = [
    ['empty id', c.retune('', { model: 'opus' })],
    ['no edits', c.retune('n1', null as never)],
    ['nothing given', c.retune('n1', {})],
    ['blank model', c.retune('n1', { model: ' ' })],
    ['model not a text', c.retune('n1', { model: 3 as never })],
    ['effort not a text', c.retune('n1', { effort: false as never })],
    ['empty effort', c.retune('n1', { effort: '' })],
  ];
  for (const [what, p] of bad) expect((await p).ok, what).toBe(false);
  const unknown = await c.retune('n1', { vendor: 'codex', model: 'opus' } as never);
  expect(unknown).toEqual({ ok: false, text: 'unknown edit field(s): vendor' });
  expect(submitted).toEqual([]);
  expect((await c.retune('n1', { model: null })).ok).toBe(true);
  expect((await c.retune('n1', { model: 'opus', effort: null })).ok).toBe(true);
  expect((await c.retune('n1', { effort: 'high' })).ok).toBe(true);
  expect(submitted).toEqual([
    { kind: 'retune', nodeId: 'n1', edits: { model: null } },
    { kind: 'retune', nodeId: 'n1', edits: { model: 'opus', effort: null } },
    { kind: 'retune', nodeId: 'n1', edits: { effort: 'high' } },
  ]);
  const r = createGraphControl(async (a) => { submitted.push(a); return { ok: true, text: 'applied' }; }, () => {}, ['claude']);
  expect((await r.rerun('n1', { model: null, effort: null })).ok).toBe(true);
  expect((await r.rerun('n1', { effort: '' })).ok).toBe(false);
});

test('retune on a running node keeps its version, applies from its next turn and resumes the same session; an accepted retune adds an info notice and a note for its parent', async () => {
  const replies: ControlReply[] = [];
  const wakes: string[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt)) {
      wakes.push(i.prompt);
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, async (i, _tools, control) => {
    if (i.node.version === 1 && h.childCalls('alpha').length === 1) {
      // First turn, in flight: the turn goes on with the values it started with.
      replies.push(await control.retune(i.node.id, { model: 'opus', effort: 'high' }));
      replies.push(await control.retune(i.node.id, { model: 'opus', effort: 'high' })); // nothing changes now
      expect(getNode(db, i.node.id)).toMatchObject({ model: 'opus', effort: 'high', version: 1 });
      return {}; // no file: its gate fails and its fix turn follows
    }
    return writeOwnFile(i);
  }, { limits: { gateFixMax: 1 } });

  const r = await runGraphTask(h.input);

  expect(replies).toEqual([
    { ok: true, text: 'Node alpha uses model opus, effort high from its next turn; its work and conversation are kept.' },
    { ok: false, text: 'nothing to change' },
  ]);
  const [first, fix] = h.childCalls('alpha');
  expect(first!.node).toMatchObject({ model: null, effort: null, version: 1 });
  expect(fix!).toMatchObject({ resume: true });
  expect(fix!.node).toMatchObject({ model: 'opus', effort: 'high', version: 1, sessionId: 's-alpha', id: first!.node.id });
  expect(versions(r.taskId, 'alpha')).toHaveLength(1);
  expect(infoNotices(first!.node.id)).toEqual(['The user switched to model opus, effort high, keeping the work so far.']);
  expect(wakes[0]).toContain('The user switched alpha to model opus, effort high, keeping its work.');
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('retune works on the master while the task runs, and the default is spelled out', async () => {
  const replies: ControlReply[] = [];
  const h = harness(async (i, tools, control) => {
    if (isPlanning(i.prompt)) {
      await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
      replies.push(await control.retune(i.node.id, { effort: 'high' }));
    } else if (isWake(i.prompt)) {
      replies.push(await control.retune(i.node.id, { model: null, effort: null }));
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, writeOwnFile, { models: { claude: 'sonnet' } });

  const r = await runGraphTask(h.input);

  expect(replies).toEqual([
    { ok: true, text: 'The master uses effort high from its next turn.' },
    { ok: true, text: 'The master uses the default model, the default effort from its next turn.' },
  ]);
  const [plan, wake] = h.masterCalls();
  expect(plan!.node).toMatchObject({ model: 'sonnet', effort: null });
  expect(wake!.node).toMatchObject({ model: 'sonnet', effort: 'high' });
  expect(getNode(db, r.masterNodeId)).toMatchObject({ model: null, effort: null });
  expect(infoNotices(r.masterNodeId)).toEqual([
    'The user switched to effort high, keeping the work so far.',
    'The user switched to the default model, the default effort, keeping the work so far.',
  ]);
}, T);

test("retune is refused on a review node, on an ended node, for values the node's vendor does not offer, and when nothing changes", async () => {
  const replies: Record<string, ControlReply> = {};
  const h = harness(async (i, tools, control) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha', { vendor: 'codex' })] });
    else if (isWake(i.prompt)) {
      const alpha = h.node('alpha');
      replies.ended = await control.retune(alpha.id, { effort: 'low' });
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, async (i, _tools, control) => {
    replies.model = await control.retune(i.node.id, { model: 'opus' }); // a Claude alias on a Codex node
    replies.effort = await control.retune(i.node.id, { effort: 'max' }); // Codex has no max
    replies.same = await control.retune(i.node.id, { model: null });
    return writeOwnFile(i);
  });

  const r = await runGraphTask(h.input);

  expect(replies.model!.ok).toBe(false);
  expect(replies.model!.text).toContain('model "opus" is not available on codex');
  expect(replies.effort!.ok).toBe(false);
  expect(replies.effort!.text).toContain('effort "max" is not supported by codex');
  expect(replies.same).toEqual({ ok: false, text: 'nothing to change' });
  expect(replies.ended).toEqual({ ok: false, text: 'node alpha has ended; use rerun' });
  expect(getNode(db, h.node('alpha').id)).toMatchObject({ model: null });
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

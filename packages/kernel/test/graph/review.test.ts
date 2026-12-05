import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { catalogWith, FALLBACK } from '../helpers/catalog.js';
import type { NodeRecord } from '../../src/core/types.js';
import type { ControlReply, GraphControl } from '../../src/graph/control.js';
import { headlessHuman } from '../../src/graph/human.js';
import { computeGraphMetricsForTask } from '../../src/graph/metrics.js';
import type { TurnExecutor, TurnInput } from '../../src/graph/nodeRunner.js';
import { runGraphTask, type GraphRunInput } from '../../src/graph/orchestrator.js';
import { Parents } from '../../src/graph/parents.js';
import { rerunChild, type HandlerContext } from '../../src/graph/toolHandlers.js';
import type { PlanNodeSpec, PlanSpec } from '../../src/graph/plan.js';
import { DEFAULT_LIMITS, type GraphLimits } from '../../src/graph/scheduler.js';
import type { ToolHandlers, ToolReply } from '../../src/mcp/toolServer.js';
import { listReviews } from '../../src/review/store.js';
import { saveRole, setRoute } from '../../src/roles/store.js';
import { BUILTIN_ROLES } from '../../src/roles/types.js';
import { openDb, type Db } from '../../src/store/db.js';
import { addEdge, createNode, createTask, getTask, listEdges, listNodes, setNodeSession, transitionNode } from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo } from '../helpers/gitRepo.js';
import { memoryToolHost, scriptedExecutor, type ScriptResult } from '../helpers/graphHarness.js';

const T = 60_000;
let db: Db;
let repo: { dir: string; head: string };
let dataDir: string;

beforeEach(async () => {
  const r = await makeTempRepo();
  repo = { dir: r.dir, head: r.head! };
  dataDir = path.join(path.dirname(r.dir), 'data 数据');
  db = openDb(path.join(dataDir, 'trellis.db'));
});
afterEach(() => { db.close(); cleanupTempRepos(); });

/** Gate command: exits 0 when the file exists in the node's worktree. */
const exists = (file: string): string => `node -e "process.exit(require('fs').existsSync('${file}')?0:1)"`;
const spec = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec => ({
  key, title: `Title ${key}`, goal: `Goal of ${key}`, deliverables: `${key}.txt`, doneCommands: [exists(`${key}.txt`)], ...over,
});
const isPlanning = (p: string): boolean => p.startsWith('[from: kernel]\nYou are the master agent');
const isWake = (p: string): boolean => p.startsWith('[from: kernel]\nChild nodes have finished');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Waits for `cond`; true once it holds, false when `ms` passed first. */
const reached = async (cond: () => boolean, ms = 10_000): Promise<boolean> => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await sleep(10);
  return cond();
};
const until = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  if (!(await reached(cond, ms))) throw new Error('condition not reached');
};
const untilAborted = (s: AbortSignal): Promise<ScriptResult> => new Promise((resolve) => {
  const done = (): void => resolve({ ok: false, canceled: true, exitCode: null });
  if (s.aborted) done(); else s.addEventListener('abort', done, { once: true });
});
const PASS = { reasoning: 'I read the change and ran the done checks; they pass.', verdict: 'pass', findings: [] };
/** The latest work node with `key`, or the review node with that key. */
const byKey = (taskId: string, key: string): NodeRecord => listNodes(db, taskId).filter((n) => n.key === key).at(-1)!;
const reviewNodes = (taskId: string): NodeRecord[] => listNodes(db, taskId).filter((n) => n.kind === 'review');

type Script = (i: TurnInput, tools: ToolHandlers, control: GraphControl) => Promise<ScriptResult>;
const writeOwnFile: Script = async (i) => ({ writes: { [`${i.node.key}.txt`]: `${i.node.key}\n` }, finalText: `wrote ${i.node.key}.txt` });
const passReview: Script = async (i, tools) => {
  const r = await tools.reviewSubmit(i.node.id, PASS);
  if (!r.ok) throw new Error(`review_submit refused: ${r.text}`);
  return { finalText: 'reviewed' };
};

/** A graph run with review on: the master, the work children and the review nodes each follow their own script. */
function harness(scripts: { master: Script; child?: Script; reviewer?: Script },
  over: Partial<Omit<GraphRunInput, 'limits'>> & { limits?: Partial<GraphLimits>; interject?: boolean } = {}) {
  const host = memoryToolHost();
  let control: GraphControl | undefined;
  const notices: string[] = [];
  const interjected: [string, string][] = [];
  const inner = scriptedExecutor((i) => {
    setNodeSession(db, i.node.id, `s-${i.node.key}`);
    const script = i.node.key === 'master' ? scripts.master
      : i.node.kind === 'review' ? (scripts.reviewer ?? passReview) : (scripts.child ?? writeOwnFile);
    return script(i, host.handlers(), control!);
  });
  const exec: TurnExecutor & { calls: TurnInput[] } = { calls: inner.calls, run: (i) => inner.run(i) };
  if (over.interject) exec.interject = (nodeId, text) => { interjected.push([nodeId, text]); return 'sent'; };
  const { limits, interject: _interject, ...rest } = over;
  const input: GraphRunInput = {
    db, repoPath: repo.dir, dataDir, taskTitle: 'Demo task', taskText: 'Build the demo.', masterVendor: 'claude',
    vendors: ['claude', 'codex'], models: { claude: 'opus-test', codex: 'gpt-test' }, efforts: {}, catalog: FALLBACK, autonomy: 'edits', exec,
    startTools: host.start, human: headlessHuman(), review: true,
    limits: { ...DEFAULT_LIMITS, gateFixMax: 1, checkTimeoutMs: 20_000, ...limits },
    turnTimeoutMs: 20_000, taskTimeoutMs: 90_000, signal: new AbortController().signal,
    onNotice: (t) => notices.push(t), onControl: (c) => { control = c; }, ...rest,
  };
  return { host, exec, input, notices, interjected, control: (): GraphControl => control! };
}

/** Master that submits `plan`, keeps each wake-up prompt in `wakes` and finishes as done at the first one. */
const planThenFinish = (plan: PlanSpec, wakes: string[] = [], atWake?: Script): Script => async (i, tools, control) => {
  if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, plan);
  else if (isWake(i.prompt)) {
    wakes.push(i.prompt);
    await atWake?.(i, tools, control);
    await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'finished' });
  }
  return {};
};

test('a passing review lets the child merge and its report says it was reviewed', async () => {
  setRoute(db, { role: 'reviewer', vendor: 'codex', model: 'gpt-route' }, catalogWith(['gpt-route']));
  const wakes: string[] = [];
  const toolsets: (string | undefined)[] = [];
  const h = harness({
    master: planThenFinish({ nodes: [spec('a')] }, wakes),
    reviewer: async (i, tools, c) => { toolsets.push(h.host.registered().get(i.node.id)); return passReview(i, tools, c); },
  });
  const r = await runGraphTask(h.input);
  expect(r.status).toBe('done');
  const a = byKey(r.taskId, 'a');
  expect(a).toMatchObject({ kind: 'work', status: 'done', vendor: 'claude' });
  expect(fs.readFileSync(path.join(repo.dir, 'a.txt'), 'utf8')).toBe('a\n'); // merged all the way into the target
  const [R, ...more] = reviewNodes(r.taskId);
  expect(more).toEqual([]);
  expect(R).toMatchObject({ parentId: a.id, key: 'a-review', role: 'reviewer', vendor: 'codex', model: 'gpt-route', cwd: a.cwd,
    readOnly: true, status: 'done', branch: null });
  expect(listEdges(db, r.taskId)).toContainEqual({ from: a.id, to: R!.id, kind: 'review' });
  const call = h.exec.calls.find((c) => c.node.id === R!.id)!;
  expect(call).toMatchObject({ allowCommands: a.doneCommands, autonomy: 'edits', noSubagents: true, resume: false });
  // A Codex reviewer gets the memory core block in front of its first prompt.
  expect(call.prompt.startsWith('[from: kernel]\nYou review')).toBe(false);
  expect(call.prompt).toContain('\n\n[from: kernel]\nYou review the finished work of another node of this task, node "a"');
  expect(toolsets).toEqual(['reviewer']);
  expect(h.host.registered().has(R!.id)).toBe(false);
  expect(listReviews(db, { taskId: r.taskId })).toMatchObject([{ reviewedNodeId: a.id, reviewNodeId: R!.id, round: 1, outcome: 'pass',
    authorVendor: 'claude', authorModel: 'opus-test', reviewerVendor: 'codex', reviewerModel: 'gpt-route' }]);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain('Review: passed (another vendor, 1 round)');
  expect(h.notices.filter((n) => n.includes('not reviewed'))).toEqual([]);
  expect(getTask(db, r.taskId)!.reviewEnabled).toBe(true);
  expect(computeGraphMetricsForTask(db, r.taskId)!.review).toMatchObject({ enabled: true, rounds: 1, flagged: 0, errors: 0,
    pairs: [{ author: 'claude:opus-test', reviewer: 'codex:gpt-route', firstRounds: 1, flagged: 0 }] });
}, T);

test('--no-review and roles with review off skip it', async () => {
  const wakes: string[] = [];
  const h1 = harness({ master: planThenFinish({ nodes: [spec('a')] }, wakes) }, { review: false });
  const r1 = await runGraphTask(h1.input);
  expect(r1.status).toBe('done');
  expect(reviewNodes(r1.taskId)).toEqual([]);
  expect(h1.exec.calls.some((c) => c.node.kind === 'review')).toBe(false);
  expect(wakes[0]).toBeDefined();
  expect(wakes[0]).not.toContain('Review:');
  expect(getTask(db, r1.taskId)!.reviewEnabled).toBe(false);
  expect(computeGraphMetricsForTask(db, r1.taskId)!.review).toEqual({ enabled: false, rounds: 0, flagged: 0, errors: 0, pairs: [] });

  // Review is on for the run, but b's role turns it off and c is read-only.
  saveRole(db, { ...BUILTIN_ROLES[0]!, name: 'quick-dev', title: 'Quick', review: { enabled: false, vendor: 'other', role: 'reviewer' } });
  const wakes2: string[] = [];
  const h2 = harness({ master: planThenFinish({ nodes: [spec('b', { role: 'quick-dev' }), spec('c', { readOnly: true, doneCommands: [] })] }, wakes2) });
  const r2 = await runGraphTask(h2.input);
  expect(r2.status).toBe('done');
  expect(reviewNodes(r2.taskId)).toEqual([]);
  expect(h2.exec.calls.some((c) => c.node.kind === 'review')).toBe(false);
  expect(wakes2.join('\n')).not.toContain('Review:');
  expect(getTask(db, r2.taskId)!.reviewEnabled).toBe(true);
  expect(computeGraphMetricsForTask(db, r2.taskId)!.review).toEqual({ enabled: true, rounds: 0, flagged: 0, errors: 0, pairs: [] });
}, T);

test('a single-vendor task reviews with the same vendor', async () => {
  // The route of the review role names a vendor the task does not use: its model is not taken.
  setRoute(db, { role: 'reviewer', vendor: 'codex', model: 'gpt-route' }, catalogWith(['gpt-route']));
  // A role that names an unavailable review vendor falls back too, with one notice for the role.
  saveRole(db, { ...BUILTIN_ROLES[0]!, name: 'solo-dev', title: 'Solo', writablePaths: ['*.txt'],
    review: { enabled: true, vendor: 'codex', role: 'reviewer' } });
  const wakes: string[] = [];
  const h = harness({ master: planThenFinish({ nodes: [spec('x', { role: 'solo-dev' }), spec('y', { role: 'solo-dev' })] }, wakes) },
    { vendors: ['claude'], models: { claude: 'opus-test' } });
  const r = await runGraphTask(h.input);
  expect(r.status).toBe('done');
  const rs = reviewNodes(r.taskId);
  expect(rs.map((n) => [n.key, n.vendor, n.model, n.status])).toEqual([
    ['x-review', 'claude', 'opus-test', 'done'], ['y-review', 'claude', 'opus-test', 'done']]);
  // Each review is its own session, apart from the reviewed node's.
  expect(rs.map((n) => n.sessionId)).toEqual(['s-x-review', 's-y-review']);
  const call = h.exec.calls.find((c) => c.node.id === rs[0]!.id)!;
  expect(call.prompt.startsWith('[from: kernel]\nYou review the finished work')).toBe(true); // Claude reads the core block from its file
  expect(call.systemPromptFile).toBeTruthy();
  // The reviewer is told what the reviewed node may change: its own role's paths, not the reviewer role's.
  expect(call.prompt).toContain('## Files the node may change\n`*.txt`');
  expect(wakes.join('\n')).toContain('Review: passed (same vendor, 1 round)');
  expect(h.notices.filter((n) => n.includes('review vendor'))).toEqual([
    'the review vendor of role "solo-dev" is codex, which this task does not use; its nodes are reviewed on claude instead']);
  expect(listReviews(db, { taskId: r.taskId }).map((x) => [x.authorVendor, x.reviewerVendor])).toEqual([['claude', 'claude'], ['claude', 'claude']]);
}, T);

test('review nodes do not take a parallel slot or hold up task_finish', async () => {
  let taskId = '';
  let cStartedDuringReview = false;
  let finished: ToolReply | undefined;
  const wakes: string[] = [];
  const reviewRunning = (key: string): boolean => listNodes(db, taskId).some((n) => n.key === key && n.status === 'running');
  const h = harness({
    master: async (i, tools) => {
      taskId = i.node.taskId;
      if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('a'), spec('b'), spec('c')] });
      else if (isWake(i.prompt)) {
        wakes.push(i.prompt);
        finished = await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'finished' });
      }
      return {};
    },
    // b finishes only once a's review runs, so c's start is decided while it does.
    child: async (i, tools, c) => {
      if (i.node.key === 'b') await until(() => reviewRunning('a-review'), 15_000);
      return writeOwnFile(i, tools, c);
    },
    reviewer: async (i, tools, c) => {
      if (i.node.key !== 'a-review') return passReview(i, tools, c);
      // With maxParallel 2, a (whose review this is) holds one slot; c gets the other once b is merged.
      cStartedDuringReview = await reached(() => listNodes(db, taskId).some((n) => n.key === 'c' && n.status !== 'queued'), 15_000);
      throw new Error('reviewer crashed');
    },
  }, { limits: { maxParallel: 2 } });
  const r = await runGraphTask(h.input);
  expect(cStartedDuringReview).toBe(true);
  expect(r.status).toBe('done');
  expect(finished).toMatchObject({ ok: true });
  expect(['a', 'b', 'c'].map((k) => byKey(r.taskId, k).status)).toEqual(['done', 'done', 'done']);
  // a's review node failed; it holds up neither the merge nor task_finish.
  expect(reviewNodes(r.taskId).map((n) => [n.key, n.status])).toEqual([['a-review', 'failed'], ['b-review', 'done'], ['c-review', 'done']]);
  expect(h.notices).toContain('Node a was not reviewed: the review failed: reviewer crashed');
  expect(wakes.join('\n')).toContain('Review: not completed (the review failed: reviewer crashed); the work was not reviewed');
}, T);

test('review nodes count against no plan limit', async () => {
  // At most 3 nodes: the master, a and b. a's review node is a fourth row that must not count.
  let added: ToolReply | undefined;
  let wakes = 0;
  const h = harness({
    master: async (i, tools) => {
      if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('a')] });
      else if (isWake(i.prompt) && ++wakes === 1) added = await tools.nodeAdd(i.node.id, { nodes: [spec('b')] });
      else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'finished' });
      return {};
    },
  }, { limits: { maxTotalNodes: 3 } });
  const r = await runGraphTask(h.input);
  expect(added).toMatchObject({ ok: true });
  expect(r.status).toBe('done');
  expect(reviewNodes(r.taskId).map((n) => n.key)).toEqual(['a-review', 'b-review']);
}, T);

test('pausing the reviewed node during its review pauses the review node', async () => {
  let taskId = '';
  let reviews = 0;
  let paused: Promise<ControlReply> | undefined;
  const h = harness({
    master: planThenFinish({ nodes: [spec('a')] }),
    reviewer: async (i, tools, control) => {
      taskId = i.node.taskId;
      if (++reviews === 1) {
        paused = control.pause(i.node.parentId!);
        return untilAborted(i.signal);
      }
      return passReview(i, tools, control);
    },
  });
  const run = runGraphTask(h.input);
  await until(() => taskId !== '' && byKey(taskId, 'a').status === 'paused' && byKey(taskId, 'a-review').status === 'paused', 20_000);
  expect(await paused).toEqual({ ok: true, text: 'Node a is paused.' });
  const R = byKey(taskId, 'a-review');
  expect(listReviews(db, { taskId })).toEqual([]); // the stopped round left no row
  // The paused review node is not the user's to resume, and it does not keep the task waiting once a goes on.
  expect(await h.control().resume(R.id)).toEqual({ ok: false, text: 'Act on the reviewed node instead.' });
  expect(await h.control().resume(byKey(taskId, 'a').id)).toEqual({ ok: true, text: 'Node a continues.' });
  const r = await run;
  expect(r.status).toBe('done');
  expect(reviewNodes(taskId).map((n) => [n.id, n.status])).toEqual([[R.id, 'done']]);
  expect(listReviews(db, { taskId })).toMatchObject([{ reviewNodeId: R.id, round: 1, outcome: 'pass' }]);
  expect(reviews).toBe(2);
}, T);

test('reverting a node whose review was paused ends its review node too', async () => {
  let taskId = '';
  const wakes: string[] = [];
  const h = harness({
    master: planThenFinish({ nodes: [spec('a')] }, wakes),
    reviewer: async (i, _tools, control) => {
      taskId = i.node.taskId;
      void control.pause(i.node.parentId!);
      return untilAborted(i.signal);
    },
  });
  const run = runGraphTask(h.input);
  await until(() => taskId !== '' && byKey(taskId, 'a').status === 'paused' && byKey(taskId, 'a-review').status === 'paused', 20_000);
  const a = byKey(taskId, 'a');
  expect(fs.existsSync(a.cwd)).toBe(true);
  expect(await h.control().revert(a.id)).toEqual({ ok: true, text: 'Node a is reverted: its worktree and branch are removed.' });
  const r = await run;
  expect(r.status).toBe('done');
  expect(byKey(taskId, 'a').status).toBe('canceled');
  expect(byKey(taskId, 'a-review')).toMatchObject({ status: 'canceled', error: 'the reviewed node ended' });
  expect(fs.existsSync(a.cwd)).toBe(false);
  expect(wakes.join('\n')).toContain('a: Title a [canceled]');
}, T);

test('the user cannot revert or rerun a review node', async () => {
  let during: ControlReply | undefined;
  const replies: Record<string, ControlReply> = {};
  const h = harness({
    master: planThenFinish({ nodes: [spec('a')] }, [], async (i, _tools, control) => {
      const R = byKey(i.node.taskId, 'a-review');
      replies.revert = await control.revert(R.id);
      replies.rerun = await control.rerun(R.id, { note: 'again' });
      replies.pause = await control.pause(R.id);
      replies.resume = await control.resume(R.id);
      replies.message = await control.message(R.id, 'one more thing');
      return {};
    }),
    reviewer: async (i, tools, control) => {
      during = await control.message(i.node.id, 'check the empty input too');
      return passReview(i, tools, control);
    },
  }, { interject: true });
  const r = await runGraphTask(h.input);
  expect(r.status).toBe('done');
  const R = byKey(r.taskId, 'a-review');
  expect(during).toEqual({ ok: true, text: 'Node a-review got your message during its current review.' });
  expect(h.interjected).toEqual([[R.id, '[from: user]\ncheck the empty input too']]);
  for (const k of ['revert', 'rerun', 'pause', 'resume']) expect(replies[k]).toEqual({ ok: false, text: 'Act on the reviewed node instead.' });
  expect(replies.message).toEqual({ ok: false, text: 'This review node takes messages only while it is reviewing.' });
  expect(reviewNodes(r.taskId)).toHaveLength(1);
  expect(R.status).toBe('done');
  expect(listNodes(db, r.taskId).filter((n) => n.key === 'a').map((n) => n.status)).toEqual(['done']);
}, T);

/** Commits `files` into the user's repository, so every node's worktree starts with them. */
function commitToRepo(files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(repo.dir, rel), text);
  execFileSync('git', ['add', '-A'], { cwd: repo.dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'test setup'], { cwd: repo.dir, stdio: 'ignore' });
}

test("a child whose attempts ran out on review flags wakes the parent with the reviewer's evidence", async () => {
  // The done check takes file names: without any it passes; `node check.cjs missing.txt` fails.
  commitToRepo({ 'check.cjs': "process.exit(process.argv.slice(2).every((f) => require('fs').existsSync(f)) ? 0 : 1);\n" });
  const wakes: string[] = [];
  let reviews = 0;
  const h = harness({
    master: planThenFinish({ nodes: [spec('a', { doneCommands: ['node check.cjs'] })] }, wakes, async (i, tools) => {
      await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'a failed' });
      return {};
    }),
    reviewer: async (i, tools) => {
      reviews++;
      await tools.reviewSubmit(i.node.id, { reasoning: 'missing.txt was never written', verdict: 'changes', findings: [{
        title: 'missing.txt is missing', detail: 'The goal asks for missing.txt.', severity: 'red', command: 'node check.cjs missing.txt' }] });
      return {};
    },
  }, { limits: { gateFixMax: 1 } });
  const r = await runGraphTask(h.input);
  expect(r.status).toBe('failed');
  expect(reviews).toBe(2); // the first review and one re-review: gateFixMax + 1
  expect(byKey(r.taskId, 'a')).toMatchObject({ status: 'failed', error: 'gate failed after 1 fix attempts' });
  expect(wakes).toHaveLength(1);
  const wake = wakes[0]!;
  expect(wake).toContain('Review: problems found (another vendor, 2 rounds) were not fixed within the fix attempts.\nWhat the node was last told to fix:\n');
  expect(wake).toContain('missing.txt is missing');
  expect(wake).toContain('$ node check.cjs missing.txt');
  expect(wake).toContain('Error: gate failed after 1 fix attempts');
}, T);

test('a child whose attempts ran out on the permission check wakes the parent with the policy evidence', async () => {
  saveRole(db, { ...BUILTIN_ROLES[0]!, name: 'docs-dev', title: 'Docs', writablePaths: ['docs/**'] });
  const wakes: string[] = [];
  const h = harness({
    master: planThenFinish({ nodes: [spec('a', { role: 'docs-dev' })] }, wakes, async (i, tools) => {
      await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'a failed' });
      return {};
    }),
  }, { review: false, limits: { gateFixMax: 1 } });
  const r = await runGraphTask(h.input);
  expect(r.status).toBe('failed');
  expect(byKey(r.taskId, 'a')).toMatchObject({ status: 'failed', error: 'gate failed after 1 fix attempts' });
  expect(wakes).toHaveLength(1);
  const wake = wakes[0]!;
  expect(wake).toContain("What the node was last told to fix:\nThe kernel's ownership and permission check failed:");
  expect(wake).toContain('- a.txt: your role "docs-dev" may only change files matching docs/**. Undo your change to it.');
  expect(wake).not.toContain('Review:');
}, T);

test('a review node left paused by an earlier stop ends once its reviewed node passes without it', async () => {
  saveRole(db, { ...BUILTIN_ROLES[0]!, name: 'dev', title: 'Dev' });
  let taskId = '';
  const wakes: string[] = [];
  const h = harness({
    master: planThenFinish({ nodes: [spec('a', { role: 'dev' })] }, wakes),
    reviewer: async (i, _tools, control) => {
      taskId = i.node.taskId;
      void control.pause(i.node.parentId!);
      return untilAborted(i.signal);
    },
  });
  const run = runGraphTask(h.input);
  await until(() => taskId !== '' && byKey(taskId, 'a').status === 'paused' && byKey(taskId, 'a-review').status === 'paused', 20_000);
  // The user turns review off for the role meanwhile: a goes on and passes without a review.
  saveRole(db, { ...BUILTIN_ROLES[0]!, name: 'dev', title: 'Dev', review: { enabled: false, vendor: 'other', role: 'reviewer' } });
  expect(await h.control().resume(byKey(taskId, 'a').id)).toMatchObject({ ok: true });
  const r = await run;
  expect(r.status).toBe('done');
  expect(byKey(taskId, 'a').status).toBe('done');
  expect(byKey(taskId, 'a-review')).toMatchObject({ status: 'canceled', error: 'the reviewed node ended' });
  expect(wakes.join('\n')).not.toContain('Review:');
}, T);

test('a rerun never repoints a dependency to a review node that shares its key', () => {
  const taskId = createTask(db, { title: 'T', description: 'd', repoPath: repo.dir, mode: 'graph' }).id;
  const mk = (key: string, parentId: string | null, extra: Record<string, unknown> = {}): NodeRecord =>
    createNode(db, { taskId, parentId, role: 'general-engineer', vendor: 'claude', model: null, brief: 'b', cwd: '', key, title: key,
      depth: parentId ? 1 : 0, ...extra } as never);
  const master = mk('master', null);
  const a = mk('a', master.id);
  const plain = mk('a-review', master.id); // a work node that happens to be called a-review
  const c = mk('c', master.id);
  addEdge(db, { taskId, from: c.id, to: plain.id, kind: 'depends_on' });
  // a's review node, made later, with the same key.
  const R = mk('a-review', a.id, { kind: 'review', role: 'reviewer', readOnly: true, depth: 2 });
  for (const s of ['approved', 'queued', 'running', 'failed'] as const) transitionNode(db, c.id, s, s === 'failed' ? { error: 'x' } : undefined);
  const ctx = { db, taskId, notice: () => {}, parents: new Parents() } as unknown as HandlerContext;
  const c2 = rerunChild(ctx, listNodes(db, taskId).find((n) => n.id === c.id)!, {
    vendor: 'claude', model: null, note: undefined, doneCommands: undefined, from: 'parent' }, false);
  const deps = listEdges(db, taskId).filter((e) => e.kind === 'depends_on' && e.from === c2.id).map((e) => e.to);
  expect(deps).toEqual([plain.id]);
  expect(deps).not.toContain(R.id);
});

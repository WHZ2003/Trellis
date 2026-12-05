import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { FALLBACK } from '../helpers/catalog.js';
import { headlessHuman, type HumanChannel } from '../../src/graph/human.js';
import type { TurnInput } from '../../src/graph/nodeRunner.js';
import { runGraphTask, type GraphRunInput } from '../../src/graph/orchestrator.js';
import type { PlanNodeSpec, PlanSpec } from '../../src/graph/plan.js';
import { DEFAULT_LIMITS, type GraphLimits } from '../../src/graph/scheduler.js';
import type { ToolHandlers, ToolReply } from '../../src/mcp/toolServer.js';
import { openDb, type Db } from '../../src/store/db.js';
import { countMetrics, getNode, getTask, listEdges, listNodes } from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo } from '../helpers/gitRepo.js';
import { getCard } from '../../src/registry/store.js';
import { saveRole, setRoute, getRole } from '../../src/roles/store.js';
import { memoryToolHost, scriptedExecutor, type ScriptResult } from '../helpers/graphHarness.js';

const T = 30_000;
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

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const gitBranches = (dir: string, pattern: string): string[] =>
  git(dir, 'branch', '--list', pattern, '--format=%(refname:short)').split('\n').filter((b) => b !== '');
/** Gate command: exits 0 when every file exists in the node's worktree. */
const exists = (...files: string[]): string =>
  `node -e "process.exit(${files.map((f) => `require('fs').existsSync('${f}')`).join('&&')}?0:1)"`;
const spec = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec => ({
  key, title: `Title ${key}`, goal: `Goal of ${key}`, deliverables: `${key}.txt`, doneCommands: [exists(`${key}.txt`)], ...over,
});
const isPlanning = (p: string): boolean => p.startsWith('[from: kernel]\nYou are the master agent');
const isWake = (p: string): boolean => p.startsWith('[from: kernel]\nChild nodes have finished');
const untilAborted = (s: AbortSignal): Promise<ScriptResult> => new Promise((resolve) => {
  const done = (): void => resolve({ ok: false, canceled: true, exitCode: null });
  if (s.aborted) done(); else s.addEventListener('abort', done, { once: true });
});
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const writeOwnFile = async (i: TurnInput): Promise<ScriptResult> =>
  ({ writes: { [`${i.node.key}.txt`]: `${i.node.key}\n` }, finalText: `wrote ${i.node.key}.txt` });

type MasterScript = (i: TurnInput, tools: ToolHandlers) => Promise<ScriptResult>;
type ChildScript = (i: TurnInput) => Promise<ScriptResult>;

/** Master that submits `plan` when asked to plan and finishes with `outcome` when woken. */
const planThenFinish = (plan: PlanSpec, outcome: 'done' | 'failed' = 'done'): MasterScript => async (i, tools) => {
  if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, plan);
  else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome, summary: `finished ${outcome}` });
  return {};
};

function harness(master: MasterScript, child: ChildScript,
  over: Partial<Omit<GraphRunInput, 'limits'>> & { limits?: Partial<GraphLimits> } = {}) {
  const host = memoryToolHost();
  const exec = scriptedExecutor((i) => (i.node.key === 'master' ? master(i, host.handlers()) : child(i)));
  const { limits, ...rest } = over;
  const input: GraphRunInput = {
    db, repoPath: repo.dir, dataDir, taskTitle: 'Demo task', taskText: 'Build the demo.', masterVendor: 'claude',
    vendors: ['claude', 'codex'], models: {}, efforts: {}, catalog: FALLBACK, autonomy: 'edits', review: false, exec, startTools: host.start, human: headlessHuman(),
    limits: { ...DEFAULT_LIMITS, gateFixMax: 0, checkTimeoutMs: 20_000, ...limits },
    turnTimeoutMs: 20_000, taskTimeoutMs: 60_000, signal: new AbortController().signal, ...rest,
  };
  return {
    host, exec, input,
    masterCalls: () => exec.calls.filter((c) => c.node.key === 'master'),
    childCalls: (key: string) => exec.calls.filter((c) => c.node.key === key),
  };
}

const statuses = (taskId: string): [string | null, string][] => listNodes(db, taskId).map((n) => [n.key, n.status]);

test('happy path: plan, two dependent children, one barrier wake, finish, merged into main', async () => {
  const plan: PlanSpec = {
    nodes: [spec('alpha'), spec('beta', { dependsOn: ['alpha'], doneCommands: [exists('alpha.txt', 'beta.txt')] })],
  };
  const replies: ToolReply[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) replies.push(await tools.planSubmit(i.node.id, plan));
    else if (isWake(i.prompt)) replies.push(await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'alpha and beta are in' }));
    return {};
  }, writeOwnFile);

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true, keptWorktrees: false, summary: 'alpha and beta are in' });
  expect(replies.map((x) => x.ok)).toEqual([true, true]);
  expect(fs.existsSync(path.join(repo.dir, 'alpha.txt')) && fs.existsSync(path.join(repo.dir, 'beta.txt'))).toBe(true);
  expect(git(repo.dir, 'log', '-1', '--format=%s')).toBe('trellis: Demo task');

  const master = h.masterCalls();
  expect(master).toHaveLength(2); // barrier: one wake for both children
  expect(master[0]).toMatchObject({
    resume: false, autonomy: 'edits', allowCommands: [], noSubagents: false, mcp: { url: `memory://${r.masterNodeId}` },
  });
  expect(master[0]!.prompt.startsWith('[from: kernel]\n')).toBe(true);
  expect(master[0]!.prompt).toContain('[from: user]\nBuild the demo.');
  const wake = master[1]!;
  expect(wake.resume).toBe(true);
  expect(wake.prompt.startsWith('[from: kernel]\n')).toBe(true);
  expect(wake.prompt).toContain('### alpha: Title alpha [done]');
  expect(wake.prompt).toContain('### beta: Title beta [done]');
  expect(wake.prompt).toContain('wrote beta.txt');

  const beta = h.childCalls('beta');
  expect(beta).toHaveLength(1);
  expect(beta[0]).toMatchObject({ resume: false, autonomy: 'edits', noSubagents: true, mcp: { url: `memory://${beta[0]!.node.id}` } });
  expect(beta[0]!.prompt.startsWith('[from: parent]\n')).toBe(true);

  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['alpha', 'done'], ['beta', 'done']]);
  expect(getNode(db, h.childCalls('alpha')[0]!.node.id)!.summary).toBe('wrote alpha.txt');
  expect(getNode(db, r.masterNodeId)!.summary).toBe('alpha and beta are in');
  expect(getTask(db, r.taskId)).toMatchObject({ status: 'done', mode: 'graph', targetBranch: 'main', baseCommit: repo.head });
  expect(gitBranches(repo.dir, 'trellis/*')).toEqual([]);
  expect(git(repo.dir, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
  expect(countMetrics(db, r.taskId)).toMatchObject({ auto_approval: 2, kernel_nudge: 0 }); // plan + final_merge
  expect(h.host.registered().size).toBe(0);
  expect(h.host.closed()).toBe(true);
}, T);

test('never runs more than maxParallel children at once', async () => {
  let active = 0;
  let peak = 0;
  const h = harness(planThenFinish({ nodes: [spec('one'), spec('two'), spec('three')] }), async (i) => {
    active++;
    peak = Math.max(peak, active);
    // Wait (bounded) until a second child runs alongside, then keep both slots busy for much longer than one node
    // start takes (~150 ms: commit lookup + worktree), so a third start beyond the cap would be observed.
    for (const until = Date.now() + 3000; peak < 2 && Date.now() < until;) await sleep(20);
    await sleep(500);
    active--;
    return writeOwnFile(i);
  }, { limits: { maxParallel: 2 } });

  const r = await runGraphTask(h.input);

  expect(r.status).toBe('done');
  expect(peak).toBe(2);
  expect(['one', 'two', 'three'].every((k) => fs.existsSync(path.join(repo.dir, `${k}.txt`)))).toBe(true);
}, T);

test('a child that fails its gate wakes the master with the evidence; finishing as failed leaves main untouched', async () => {
  let wakePrompt = '';
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt)) {
      wakePrompt = i.prompt;
      await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'alpha could not pass its checks' });
    }
    return {};
  }, async () => ({ finalText: 'I tried' }), { limits: { gateFixMax: 1 } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({
    status: 'failed', error: 'master reported failure', summary: 'alpha could not pass its checks',
    mergedToTarget: false, keptWorktrees: true,
  });
  expect(git(repo.dir, 'rev-parse', 'main')).toBe(repo.head);
  expect(h.childCalls('alpha')).toHaveLength(2); // first try + one in-place fix
  expect(wakePrompt).toContain('### alpha: Title alpha [failed]');
  expect(wakePrompt).toContain('Done check failed');
  expect(wakePrompt).toContain("existsSync('alpha.txt')");
  expect(wakePrompt).toContain('Error: gate failed after 1 fix attempts');
  const alpha = getNode(db, h.childCalls('alpha')[0]!.node.id)!;
  expect(alpha).toMatchObject({ status: 'failed', error: 'gate failed after 1 fix attempts' });
  expect(getNode(db, r.masterNodeId)).toMatchObject({ status: 'failed', error: 'master reported failure', summary: 'alpha could not pass its checks' });
  expect(getTask(db, r.taskId)).toMatchObject({ status: 'failed', error: 'master reported failure' });
  expect(fs.existsSync(alpha.cwd) && fs.existsSync(getNode(db, r.masterNodeId)!.cwd)).toBe(true);
  expect(gitBranches(repo.dir, 'trellis/*')).toHaveLength(2);
  expect(countMetrics(db, r.taskId).gate_fail).toBe(2);
}, T);

test('barrier: a child that fails while another is being merged is reported in the same single wake', async () => {
  const wakes: string[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha'), spec('beta')] });
    else if (isWake(i.prompt)) {
      wakes.push(i.prompt);
      await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'beta broke' });
    }
    return {};
  }, async (i) => {
    if (i.node.key === 'alpha') return writeOwnFile(i);
    // The loop releases alpha's endpoint when it processes alpha's event, right before merging alpha (many git
    // calls). beta fails at that moment, so the runner writes beta's `failed` status while the loop is still busy
    // with alpha and has not processed beta's event yet.
    const alphaId = listNodes(db, i.node.taskId).find((n) => n.key === 'alpha')!.id;
    for (const until = Date.now() + 10_000; h.host.registered().has(alphaId) && Date.now() < until;) await sleep(5);
    return { ok: false, error: 'beta broke', exitCode: 1 };
  });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'failed', error: 'master reported failure' });
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain('### alpha: Title alpha [done]');
  expect(wakes[0]).toContain('### beta: Title beta [failed]');
  expect(wakes[0]).toContain('Error: beta broke');
  expect(h.masterCalls()).toHaveLength(2);
  expect(countMetrics(db, r.taskId).kernel_nudge).toBe(0);
}, T);

test('a refused plan creates nothing and the same plan can be resubmitted', async () => {
  const asked: string[] = [];
  let refusals = 0;
  const human: HumanChannel = {
    headless: false,
    ask: async () => 'unused',
    approve: async (_ctx, kind) => {
      asked.push(kind);
      return true;
    },
    reviewPlan: async (_ctx, plan) => {
      asked.push('plan');
      return refusals++ === 0 ? { decision: 'revise', feedback: 'Not like this.' } : { decision: 'approve', plan };
    },
  };
  const plan: PlanSpec = { nodes: [spec('alpha')] };
  const replies: ToolReply[] = [];
  let refusal = '';
  let afterRefusal: { keys: (string | null)[]; edges: number } | undefined;
  // R9: with a person reviewing, plan_submit replies at once and the decision comes as the master's next turn.
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) replies.push(await tools.planSubmit(i.node.id, plan));
    else if (i.prompt.startsWith('[from: kernel]\nThe user reviewed your plan and asked you to revise it')) {
      refusal = i.prompt;
      afterRefusal = { keys: listNodes(db, i.node.taskId).map((n) => n.key), edges: listEdges(db, i.node.taskId).length };
      replies.push(await tools.planSubmit(i.node.id, plan));
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile, { human });

  const r = await runGraphTask(h.input);

  expect(replies.map((x) => x.ok)).toEqual([true, true]);
  expect(refusal).toContain('[from: user]\nNot like this.');
  expect(afterRefusal).toEqual({ keys: ['master'], edges: 0 });
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['alpha', 'done']]);
  expect(asked).toEqual(['plan', 'plan', 'final_merge']);
  expect(countMetrics(db, r.taskId).auto_approval).toBe(0); // a person answered: nothing automatic to record
}, T);

test('a child that commits its own work still has it merged into the target', async () => {
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i) => {
    fs.writeFileSync(path.join(i.node.cwd, 'alpha.txt'), 'alpha\n');
    git(i.node.cwd, 'add', 'alpha.txt');
    git(i.node.cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'agent committed alpha');
    return { finalText: 'committed it myself' };
  });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(fs.existsSync(path.join(repo.dir, 'alpha.txt'))).toBe(true);
  expect(git(repo.dir, 'log', '--format=%s', 'main')).toContain('agent committed alpha');
  const alpha = listNodes(db, r.taskId).find((n) => n.key === 'alpha')!;
  expect(alpha).toMatchObject({ status: 'done', summary: 'committed it myself' });
}, T);

test('task_finish done is refused while a child is not done', async () => {
  let refused: ToolReply | undefined;
  let accepted: ToolReply | undefined;
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('good'), spec('bad')] });
    else if (isWake(i.prompt)) {
      refused = await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'all done' });
      accepted = await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'bad did not make it' });
    }
    return {};
  }, async (i) => (i.node.key === 'good' ? writeOwnFile(i) : {}));

  const r = await runGraphTask(h.input);

  expect(refused?.ok).toBe(false);
  expect(refused!.text).toContain('bad');
  expect(refused!.text).not.toContain('good');
  expect(accepted?.ok).toBe(true);
  expect(r).toMatchObject({ status: 'failed', error: 'master reported failure', summary: 'bad did not make it' });
}, T);

test('a master that never submits a plan is nudged twice, then the task fails', async () => {
  const h = harness(async () => ({}), async () => ({}));

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'failed', error: 'master produced no plan', mergedToTarget: false });
  expect(getTask(db, r.taskId)?.mergedToTarget).toBe(false); // the outcome is recorded for the web service
  expect(countMetrics(db, r.taskId).kernel_nudge).toBe(2);
  const calls = h.masterCalls();
  expect(calls).toHaveLength(3);
  for (const c of calls.slice(1)) {
    expect(c.prompt.startsWith('[from: kernel]\n')).toBe(true);
    expect(c.prompt).toContain('plan_submit');
    expect(c.resume).toBe(true);
  }
  expect(getNode(db, r.masterNodeId)).toMatchObject({ status: 'failed', error: 'master produced no plan' });
  expect(getTask(db, r.taskId)).toMatchObject({ status: 'failed', error: 'master produced no plan' });
}, T);

test('an invalid plan gets readable errors back and can be resubmitted in the same turn', async () => {
  const replies: ToolReply[] = [];
  const invalid: PlanSpec = {
    nodes: [spec('alpha', { dependsOn: ['beta'] }), spec('beta', { dependsOn: ['alpha'], doneCommands: [] }), spec('master')],
  };
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      replies.push(await tools.planSubmit(i.node.id, invalid));
      replies.push(await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] }));
      replies.push(await tools.planSubmit(i.node.id, { nodes: [spec('gamma')] }));
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile);

  const r = await runGraphTask(h.input);

  expect(replies[0]!.ok).toBe(false);
  expect(replies[0]!.text).toContain('call plan_submit again');
  expect(replies[0]!.text).toContain('cycle');
  expect(replies[0]!.text).toContain('Node "beta" writes code, so it needs at least one command in doneCommands');
  expect(replies[0]!.text).toContain('Node key "master" already exists');
  expect(replies[1]!.ok).toBe(true);
  expect(replies[2]).toEqual({ ok: false, text: 'a plan was already accepted; use node_add' });
  expect(r.status).toBe('done');
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['alpha', 'done']]);
  expect(h.masterCalls()).toHaveLength(2);
  expect(countMetrics(db, r.taskId).kernel_nudge).toBe(0);
}, T);

test('two children editing the same file: the second merge is aborted cleanly', async () => {
  let wakePrompt = '';
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      await tools.planSubmit(i.node.id, {
        nodes: [spec('left', { doneCommands: [exists('shared.txt')] }), spec('right', { doneCommands: [exists('shared.txt')] })],
      });
    } else if (isWake(i.prompt)) {
      wakePrompt = i.prompt;
      await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'conflict' });
    }
    return {};
  }, async (i) => ({ writes: { 'shared.txt': `from ${i.node.key}\n` } }));

  const r = await runGraphTask(h.input);

  expect(r.status).toBe('failed');
  const kids = listNodes(db, r.taskId).filter((n) => n.key !== 'master');
  expect(kids.map((k) => k.status).sort()).toEqual(['done', 'failed']);
  const winner = kids.find((k) => k.status === 'done')!;
  const loser = kids.find((k) => k.status === 'failed')!;
  expect(loser.error!.startsWith('merge conflict')).toBe(true);
  expect(loser.error).toContain('shared.txt');
  const master = getNode(db, r.masterNodeId)!;
  expect(git(master.cwd, 'status', '--porcelain')).toBe('');
  expect(fs.readFileSync(path.join(master.cwd, 'shared.txt'), 'utf8')).toBe(`from ${winner.key}\n`);
  expect(countMetrics(db, r.taskId).merge_conflict).toBe(1);
  expect(wakePrompt).toContain(`### ${loser.key}: Title ${loser.key} [failed]`);
  expect(wakePrompt).toContain('Error: merge conflict');
  expect(git(repo.dir, 'rev-parse', 'main')).toBe(repo.head);
}, T);

test('abort mid-run cancels every unfinished node and leaves main untouched', async () => {
  const ac = new AbortController();
  const h = harness(planThenFinish({ nodes: [spec('alpha'), spec('beta', { dependsOn: ['alpha'] })] }), async (i) => {
    setTimeout(() => ac.abort(), 50);
    return untilAborted(i.signal);
  }, { signal: ac.signal });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'canceled', mergedToTarget: false, keptWorktrees: true });
  expect(r.error).toBeUndefined();
  expect(statuses(r.taskId)).toEqual([['master', 'canceled'], ['alpha', 'canceled'], ['beta', 'canceled']]);
  expect(getTask(db, r.taskId)!.status).toBe('canceled');
  expect(h.childCalls('beta')).toHaveLength(0);
  expect(git(repo.dir, 'rev-parse', 'main')).toBe(repo.head);
  expect(git(repo.dir, 'status', '--porcelain')).toBe('');
  expect(gitBranches(repo.dir, 'trellis/*')).toHaveLength(2); // master + alpha kept for inspection
  expect(fs.existsSync(getNode(db, h.childCalls('alpha')[0]!.node.id)!.cwd)).toBe(true);
}, T);

test('task timeout fails the task and cancels running nodes', async () => {
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i) => untilAborted(i.signal), { taskTimeoutMs: 2000 });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'failed', error: 'task timed out', mergedToTarget: false, keptWorktrees: true });
  expect(h.childCalls('alpha')).toHaveLength(1);
  expect(statuses(r.taskId)).toEqual([['master', 'canceled'], ['alpha', 'canceled']]);
  expect(getTask(db, r.taskId)).toMatchObject({ status: 'failed', error: 'task timed out' });
  expect(git(repo.dir, 'rev-parse', 'main')).toBe(repo.head);
}, T);

test('a dirty repo is refused before anything is created', async () => {
  fs.writeFileSync(path.join(repo.dir, 'README.md'), 'changed\n');
  const h = harness(async () => ({}), async () => ({}));

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'failed', taskId: '', masterNodeId: '', mergedToTarget: false, keptWorktrees: false });
  expect(r.error).toContain('uncommitted changes');
  expect((db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(0);
  expect(gitBranches(repo.dir, 'trellis/*')).toEqual([]);
  expect(h.exec.calls).toHaveLength(0);
  expect(fs.existsSync(path.join(dataDir, 'wt'))).toBe(false);
}, T);

test('a read-only child is not merged and its worktree is removed when it is done', async () => {
  let scoutGoneAtWake: boolean | undefined;
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('scout', { readOnly: true, doneCommands: [] })] });
    else if (isWake(i.prompt)) {
      scoutGoneAtWake = !fs.existsSync(listNodes(db, i.node.taskId).find((n) => n.key === 'scout')!.cwd);
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'scouted' });
    }
    return {};
  }, async () => ({ writes: { 'notes.txt': 'scratch' }, finalText: 'found things' }));

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(h.childCalls('scout')[0]!.autonomy).toBe('read');
  expect(scoutGoneAtWake).toBe(true);
  const scout = listNodes(db, r.taskId).find((n) => n.key === 'scout')!;
  expect(scout).toMatchObject({ status: 'done', branch: null, summary: 'found things' });
  expect(fs.existsSync(path.join(repo.dir, 'notes.txt'))).toBe(false);
  expect(gitBranches(repo.dir, 'trellis/*')).toEqual([]);
}, T);

test('an idle master is nudged to finish, then the task fails', async () => {
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    return {};
  }, writeOwnFile, { limits: { finishNudges: 1 } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'failed', error: 'master did not finish' });
  const calls = h.masterCalls();
  expect(calls).toHaveLength(3); // plan, wake, one finish nudge
  expect(calls[2]!.prompt.startsWith('[from: kernel]\n')).toBe(true);
  expect(calls[2]!.prompt).toContain('task_finish');
  expect(countMetrics(db, r.taskId).kernel_nudge).toBe(1);
  expect(git(repo.dir, 'rev-parse', 'main')).toBe(repo.head);
}, T);

test('the master is stopped after maxMasterRounds', async () => {
  const h = harness(async () => ({}), async () => ({}), { limits: { maxMasterRounds: 2, planNudges: 5 } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'failed', error: 'master exceeded 2 rounds' });
  expect(h.masterCalls()).toHaveLength(2);
}, T);

test('a failed master turn fails the task', async () => {
  const h = harness(async () => ({ ok: false, error: 'boom', exitCode: 1 }), async () => ({}));

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'failed', error: 'master turn failed: boom', mergedToTarget: false });
  expect(getNode(db, r.masterNodeId)).toMatchObject({ status: 'failed', error: 'master turn failed: boom' });
}, T);

test('build artefacts are neither committed nor merged into the target; the master and the user are told', async () => {
  const notices: string[] = [];
  let wakePrompt = '';
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt)) {
      wakePrompt = i.prompt;
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'alpha is in' });
    }
    return {};
  }, async () => ({
    writes: { 'alpha.txt': 'alpha\n', '__pycache__/alpha.cpython-312.pyc': 'x', 'node_modules/dep/index.js': 'x' },
    finalText: 'wrote alpha.txt',
  }), { onNotice: (t) => notices.push(t) });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(git(repo.dir, 'ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual(['README.md', 'alpha.txt']);
  expect(fs.existsSync(path.join(repo.dir, 'node_modules'))).toBe(false);
  expect(wakePrompt).toContain('The kernel did not commit these build artefacts: __pycache__/, node_modules/');
  expect(notices).toContain('Trellis did not commit build artefacts of node alpha: __pycache__/, node_modules/');
}, T);

test('internal commits and merges skip the user\'s hooks; a hook refusing the final merge leaves main clean', async () => {
  for (const name of ['pre-commit', 'pre-merge-commit']) {
    const hook = path.join(repo.dir, '.git', 'hooks', name);
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, `#!/bin/sh\necho "${name} hook refused" >&2\nexit 1\n`, { mode: 0o755 });
  }
  const notices: string[] = [];
  const h = harness(planThenFinish({ nodes: [spec('alpha'), spec('beta')] }), writeOwnFile, { onNotice: (t) => notices.push(t) });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: false, keptWorktrees: true });
  expect(getTask(db, r.taskId)?.mergedToTarget).toBe(false);
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['alpha', 'done'], ['beta', 'done']]);
  const masterBranch = getNode(db, r.masterNodeId)!.branch!;
  expect(git(repo.dir, 'ls-tree', '--name-only', masterBranch).split('\n')).toEqual(['README.md', 'alpha.txt', 'beta.txt']);
  expect(git(repo.dir, 'rev-parse', 'main')).toBe(repo.head);
  expect(git(repo.dir, 'status', '--porcelain')).toBe('');
  expect(() => git(repo.dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).toThrow();
  expect(notices.some((n) => n.includes('pre-merge-commit hook refused') && n.includes(`git merge ${masterBranch}`))).toBe(true);
}, T);

test('a target branch that moved during the run is not merged; the user gets the manual merge command', async () => {
  const notices: string[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt)) {
      fs.writeFileSync(path.join(repo.dir, 'user.txt'), 'mine\n');
      git(repo.dir, 'add', 'user.txt');
      git(repo.dir, 'commit', '-m', 'user work');
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'done' });
    }
    return {};
  }, writeOwnFile, { onNotice: (t) => notices.push(t) });

  const r = await runGraphTask(h.input);
  const userHead = git(repo.dir, 'rev-parse', 'main');

  expect(r).toMatchObject({ status: 'done', mergedToTarget: false, keptWorktrees: true });
  expect(userHead).not.toBe(repo.head);
  expect(git(repo.dir, 'log', '-1', '--format=%s')).toBe('user work');
  expect(fs.existsSync(path.join(repo.dir, 'alpha.txt'))).toBe(false);
  const masterBranch = getNode(db, r.masterNodeId)!.branch!;
  expect(gitBranches(repo.dir, 'trellis/*')).toContain(masterBranch);
  expect(notices.some((n) => n.includes(`git merge ${masterBranch}`))).toBe(true);
  expect(getTask(db, r.taskId)!.status).toBe('done');
  expect(getNode(db, r.masterNodeId)!.status).toBe('done');
}, T);

test('a setup failure before the registry exists still concludes the task as failed', async () => {
  const dead = openDb(path.join(dataDir, 'dead.db'));
  dead.close(); // createTask, the first step of setup, throws
  const h = harness(async () => ({}), async () => ({}), { db: dead });
  const r = await runGraphTask(h.input);
  expect(r.status).toBe('failed');
  expect(r.error).toMatch(/internal error/);
});

test('a setup failure after the registry exists concludes the task as failed and releases it', async () => {
  const h = harness(async () => ({}), async () => ({}), { startTools: async () => { throw new Error('no tools'); } });
  const r = await runGraphTask(h.input);
  expect(r.status).toBe('failed');
  expect(r.error).toBe('internal error: no tools');
});

test("the master runs on the 主控 card's route and plans by its description", async () => {
  setRoute(db, { role: 'orchestrator', vendor: 'claude', model: 'opus', effort: 'high' }, FALLBACK);
  const card = getRole(db, 'orchestrator')!;
  saveRole(db, { ...card, description: 'Use two levels.' });
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), writeOwnFile);
  const r = await runGraphTask(h.input);
  expect(r.status).toBe('done');
  expect(getNode(db, r.masterNodeId)).toMatchObject({ role: 'orchestrator', model: 'opus', effort: 'high' });
  const first = h.masterCalls()[0]!.prompt;
  expect(first).toContain('Use two levels.');
  expect(first).not.toMatch(/^- orchestrator:/m);
  expect(getCard(db, r.masterNodeId)!.skills.find((k) => k.id === 'role:orchestrator')).toMatchObject({ name: '主控', description: 'Use two levels.' });
}, T);

test("a card effort the master's model does not support becomes the default, with a notice on the master", async () => {
  const catalog = structuredClone(FALLBACK);
  catalog.claude.models.find((m) => m.value === 'haiku')!.efforts = ['low', 'medium', 'high'];
  setRoute(db, { role: 'orchestrator', vendor: 'claude', model: null, effort: 'max' }, catalog);
  const notices: { text: string; masterNodeId: string }[] = [];
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), writeOwnFile,
    { catalog, masterModel: 'haiku', onNotice: (text, at) => notices.push({ text, masterNodeId: at.masterNodeId }) });
  const r = await runGraphTask(h.input);
  expect(getNode(db, r.masterNodeId)).toMatchObject({ model: 'haiku', effort: null });
  const n = notices.find((x) => x.text.includes('"max"'));
  expect(n).toBeDefined();
  expect(n!.masterNodeId).toBe(r.masterNodeId);
}, T);

test("a 主控 card route on another vendor than the master's is ignored with a notice on the master", async () => {
  setRoute(db, { role: 'orchestrator', vendor: 'codex', model: null, effort: null }, FALLBACK);
  const notices: { text: string; masterNodeId: string }[] = [];
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), writeOwnFile,
    { onNotice: (text, at) => notices.push({ text, masterNodeId: at.masterNodeId }) });
  const r = await runGraphTask(h.input);
  expect(getNode(db, r.masterNodeId)).toMatchObject({ vendor: 'claude' });
  const n = notices.filter((x) => x.text.includes('orchestrator') && x.text.includes('codex'));
  expect(n).toHaveLength(1);
  expect(n[0]!.masterNodeId).toBe(r.masterNodeId);
}, T);

test("a 主控 card route on the master's vendor gives no ignored-route notice", async () => {
  setRoute(db, { role: 'orchestrator', vendor: 'claude', model: null, effort: null }, FALLBACK);
  const notices: string[] = [];
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), writeOwnFile, { onNotice: (text) => notices.push(text) });
  await runGraphTask(h.input);
  expect(notices.filter((t) => t.includes('orchestrator'))).toEqual([]);
}, T);

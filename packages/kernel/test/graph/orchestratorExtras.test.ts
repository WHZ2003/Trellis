import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { FALLBACK } from '../helpers/catalog.js';
import type { GraphControl } from '../../src/graph/control.js';
import { headlessHuman, type ApprovalKind, type HumanChannel } from '../../src/graph/human.js';
import type { TurnInput } from '../../src/graph/nodeRunner.js';
import { runGraphTask, type GraphRunInput } from '../../src/graph/orchestrator.js';
import type { PlanNodeSpec } from '../../src/graph/plan.js';
import { HEADLESS_ANSWER, tag } from '../../src/graph/prompts.js';
import { DEFAULT_LIMITS, type GraphLimits } from '../../src/graph/scheduler.js';
import type { ToolHandlers, ToolReply } from '../../src/mcp/toolServer.js';
import { openDb, type Db } from '../../src/store/db.js';
import { countMetrics, getNode, listEdges, listLedger, listNodes } from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo } from '../helpers/gitRepo.js';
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
/** Gate command: exits 0 when every file exists in the node's worktree. */
const exists = (...files: string[]): string =>
  `node -e "process.exit(${files.map((f) => `require('fs').existsSync('${f}')`).join('&&')}?0:1)"`;
const spec = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec => ({
  key, title: `Title ${key}`, goal: `Goal of ${key}`, deliverables: `${key}.txt`, doneCommands: [exists(`${key}.txt`)], ...over,
});
// R1: the master is scripted by prompt content, never by call index.
const isPlanning = (p: string): boolean => p.startsWith('[from: kernel]\nYou are the master agent');
const isWake = (p: string): boolean => p.startsWith('[from: kernel]\nChild nodes have finished');
const isConflict = (p: string): boolean => p.startsWith('[from: kernel]\nMerging the work of node');
const isReplan = (p: string): boolean => p.startsWith('[from: kernel]\nThe task has made no progress');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Polls (bounded) until `cond` holds. */
const until = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await sleep(10);
};
const writeOwnFile = async (i: TurnInput): Promise<ScriptResult> =>
  ({ writes: { [`${i.node.key}.txt`]: `${i.node.key}\n` }, finalText: `wrote ${i.node.key}.txt` });
const untilAborted = (s: AbortSignal): Promise<ScriptResult> => new Promise((resolve) => {
  const done = (): void => resolve({ ok: false, canceled: true, exitCode: null });
  if (s.aborted) done(); else s.addEventListener('abort', done, { once: true });
});

/** Every node gets the tool handlers, so children can call ask_human / report_progress too. */
type Script = (i: TurnInput, tools: ToolHandlers) => Promise<ScriptResult>;

function harness(master: Script, child: Script,
  over: Partial<Omit<GraphRunInput, 'limits'>> & { limits?: Partial<GraphLimits> } = {}) {
  const host = memoryToolHost();
  const exec = scriptedExecutor((i) => (i.node.key === 'master' ? master : child)(i, host.handlers()));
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
const children = (taskId: string) => listNodes(db, taskId).filter((n) => n.key !== 'master');
const childByKey = (taskId: string, key: string) => listNodes(db, taskId).filter((n) => n.key === key);
const allChildrenDone = (taskId: string): boolean => children(taskId).every((n) => n.status === 'done');
/** Two children that both rewrite the first line of README.md, so the second merge conflicts. */
const sameLinePlan = { nodes: [spec('left', { doneCommands: [exists('README.md')] }), spec('right', { doneCommands: [exists('README.md')] })] };
const rewriteReadme: Script = async (i) => ({ writes: { 'README.md': `# ${i.node.key}\n` }, finalText: `${i.node.key} rewrote README` });
const conflictKey = (prompt: string): string => /node "([a-z0-9-]+)"/.exec(prompt)![1]!;

test('the master resolves a merge conflict and the child is done', async () => {
  const conflicts: TurnInput[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, sameLinePlan);
    else if (isConflict(i.prompt)) {
      conflicts.push(i);
      return { writes: { 'README.md': '# left\n# right\n' } };
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'both are in' });
    return {};
  }, rewriteReadme);

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(conflicts).toHaveLength(1);
  const turn = conflicts[0]!;
  expect(turn.prompt.startsWith('[from: kernel]\n')).toBe(true);
  expect(turn.prompt).toContain('- README.md');
  expect(turn).toMatchObject({ resume: true, autonomy: 'edits', mcp: { url: `memory://${r.masterNodeId}` } });
  const loser = conflictKey(turn.prompt);
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['left', 'done'], ['right', 'done']]);
  expect(countMetrics(db, r.taskId).merge_conflict).toBe(1);
  expect(fs.readFileSync(path.join(repo.dir, 'README.md'), 'utf8')).toBe('# left\n# right\n');
  expect(git(repo.dir, 'log', '--format=%s', 'main')).toContain(`trellis: merge ${loser} (Title ${loser})`);
  const wake = h.masterCalls().find((c) => isWake(c.prompt))!;
  expect(wake.prompt).toContain(`### ${loser}: Title ${loser} [done]`);
}, T);

test('an unresolved conflict is aborted and the child fails', async () => {
  let conflictPrompt = '';
  let wakePrompt = '';
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, sameLinePlan);
    else if (isConflict(i.prompt)) conflictPrompt = i.prompt; // leaves the markers in place
    else if (isWake(i.prompt)) {
      wakePrompt = i.prompt;
      await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'conflict' });
    }
    return {};
  }, rewriteReadme);

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'failed', error: 'master reported failure' });
  const loserKey = conflictKey(conflictPrompt);
  const loser = childByKey(r.taskId, loserKey)[0]!;
  const winner = children(r.taskId).find((n) => n.key !== loserKey)!;
  expect(loser).toMatchObject({ status: 'failed', error: 'merge conflict unresolved: README.md' });
  expect(winner.status).toBe('done');
  const master = getNode(db, r.masterNodeId)!;
  expect(git(master.cwd, 'status', '--porcelain')).toBe('');
  expect(fs.readFileSync(path.join(master.cwd, 'README.md'), 'utf8')).toBe(`# ${winner.key}\n`);
  expect(countMetrics(db, r.taskId).merge_conflict).toBe(1);
  expect(wakePrompt).toContain(`### ${loserKey}: Title ${loserKey} [failed]`);
  expect(wakePrompt).toContain('Error: merge conflict unresolved: README.md');
  expect(git(repo.dir, 'rev-parse', 'main')).toBe(repo.head);
}, T);

test('a stop during the conflict turn aborts the merge and leaves the master worktree clean', async () => {
  const ac = new AbortController();
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, sameLinePlan);
    else if (isConflict(i.prompt)) {
      setTimeout(() => ac.abort(), 20);
      return untilAborted(i.signal);
    }
    return {};
  }, rewriteReadme, { signal: ac.signal });

  const r = await runGraphTask(h.input);

  expect(r.status).toBe('canceled');
  const master = getNode(db, r.masterNodeId)!;
  expect(git(master.cwd, 'status', '--porcelain')).toBe('');
  expect(fs.existsSync(path.join(master.cwd, 'README.md'))).toBe(true);
  expect(() => git(master.cwd, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).toThrow();
  expect(children(r.taskId).map((n) => n.status).sort()).toEqual(['canceled', 'done']);
  expect(git(repo.dir, 'rev-parse', 'main')).toBe(repo.head);
}, T);

test('uncommitted edits in the master worktree are committed before a child is merged (R8)', async () => {
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
      return { writes: { 'plan-notes.md': 'notes\n' } };
    }
    if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile);

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(fs.readFileSync(path.join(repo.dir, 'plan-notes.md'), 'utf8')).toBe('notes\n');
  expect(fs.existsSync(path.join(repo.dir, 'alpha.txt'))).toBe(true);
  // main^2 is the master branch tip: the child's merge commit sits right on top of the parent-edits commit.
  expect(git(repo.dir, 'log', '--first-parent', '--format=%s', 'main^2').split('\n'))
    .toEqual(['trellis: merge alpha (Title alpha)', 'trellis(master): parent edits', 'initial']);
}, T);

test('edits the master makes in its finishing turn are committed and merged into the target (F1)', async () => {
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt)) {
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
      return { writes: { 'notes.md': 'final notes\n' } };
    }
    return {};
  }, writeOwnFile);

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true, keptWorktrees: false });
  expect(fs.readFileSync(path.join(repo.dir, 'notes.md'), 'utf8')).toBe('final notes\n');
  expect(fs.existsSync(path.join(repo.dir, 'alpha.txt'))).toBe(true);
  expect(git(repo.dir, 'log', '--first-parent', '--format=%s', 'main^2').split('\n'))
    .toEqual(['trellis(master): parent edits', 'trellis: merge alpha (Title alpha)', 'initial']);
  expect(git(repo.dir, 'status', '--porcelain')).toBe('');
}, T);

test('with only read-only children the master\'s own edits still reach the target, without artefacts (F1)', async () => {
  const notices: string[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('scout', { readOnly: true, doneCommands: [] })] });
    else if (isWake(i.prompt)) {
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'reported' });
      return { writes: { 'report.md': '# Report\n', '__pycache__/r.cpython-312.pyc': 'x' } };
    }
    return {};
  }, async () => ({ finalText: 'found things' }), { onNotice: (t) => notices.push(t) });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true, keptWorktrees: false });
  expect(fs.readFileSync(path.join(repo.dir, 'report.md'), 'utf8')).toBe('# Report\n');
  expect(git(repo.dir, 'ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual(['README.md', 'report.md']);
  expect(notices).toContain('Trellis did not commit build artefacts of the master: __pycache__/');
}, T);

test('a master worktree holding an unfinished merge at the finish is not merged into the target (F1)', async () => {
  const notices: string[] = [];
  let masterBranch = '';
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt)) {
      // The master runs git itself and leaves a conflicting merge behind in its worktree.
      const cwd = i.node.cwd;
      masterBranch = git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD');
      git(cwd, 'checkout', '-q', '-b', 'side');
      fs.writeFileSync(path.join(cwd, 'README.md'), '# side\n');
      git(cwd, 'commit', '-q', '-am', 'side');
      git(cwd, 'checkout', '-q', masterBranch);
      fs.writeFileSync(path.join(cwd, 'README.md'), '# master\n');
      git(cwd, 'commit', '-q', '-am', 'master');
      expect(() => git(cwd, 'merge', 'side')).toThrow();
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'done' });
    }
    return {};
  }, writeOwnFile, { onNotice: (t) => notices.push(t) });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: false, keptWorktrees: true });
  expect(git(repo.dir, 'rev-parse', 'main')).toBe(repo.head);
  const master = getNode(db, r.masterNodeId)!;
  expect(master.status).toBe('done');
  expect(git(master.cwd, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).toMatch(/^[0-9a-f]{40}$/); // left as it was
  expect(git(repo.dir, 'log', '-1', '--format=%s', masterBranch)).toBe('master');
  expect(notices.some((n) => n.includes('the master worktree has an unfinished merge') && n.includes(`git merge ${masterBranch}`))).toBe(true);
}, T);

test('a master whose edits cannot be committed at the finish is not merged into the target (F1)', async () => {
  const notices: string[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt)) {
      fs.writeFileSync(path.join(git(i.node.cwd, 'rev-parse', '--absolute-git-dir'), 'index.lock'), ''); // a stale lock
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'done' });
      return { writes: { 'notes.md': 'notes\n' } };
    }
    return {};
  }, writeOwnFile, { onNotice: (t) => notices.push(t) });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: false, keptWorktrees: true });
  expect(git(repo.dir, 'rev-parse', 'main')).toBe(repo.head);
  const master = getNode(db, r.masterNodeId)!;
  const note = notices.find((n) => n.includes("the master's last edits could not be committed"));
  expect(note).toContain('index.lock');
  expect(note).toContain(`They are in ${master.cwd}; the merged result is on branch ${git(master.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')}.`);
}, T);

test('an unfinished merge in the user\'s repository is left alone: the task is done but not merged (R3)', async () => {
  const notices: string[] = [];
  let masterBranch = '';
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt)) {
      masterBranch = git(i.node.cwd, 'rev-parse', '--abbrev-ref', 'HEAD');
      // The user starts a merge in their own checkout and does not conclude it; main keeps its head.
      git(repo.dir, 'checkout', '-q', '-b', 'side');
      fs.writeFileSync(path.join(repo.dir, 'side.txt'), 'side\n');
      git(repo.dir, 'add', 'side.txt');
      git(repo.dir, 'commit', '-q', '-m', 'side');
      git(repo.dir, 'checkout', '-q', 'main');
      git(repo.dir, 'merge', '--no-commit', '--no-ff', 'side');
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'done' });
    }
    return {};
  }, writeOwnFile, { onNotice: (t) => notices.push(t) });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: false, keptWorktrees: true });
  expect(git(repo.dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).toMatch(/^[0-9a-f]{40}$/); // still there
  expect(git(repo.dir, 'rev-parse', 'main')).toBe(repo.head);
  expect(notices.some((n) => n.includes(`your repository has an unfinished merge; finish or abort it, then merge ${masterBranch} yourself`))).toBe(true);
}, T);

test('node_message reopens a failed child in the same session and worktree', async () => {
  const message = 'Create alpha.txt now.';
  const replies: ToolReply[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (i.prompt.includes('### alpha: Title alpha [failed]')) replies.push(await tools.nodeMessage(i.node.id, { key: 'alpha', message }));
    else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, async (i) => (i.prompt === tag('parent', message) ? writeOwnFile(i) : { finalText: 'no file yet' }));

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(replies).toHaveLength(1);
  expect(replies[0]!.ok).toBe(true);
  const calls = h.childCalls('alpha');
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ resume: true, prompt: tag('parent', message) });
  expect(calls[1]!.node).toMatchObject({
    id: calls[0]!.node.id, cwd: calls[0]!.node.cwd, sessionId: 's-alpha', gateAttempts: 0, error: null, status: 'running',
  });
  expect(childByKey(r.taskId, 'alpha')).toHaveLength(1); // the same node, no new version
  expect(childByKey(r.taskId, 'alpha')[0]).toMatchObject({ status: 'done', version: 1, error: null });
  expect(countMetrics(db, r.taskId)).toMatchObject({ reopen: 1, gate_fail: 1 });
  expect(fs.existsSync(path.join(repo.dir, 'alpha.txt'))).toBe(true);
}, T);

test('node_message to a done node is refused', async () => {
  const replies: Record<string, ToolReply> = {};
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
      replies.queued = await tools.nodeMessage(i.node.id, { key: 'alpha', message: 'hurry' });
      replies.unknown = await tools.nodeMessage(i.node.id, { key: 'nope', message: 'hi' });
    } else if (isWake(i.prompt)) {
      replies.done = await tools.nodeMessage(i.node.id, { key: 'alpha', message: 'one more thing' });
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, writeOwnFile);

  const r = await runGraphTask(h.input);

  expect(r.status).toBe('done');
  expect(replies.queued).toEqual({ ok: false, text: 'node is busy; wait for its report' });
  expect(replies.done).toEqual({ ok: false, text: 'node is done; use node_rerun' });
  expect(replies.unknown!.ok).toBe(false);
  expect(replies.unknown!.text).toContain('nope');
  expect(h.childCalls('alpha')).toHaveLength(1);
  expect(countMetrics(db, r.taskId).reopen).toBe(0);
}, T);

test('node_rerun creates version 2 on a new branch and moves pending dependents', async () => {
  const note = 'Write a.txt this time.';
  let reply: ToolReply | undefined;
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      await tools.planSubmit(i.node.id, { nodes: [spec('a'), spec('b', { dependsOn: ['a'], doneCommands: [exists('a.txt', 'b.txt')] })] });
    } else if (i.prompt.includes('### a: Title a [failed]')) reply = await tools.nodeRerun(i.node.id, { key: 'a', vendor: 'codex', note });
    else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, async (i) => (i.node.key === 'b' || i.node.version === 2 ? writeOwnFile(i) : { finalText: 'gave up' }));

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(reply?.ok).toBe(true);
  const [a1, a2] = childByKey(r.taskId, 'a');
  expect(a1).toMatchObject({ version: 1, status: 'failed', error: 'gate failed after 0 fix attempts' }); // keeps its status
  expect(a2).toMatchObject({
    version: 2, supersedes: a1!.id, vendor: 'codex', model: null, status: 'done', parentId: r.masterNodeId,
    branch: `trellis/${r.taskId.slice(0, 8)}/a-v2`,
  });
  expect(path.basename(a2!.cwd)).toBe('a-v2');
  expect(path.dirname(a2!.cwd)).toBe(path.dirname(a1!.cwd));
  expect(a2!.brief.startsWith(a1!.brief)).toBe(true);
  expect(a2!.brief).toContain(tag('parent', note));
  expect(a2!.brief).toContain('gate failed after 0 fix attempts');
  const aCalls = h.childCalls('a');
  expect(aCalls).toHaveLength(2);
  expect(aCalls[1]).toMatchObject({ resume: false, node: { id: a2!.id, vendor: 'codex' } });
  // A Codex node's first prompt is its brief after the shared-memory core block.
  const core = fs.readFileSync(path.join(dataDir, 'memory', r.taskId, 'core.md'), 'utf8');
  expect(aCalls[1]!.prompt).toBe(`${tag('kernel', core)}\n\n${a2!.brief}`);
  const b = childByKey(r.taskId, 'b')[0]!;
  expect(listEdges(db, r.taskId).filter((e) => e.from === b.id && e.kind === 'depends_on').map((e) => e.to)).toEqual([a2!.id]);
  expect(listEdges(db, r.taskId)).toContainEqual({ from: r.masterNodeId, to: a2!.id, kind: 'dispatch' });
  expect(h.childCalls('b')).toHaveLength(1);
  expect(fs.existsSync(path.join(repo.dir, 'a.txt')) && fs.existsSync(path.join(repo.dir, 'b.txt'))).toBe(true);
  expect(countMetrics(db, r.taskId)).toMatchObject({ rerun: 1, auto_approval: 3 }); // plan, rerun, final_merge
  const lastWake = h.masterCalls().filter((c) => isWake(c.prompt)).at(-1)!.prompt;
  expect(lastWake).toContain('- a: Title a — done');
  expect(lastWake).not.toContain('- a: Title a — failed'); // the superseded version is not listed
}, T);

test('a wrong check command is corrected with node_rerun doneCommands: version 2 passes and the task is done (F3)', async () => {
  const replies: ToolReply[] = [];
  const wrong = exists('wrong-name.txt');
  const right = exists('alpha.txt');
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      await tools.planSubmit(i.node.id, { nodes: [spec('alpha', { doneCommands: [wrong] }), spec('scout', { readOnly: true, doneCommands: [] })] });
    } else if (i.prompt.includes('### alpha: Title alpha [failed]') && replies.length === 0) {
      replies.push(await tools.nodeRerun(i.node.id, { key: 'alpha', doneCommands: [] }));
      replies.push(await tools.nodeRerun(i.node.id, { key: 'scout', doneCommands: ['npm test'] }));
      replies.push(await tools.nodeRerun(i.node.id, { key: 'alpha', doneCommands: [right] }));
    } else if (isWake(i.prompt)) {
      await tools.taskFinish(i.node.id, i.prompt.includes('[failed]')
        ? { outcome: 'failed', summary: 'alpha still fails' } : { outcome: 'done', summary: 'alpha is in' });
    }
    return {};
  }, writeOwnFile);

  const r = await runGraphTask(h.input);

  expect(replies.map((x) => x.ok)).toEqual([false, false, true]);
  expect(replies[0]!.text).toContain('call node_rerun again');
  expect(replies[0]!.text).toContain('Node "alpha" writes code, so it needs at least one command in doneCommands');
  expect(replies[1]!.text).toContain('Node "scout" is read-only, so its doneCommands must be empty');
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  const [a1, a2] = childByKey(r.taskId, 'alpha');
  expect(a1).toMatchObject({ version: 1, status: 'failed', doneCommands: [wrong] });
  expect(a2).toMatchObject({ version: 2, status: 'done', doneCommands: [right] });
  expect(a2!.brief).toContain(tag('kernel', `The parent changed your done checks. The kernel will run these commands when you finish, instead of the ones above:\n- \`${right}\``));
  expect(h.childCalls('alpha')[1]!.allowCommands).toEqual([right]);
  expect(childByKey(r.taskId, 'scout')).toHaveLength(1);
  expect(fs.existsSync(path.join(repo.dir, 'alpha.txt'))).toBe(true);
  expect(countMetrics(db, r.taskId)).toMatchObject({ rerun: 1, gate_fail: 1 });
}, T);

test('node_add and node_rerun check again after their approval', async () => {
  let tools: ToolHandlers | undefined;
  let masterId = '';
  const raced: ToolReply[] = [];
  const racedKinds = new Set<ApprovalKind>();
  const base = headlessHuman();
  const human: HumanChannel = {
    headless: true, ask: base.ask, reviewPlan: base.reviewPlan,
    // While an approval is pending, a parallel tool call changes the task: it takes the key "beta", or reruns alpha.
    approve: async (ctx, kind, detail) => {
      if ((kind === 'node_add' || kind === 'rerun') && !racedKinds.has(kind)) {
        racedKinds.add(kind);
        raced.push(kind === 'node_add'
          ? await tools!.nodeAdd(masterId, { nodes: [spec('beta', { readOnly: true, doneCommands: [] })] })
          : await tools!.nodeRerun(masterId, { key: 'alpha' }));
      }
      return base.approve(ctx, kind, detail);
    },
  };
  const replies: ToolReply[] = [];
  const h = harness(async (i, t) => {
    tools = t;
    masterId = i.node.id;
    if (isPlanning(i.prompt)) await t.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt) && !i.prompt.includes('### beta:')) {
      replies.push(await t.nodeAdd(i.node.id, { nodes: [spec('beta')] }));
      replies.push(await t.nodeRerun(i.node.id, { key: 'alpha' }));
    } else if (isWake(i.prompt)) await t.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile, { human, limits: { autoMaxFanout: 1 } });

  const r = await runGraphTask(h.input);

  expect(r.status).toBe('done');
  expect(raced.map((x) => x.ok)).toEqual([true, true]);
  expect(replies.map((x) => x.ok)).toEqual([false, false]);
  expect(replies[0]!.text).toContain('Node key "beta" already exists');
  expect(replies[1]!.text).toContain('node alpha is queued');
  expect(childByKey(r.taskId, 'beta')).toEqual([expect.objectContaining({ readOnly: true, status: 'done' })]);
  expect(childByKey(r.taskId, 'alpha').map((n) => n.version)).toEqual([1, 2]);
  expect(countMetrics(db, r.taskId)).toMatchObject({ node_added: 1, rerun: 1 });
}, T);

test('node_rerun of a done node warns that its finished dependents may be stale', async () => {
  const notices: string[] = [];
  const replies: ToolReply[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      await tools.planSubmit(i.node.id, { nodes: [spec('a'), spec('b', { dependsOn: ['a'] })] });
      replies.push(await tools.nodeRerun(i.node.id, { key: 'a' })); // still queued
    } else if (isWake(i.prompt) && !i.prompt.includes('### a: Title a [done]\n[from: node a]\nsecond')) {
      replies.push(await tools.nodeRerun(i.node.id, { key: 'a', vendor: 'codex' })); // not a vendor of this run
      replies.push(await tools.nodeRerun(i.node.id, { key: 'nope' }));
      replies.push(await tools.nodeRerun(i.node.id, { key: 'a', note: 'Polish it.' }));
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, async (i) => ({ ...(await writeOwnFile(i)), finalText: i.node.version === 2 ? 'second' : 'first' }),
  { vendors: ['claude'], onNotice: (t) => notices.push(t) });

  const r = await runGraphTask(h.input);

  expect(r.status).toBe('done');
  expect(replies.map((x) => x.ok)).toEqual([false, false, false, true]);
  expect(replies[0]!.text).toContain('failed, done or canceled');
  expect(replies[1]!.text).toContain('codex');
  expect(replies[2]!.text).toContain('nope');
  const [a1, a2] = childByKey(r.taskId, 'a');
  const b = childByKey(r.taskId, 'b')[0]!;
  expect(a2).toMatchObject({ version: 2, supersedes: a1!.id, vendor: 'claude', status: 'done' });
  expect(a2!.brief).toContain('first'); // the previous version's summary
  // b had already finished: its edge stays on version 1 and the user is told it may be stale
  expect(listEdges(db, r.taskId).filter((e) => e.from === b.id && e.kind === 'depends_on').map((e) => e.to)).toEqual([a1!.id]);
  expect(notices.filter((n) => n.includes('stale'))).toEqual([expect.stringContaining('"b"')]);
  expect(h.childCalls('b')).toHaveLength(1);
  expect(countMetrics(db, r.taskId).rerun).toBe(1);
}, T);

test('node_add beyond the auto limits asks for approval (auto-approved and counted when headless)', async () => {
  const asked: (ApprovalKind | 'plan')[] = [];
  const base = headlessHuman();
  const human: HumanChannel = {
    headless: true, ask: base.ask,
    approve: async (ctx, kind, detail) => { asked.push(kind); return base.approve(ctx, kind, detail); },
    reviewPlan: async (ctx, plan, estimateUsd) => { asked.push('plan'); return base.reviewPlan(ctx, plan, estimateUsd); },
  };
  const replies: ToolReply[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt) && !i.prompt.includes('### beta:')) {
      replies.push(await tools.nodeAdd(i.node.id, { nodes: [spec('scout', { readOnly: true, doneCommands: [] })] }));
      replies.push(await tools.nodeAdd(i.node.id, { nodes: [spec('beta', { dependsOn: ['alpha'], doneCommands: [exists('alpha.txt', 'beta.txt')] })] }));
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile, { human, limits: { autoMaxFanout: 1 } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(replies.map((x) => x.ok)).toEqual([true, true]);
  expect(asked).toEqual(['plan', 'node_add', 'final_merge']); // the read-only scout needed no approval
  expect(countMetrics(db, r.taskId)).toMatchObject({ auto_approval: 3, node_added: 2 });
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['alpha', 'done'], ['scout', 'done'], ['beta', 'done']]);
  const [alpha, beta] = [childByKey(r.taskId, 'alpha')[0]!, childByKey(r.taskId, 'beta')[0]!];
  expect(listEdges(db, r.taskId)).toContainEqual({ from: beta.id, to: alpha.id, kind: 'depends_on' });
  expect(listEdges(db, r.taskId)).toContainEqual({ from: r.masterNodeId, to: beta.id, kind: 'dispatch' });
  expect(beta.depth).toBe(1);
  expect(fs.existsSync(path.join(repo.dir, 'beta.txt'))).toBe(true);
}, T);

test('dependencies may name only sibling nodes, never the master, in plan_submit and node_add', async () => {
  const replies: ToolReply[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      replies.push(await tools.nodeAdd(i.node.id, { nodes: [spec('early')] }));
      replies.push(await tools.planSubmit(i.node.id, { nodes: [spec('alpha', { dependsOn: ['master'] })] }));
      replies.push(await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] }));
    } else if (isWake(i.prompt) && !i.prompt.includes('### beta:')) {
      replies.push(await tools.nodeAdd(i.node.id, { nodes: [spec('beta', { dependsOn: ['master'] })] }));
      replies.push(await tools.nodeAdd(i.node.id, { nodes: [spec('alpha')] }));
      replies.push(await tools.nodeAdd(i.node.id, { nodes: [spec('beta', { dependsOn: ['alpha'] })] }));
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile);

  const r = await runGraphTask(h.input);

  expect(r.status).toBe('done');
  expect(replies.map((x) => x.ok)).toEqual([false, false, true, false, false, true]);
  expect(replies[0]!.text).toContain('plan_submit');
  for (const x of [replies[1]!, replies[3]!]) expect(x.text).toContain('cannot depend on "master"');
  expect(replies[4]!.text).toContain('Node key "alpha" already exists');
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['alpha', 'done'], ['beta', 'done']]);
  expect(countMetrics(db, r.taskId).node_added).toBe(1);
}, T);

test('nodes added during a master turn start only after that turn ends', async () => {
  let turnOpen = false;
  let betaHandledDuringTurn = false;
  let gammaStartedDuringTurn: boolean | undefined;
  let added = false;
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha'), spec('beta')] });
    else if (isWake(i.prompt) && !added) {
      added = true;
      turnOpen = true;
      await tools.nodeAdd(i.node.id, { nodes: [spec('gamma')] });
      // beta finishes now; the loop handles its event (and releases its endpoint) while this turn is still open,
      // then gets plenty of time in which it could start gamma if gamma were not held back.
      const betaId = childByKey(i.node.taskId, 'beta')[0]!.id;
      await until(() => !h.host.registered().has(betaId));
      betaHandledDuringTurn = !h.host.registered().has(betaId);
      await sleep(600);
      turnOpen = false;
    } else if (isWake(i.prompt) && allChildrenDone(i.node.taskId)) {
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, async (i) => {
    if (i.node.key === 'beta') await until(() => turnOpen);
    if (i.node.key === 'gamma') gammaStartedDuringTurn = turnOpen;
    return writeOwnFile(i);
  }, { limits: { barrier: false } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(betaHandledDuringTurn).toBe(true);
  expect(gammaStartedDuringTurn).toBe(false);
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['alpha', 'done'], ['beta', 'done'], ['gamma', 'done']]);
}, T);

test('ask_human in headless mode returns the fixed answer and counts it', async () => {
  const base = headlessHuman();
  let statusDuringAsk: string | undefined;
  let statusAfter: string | undefined;
  let reply: ToolReply | undefined;
  const human: HumanChannel = {
    headless: true, approve: base.approve, reviewPlan: base.reviewPlan,
    ask: async (ctx, question) => {
      statusDuringAsk = getNode(db, ctx.nodeId!)!.status;
      return base.ask(ctx, question);
    },
  };
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, async (i, tools) => {
    reply = await tools.askHuman(i.node.id, { question: 'Which colour?' });
    statusAfter = getNode(db, i.node.id)!.status;
    return writeOwnFile(i);
  }, { human });

  const r = await runGraphTask(h.input);

  expect(r.status).toBe('done');
  expect(reply).toEqual({ ok: true, text: `[from: user]\n${HEADLESS_ANSWER}` });
  expect(statusDuringAsk).toBe('waiting_input');
  expect(statusAfter).toBe('running');
  expect(countMetrics(db, r.taskId).ask_human).toBe(1);
}, T);

test('an ask_human still waiting when the run is canceled leaves the node waiting until it ends canceled', async () => {
  const ac = new AbortController();
  let reply: ToolReply | undefined;
  let waiting: string | undefined;
  const human: HumanChannel = {
    headless: false, approve: async () => true, reviewPlan: async (_ctx, plan) => ({ decision: 'approve', plan }),
    ask: (ctx) => {
      // Once the turn is over and the node waits for its answer, the run is canceled.
      void (async () => {
        for (let i = 0; i < 500 && getNode(db, ctx.nodeId!)!.status !== 'waiting_input'; i++) await sleep(10);
        waiting = getNode(db, ctx.nodeId!)!.status;
        ac.abort();
      })();
      return new Promise<string>(() => {}); // nobody ever answers, and this channel ignores the signal
    },
  };
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    return {};
  }, async (i, tools) => {
    reply = await tools.askHuman(i.node.id, { question: 'Which colour?' }); // R9: replies at once
    return writeOwnFile(i);
  }, { human, signal: ac.signal });

  const r = await runGraphTask(h.input);

  expect(r.status).toBe('canceled');
  expect(reply).toEqual({ ok: true, text: 'Your question was sent to the user. End your turn now; you will be resumed with the answer.' });
  expect(waiting).toBe('waiting_input');
  expect(statuses(r.taskId)).toEqual([['master', 'canceled'], ['alpha', 'canceled']]);
  expect(countMetrics(db, r.taskId).ask_human).toBe(0); // a person was asked
}, T);

test('a master that makes no progress is marked stalled, replanned up to the cap, then the task fails', async () => {
  const prompts: string[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha', { doneCommands: [exists('ok.txt')] })] });
    else {
      prompts.push(i.prompt);
      await tools.nodeMessage(i.node.id, { key: 'alpha', message: 'Try again.' });
    }
    return {};
  }, async () => ({ finalText: 'still no ok.txt' }), { limits: { stallThreshold: 2, maxReplans: 1, gateFixMax: 0 } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'failed', error: 'stalled after 1 replans', mergedToTarget: false });
  expect(countMetrics(db, r.taskId)).toMatchObject({ stall: 2, replan: 1, auto_approval: 2 }); // plan + replan
  expect(getNode(db, r.masterNodeId)).toMatchObject({ status: 'failed', error: 'stalled after 1 replans' });
  // plan, wake, wake (stall 1), replan turn (closes no round), wake, wake (stall 2)
  expect(h.masterCalls()).toHaveLength(6);
  const replans = prompts.filter(isReplan);
  expect(replans).toHaveLength(1);
  expect(replans[0]!.startsWith('[from: kernel]\n')).toBe(true);
  expect(replans[0]).toContain('0 replan(s) left');
  expect(prompts.filter(isWake)).toHaveLength(4);
  const ledger = listLedger(db, r.taskId, r.masterNodeId);
  const kernel = ledger.filter((e) => e.source === 'kernel');
  expect(kernel).toHaveLength(4); // one per wake turn
  expect(kernel.every((e) => e.entry.satisfied === false && e.entry.looping && !e.entry.progressing)).toBe(true);
}, T);

test('a child that passes its gate during a wake turn counts as progress for that round (barrier off)', async () => {
  let failedWakes = 0;
  let betaHandledDuringTurn = false;
  let secondWake = false;
  const write = 'Now write alpha.txt.';
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha'), spec('beta')] });
    else if (isWake(i.prompt) && allChildrenDone(i.node.taskId)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    else if (isWake(i.prompt) && i.prompt.includes('### alpha: Title alpha [failed]')) {
      failedWakes++;
      if (failedWakes === 1) await tools.nodeMessage(i.node.id, { key: 'alpha', message: 'Try again.' });
      else {
        // The stallThreshold-th wake without progress so far: beta passes its gate while this turn is open.
        secondWake = true;
        await tools.nodeMessage(i.node.id, { key: 'alpha', message: write });
        const betaId = childByKey(i.node.taskId, 'beta')[0]!.id;
        await until(() => !h.host.registered().has(betaId));
        betaHandledDuringTurn = !h.host.registered().has(betaId);
      }
    }
    return {};
  }, async (i) => {
    if (i.node.key === 'beta') {
      await until(() => secondWake);
      return writeOwnFile(i);
    }
    return i.prompt === tag('parent', write) ? writeOwnFile(i) : { finalText: 'not yet' };
  }, { limits: { barrier: false, stallThreshold: 2, maxReplans: 0 } });

  const r = await runGraphTask(h.input);

  expect(betaHandledDuringTurn).toBe(true);
  expect(r.error).toBeUndefined();
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(countMetrics(db, r.taskId).stall).toBe(0);
  const kernel = listLedger(db, r.taskId, r.masterNodeId).filter((e) => e.source === 'kernel');
  expect(kernel.slice(0, 2).map((e) => e.entry.progressing)).toEqual([false, true]);
}, T);

test('a replan turn closes no stall round, so a child it reopens shows progress at the next wake', async () => {
  const write = 'Write alpha.txt now.';
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isReplan(i.prompt)) await tools.nodeMessage(i.node.id, { key: 'alpha', message: write });
    else if (i.prompt.startsWith('[from: kernel]\nYou ended your turn without acting')) {
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {}; // wake-ups: no action, so the first one stalls and the one after alpha passed is a plain round
  }, async (i) => (i.prompt === tag('parent', write) ? writeOwnFile(i) : { finalText: 'not yet' }),
  { limits: { stallThreshold: 1, maxReplans: 2 } });

  const r = await runGraphTask(h.input);

  expect(r.error).toBeUndefined();
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(countMetrics(db, r.taskId)).toMatchObject({ stall: 1, replan: 1 });
  const kernel = listLedger(db, r.taskId, r.masterNodeId).filter((e) => e.source === 'kernel');
  expect(kernel.map((e) => e.entry.progressing)).toEqual([false, true]); // the stalled wake, then the wake after alpha passed
}, T);

test('a child is not merged into a parent worktree that holds an unfinished merge', async () => {
  let masterBranch = '';
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
      // Simulates a merge whose abort failed: a real conflicting merge left in progress in the master worktree.
      const cwd = i.node.cwd;
      masterBranch = git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD');
      git(cwd, 'checkout', '-q', '-b', 'side');
      fs.writeFileSync(path.join(cwd, 'README.md'), '# side\n');
      git(cwd, 'commit', '-qam', 'side edit');
      git(cwd, 'checkout', '-q', masterBranch);
      fs.writeFileSync(path.join(cwd, 'README.md'), '# master\n');
      git(cwd, 'commit', '-qam', 'master edit');
      expect(() => git(cwd, 'merge', 'side')).toThrow();
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'unfinished merge' });
    return {};
  }, writeOwnFile);

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'failed', error: 'master reported failure', mergedToTarget: false });
  expect(childByKey(r.taskId, 'alpha')[0]).toMatchObject({ status: 'failed', error: 'parent worktree has an unfinished merge' });
  expect(countMetrics(db, r.taskId).merge_conflict).toBe(1);
  const history = git(repo.dir, 'log', '-p', '-m', '--format=%s', masterBranch); // -m: merge commits show their diffs too
  expect(history).not.toMatch(/^\+<{7}/m); // no commit on the master branch carries conflict markers
  expect(history).not.toContain('parent edits');
  expect(git(repo.dir, 'rev-parse', 'main')).toBe(repo.head);
}, T);

test('report_progress is stored in the ledger and a looping master counts as no progress', async () => {
  let reply: ToolReply | undefined;
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt)) {
      reply = await tools.reportProgress(i.node.id, {
        satisfied: false, looping: true, progressing: false, next: 'think again', knownFacts: ['alpha is done'],
      });
    }
    return {};
  }, writeOwnFile, { limits: { stallThreshold: 1, maxReplans: 0 } });

  const r = await runGraphTask(h.input);

  expect(reply?.ok).toBe(true);
  expect(r).toMatchObject({ status: 'failed', error: 'stalled after 0 replans' });
  expect(countMetrics(db, r.taskId)).toMatchObject({ stall: 1, replan: 0 });
  const ledger = listLedger(db, r.taskId, r.masterNodeId);
  expect(ledger.map((e) => [e.source, e.round])).toEqual([['agent', 2], ['kernel', 2]]);
  expect(ledger[0]!.entry).toMatchObject({ looping: true, next: 'think again', knownFacts: ['alpha is done'] });
  expect(ledger[1]!.entry).toMatchObject({ satisfied: false, looping: true, progressing: false });
}, T);

test('the master is stopped after maxMasterRounds', async () => {
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else await tools.nodeMessage(i.node.id, { key: 'alpha', message: 'Again.' });
    return {};
  }, async () => ({ finalText: 'nothing' }), { limits: { maxMasterRounds: 3, stallThreshold: 99 } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'failed', error: 'master exceeded 3 rounds' });
  expect(h.masterCalls()).toHaveLength(3);
  expect(h.childCalls('alpha')).toHaveLength(3); // first run + two reopens
  expect(countMetrics(db, r.taskId).reopen).toBe(2);
}, T);

// ---- D2: persistent sessions are released ----

/** `cwdAtClose`: the node's worktree still existed when its session had closed (Windows cannot remove it before). */
interface Release { nodeId: string; status: string; master: string | undefined; closed: boolean; cwdAtClose?: boolean }

/**
 * Records each release of a node's session with the node's and the master's status then; closing takes `closeMs`, like
 * a CLI process that takes a moment to exit.
 */
function releases(h: ReturnType<typeof harness>, closeMs = 30): Release[] {
  const log: Release[] = [];
  h.exec.release = async (nodeId) => {
    const masterId = h.masterCalls()[0]?.node.id;
    const node = getNode(db, nodeId)!;
    const entry: Release = { nodeId, status: node.status, master: masterId ? getNode(db, masterId)!.status : undefined, closed: false };
    log.push(entry);
    await sleep(closeMs);
    entry.closed = true;
    entry.cwdAtClose = fs.existsSync(node.cwd);
  };
  return log;
}

/** Master that submits one node `key` when asked to plan and finishes with `outcome` when woken. */
const planOne = (key: string, outcome: 'done' | 'failed' = 'done'): Script => async (i, tools) => {
  if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec(key)] });
  else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome, summary: `finished ${outcome}` });
  return {};
};
/** Every node of the task was released, and each release had finished when the run returned. */
const allReleased = (log: Release[], taskId: string): void => {
  expect(new Set(log.map((e) => e.nodeId))).toEqual(new Set(listNodes(db, taskId).map((n) => n.id)));
  expect(log.every((e) => e.closed)).toBe(true);
};

test('every node\'s session is released when the task ends: done, failed and canceled', async () => {
  // done: alpha's session is released once its merge is over, while the task still runs; the rest at the end.
  const done = harness(planOne('alpha'), writeOwnFile);
  const doneLog = releases(done);
  const r1 = await runGraphTask(done.input);
  expect(r1).toMatchObject({ status: 'done', mergedToTarget: true });
  allReleased(doneLog, r1.taskId);
  const alpha = childByKey(r1.taskId, 'alpha')[0]!;
  expect(doneLog.find((e) => e.nodeId === alpha.id)).toMatchObject({ status: 'done', master: 'running' });

  // failed: beta fails its gate (its session is released then), the master reports failure.
  const failed = harness(planOne('beta', 'failed'), async () => ({ finalText: 'nothing written' }));
  const failedLog = releases(failed);
  const r2 = await runGraphTask(failed.input);
  expect(r2).toMatchObject({ status: 'failed', error: 'master reported failure' });
  allReleased(failedLog, r2.taskId);
  const beta = childByKey(r2.taskId, 'beta')[0]!;
  expect(failedLog.find((e) => e.nodeId === beta.id)).toMatchObject({ status: 'failed', master: 'running' });

  // canceled: Ctrl+C while gamma's turn runs.
  const ac = new AbortController();
  const canceled = harness(planOne('gamma'), async (i) => {
    setTimeout(() => ac.abort(), 20);
    return untilAborted(i.signal);
  }, { signal: ac.signal });
  const canceledLog = releases(canceled);
  const r3 = await runGraphTask(canceled.input);
  expect(r3.status).toBe('canceled');
  allReleased(canceledLog, r3.taskId);
  expect(statuses(r3.taskId)).toEqual([['master', 'canceled'], ['gamma', 'canceled']]);
}, 60_000);

test('a paused child\'s session is released', async () => {
  let control: GraphControl | undefined;
  // No session id was stored (the turn was stopped), so the child starts again with its brief and the user's word.
  const resumed = (p: string): boolean => p.endsWith(tag('user', 'Continue.'));
  const h = harness(planOne('alpha'), async (i) => (resumed(i.prompt) ? writeOwnFile(i) : untilAborted(i.signal)),
    { onControl: (c) => { control = c; } });
  const log = releases(h);

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('alpha').length === 1);
  const alpha = h.childCalls('alpha')[0]!.node.id;
  const paused = await control!.pause(alpha);
  const whilePaused = log.filter((e) => e.nodeId === alpha).map((e) => e.status);
  const resume = await control!.resume(alpha);
  const r = await run;

  expect(paused).toEqual({ ok: true, text: 'Node alpha is paused.' });
  expect(whilePaused).toEqual(['paused']);
  expect(resume).toEqual({ ok: true, text: 'Node alpha continues.' });
  expect(h.childCalls('alpha').map((c) => resumed(c.prompt))).toEqual([false, true]);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  allReleased(log, r.taskId);
}, T);

test('a node\'s session is closed before its worktree is removed: read-only child, revert and the final cleanup', async () => {
  let control: GraphControl | undefined;
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      await tools.planSubmit(i.node.id, { nodes: [spec('alpha'), spec('scout', { readOnly: true, doneCommands: [] }), spec('beta')] });
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'alpha and scout are enough' });
    return {};
  }, async (i) => (i.node.key === 'beta' ? untilAborted(i.signal) : i.node.key === 'scout' ? { finalText: 'found things' } : writeOwnFile(i)),
  { onControl: (c) => { control = c; }, limits: { maxParallel: 3 } });
  const log = releases(h, 150);

  const run = runGraphTask(h.input);
  await until(() => h.childCalls('beta').length === 1);
  const beta = h.childCalls('beta')[0]!.node.id;
  const paused = await control!.pause(beta); // its session starts closing
  const reverted = await control!.revert(beta); // so its worktree goes only once that close is over
  const r = await run;

  expect(paused).toEqual({ ok: true, text: 'Node beta is paused.' });
  expect(reverted).toEqual({ ok: true, text: 'Node beta is reverted: its worktree and branch are removed.' });
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true, keptWorktrees: false });
  allReleased(log, r.taskId);
  // The first close of every node (a later one finds nothing open) ended while its worktree was still there.
  const first = listNodes(db, r.taskId).map((n) => [n.key, log.find((e) => e.nodeId === n.id)?.cwdAtClose]);
  expect(first).toEqual([['master', true], ['alpha', true], ['scout', true], ['beta', true]]);
}, T);

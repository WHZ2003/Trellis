import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { FALLBACK } from '../helpers/catalog.js';
import type { NodeRecord } from '../../src/core/types.js';
import type { ControlReply, GraphControl } from '../../src/graph/control.js';
import { headlessHuman } from '../../src/graph/human.js';
import type { TurnInput } from '../../src/graph/nodeRunner.js';
import { runGraphTask, type GraphRunInput } from '../../src/graph/orchestrator.js';
import type { PlanNodeSpec, PlanSpec } from '../../src/graph/plan.js';
import { DEFAULT_LIMITS, type GraphLimits } from '../../src/graph/scheduler.js';
import type { ToolHandlers, ToolReply, Toolset } from '../../src/mcp/toolServer.js';
import { saveRole } from '../../src/roles/store.js';
import { BUILTIN_ROLES } from '../../src/roles/types.js';
import { openDb, type Db } from '../../src/store/db.js';
import { countMetrics, listNodes } from '../../src/store/repo.js';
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

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
/** Gate command: exits 0 when every file exists in the node's worktree. */
const exists = (...files: string[]): string =>
  `node -e "process.exit(${files.map((f) => `require('fs').existsSync('${f}')`).join('&&')}?0:1)"`;
const spec = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec => ({
  key, title: `Title ${key}`, goal: `Goal of ${key}`, deliverables: `${key}.txt`, doneCommands: [exists(`${key}.txt`)], ...over,
});
/** A node that may split its part into a sub-plan of its own (§7.8). */
const lead = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec => spec(key, { mayDelegate: true, ...over });
const isPlanning = (p: string): boolean => p.startsWith('[from: kernel]\nYou are the master agent');
/** A child's first prompt: its brief. */
const isBrief = (p: string): boolean => p.startsWith('[from: parent]\n## Role');
const isWake = (p: string): boolean => p.startsWith('[from: kernel]\nChild nodes have finished');
const isConflict = (p: string): boolean => p.startsWith('[from: kernel]\nMerging the work of node');
const isFix = (p: string): boolean => p.startsWith('[from: kernel]\nYour done checks failed');
const isFinishNudge = (p: string): boolean => p.startsWith('[from: kernel]\nYou ended your turn without acting');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const untilAborted = (s: AbortSignal): Promise<ScriptResult> => new Promise((resolve) => {
  const done = (): void => resolve({ ok: false, canceled: true, exitCode: null });
  if (s.aborted) done(); else s.addEventListener('abort', done, { once: true });
});

type Script = (i: TurnInput, tools: ToolHandlers) => Promise<ScriptResult>;
const writeOwnFile = async (i: TurnInput): Promise<ScriptResult> =>
  ({ writes: { [`${i.node.key}.txt`]: `${i.node.key}\n` }, finalText: `wrote ${i.node.key}.txt` });
const PASS = { reasoning: 'I read the change and ran the done checks; they pass.', verdict: 'pass', findings: [] };
const passReview: Script = async (i, tools) => {
  const r = await tools.reviewSubmit(i.node.id, PASS);
  if (!r.ok) throw new Error(`review_submit refused: ${r.text}`);
  return { finalText: 'reviewed' };
};
/** The master: submits `plan`, keeps each wake-up prompt in `wakes` and finishes with `outcome` at the first one. */
const master = (plan: PlanSpec, wakes: string[], outcome: 'done' | 'failed' = 'done'): Script => async (i, tools) => {
  if (isPlanning(i.prompt)) {
    const r = await tools.planSubmit(i.node.id, plan);
    if (!r.ok) throw new Error(`plan refused: ${r.text}`);
  } else if (isWake(i.prompt)) {
    wakes.push(i.prompt);
    await tools.taskFinish(i.node.id, { outcome, summary: `finished ${outcome}` });
  }
  return {};
};

/** Each node follows the script of its key; without one, a review node passes and a work node writes `<key>.txt`. */
function harness(scripts: Record<string, Script>,
  over: Partial<Omit<GraphRunInput, 'limits'>> & { limits?: Partial<GraphLimits> } = {}) {
  const host = memoryToolHost();
  const exec = scriptedExecutor((i) => {
    const script = scripts[i.node.key ?? ''] ?? (i.node.kind === 'review' ? passReview : writeOwnFile);
    return script(i, host.handlers());
  });
  const { limits, ...rest } = over;
  const input: GraphRunInput = {
    db, repoPath: repo.dir, dataDir, taskTitle: 'Demo task', taskText: 'Build the demo.', masterVendor: 'claude',
    vendors: ['claude', 'codex'], models: {}, efforts: {}, catalog: FALLBACK, autonomy: 'edits', review: false, exec, startTools: host.start, human: headlessHuman(),
    limits: { ...DEFAULT_LIMITS, maxDepth: 2, gateFixMax: 0, checkTimeoutMs: 20_000, ...limits },
    turnTimeoutMs: 20_000, taskTimeoutMs: 60_000, signal: new AbortController().signal, ...rest,
  };
  return { host, exec, input, calls: (key: string) => exec.calls.filter((c) => c.node.key === key && c.node.kind !== 'review') };
}

const byKey = (taskId: string, key: string): NodeRecord => listNodes(db, taskId).filter((n) => n.key === key && n.kind !== 'review').at(-1)!;
const statuses = (taskId: string): [string | null, string][] =>
  listNodes(db, taskId).filter((n) => n.kind !== 'review').map((n) => [n.key, n.status]);

test('a delegating child plans two sub-nodes, they merge into its worktree, it finishes, its gate runs and it merges into the master; the master is woken once with its report', async () => {
  const wakes: string[] = [];
  const toolsets: (Toolset | undefined)[] = [];
  const replies: ToolReply[] = [];
  let kHead = '';
  let mergedIntoK: string[] = [];
  let kWake = '';
  const h = harness({
    master: master({ nodes: [lead('k', { doneCommands: [exists('k.txt', 'k-a.txt', 'k-b.txt')] })] }, wakes),
    k: async (i, tools) => {
      toolsets.push(h.host.registered().get(i.node.id));
      if (isBrief(i.prompt)) {
        // k commits work of its own first: its sub-nodes branch from its branch, not from the master's.
        fs.writeFileSync(path.join(i.node.cwd, 'k.txt'), 'k\n');
        git(i.node.cwd, 'add', 'k.txt');
        git(i.node.cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'k starts');
        kHead = git(i.node.cwd, 'rev-parse', 'HEAD');
        replies.push(await tools.planSubmit(i.node.id, { nodes: [spec('k-a'), spec('k-b')] }));
      } else if (isWake(i.prompt)) {
        kWake = i.prompt;
        mergedIntoK = ['k-a.txt', 'k-b.txt'].filter((f) => fs.existsSync(path.join(i.node.cwd, f)));
        replies.push(await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'k-a and k-b are in' }));
      }
      return { finalText: 'not the summary' };
    },
  }, { autonomy: 'full' });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(replies.map((x) => x.ok)).toEqual([true, true]);
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['k', 'done'], ['k-a', 'done'], ['k-b', 'done']]);
  const k = byKey(r.taskId, 'k');
  for (const key of ['k-a', 'k-b']) {
    expect(byKey(r.taskId, key)).toMatchObject({ parentId: k.id, depth: 2, baseCommit: kHead });
  }
  expect(mergedIntoK).toEqual(['k-a.txt', 'k-b.txt']); // merged into k's worktree before k was woken
  expect(['k.txt', 'k-a.txt', 'k-b.txt'].every((f) => fs.existsSync(path.join(repo.dir, f)))).toBe(true);
  const log = git(repo.dir, 'log', '--format=%s', 'main');
  for (const m of ['trellis: merge k-a (Title k-a)', 'trellis: merge k-b (Title k-b)', 'trellis: merge k (Title k)']) expect(log).toContain(m);

  // k's turns: the delegate tools, the task's autonomy as its role allows (the master's stays at edits), sub-agents
  // allowed, its own checks; one wake-up for both sub-nodes (barrier).
  const kCalls = h.calls('k');
  expect(kCalls.map((c) => [isBrief(c.prompt), isWake(c.prompt)])).toEqual([[true, false], [false, true]]);
  expect(toolsets).toEqual(['delegate', 'delegate']);
  expect(kCalls[0]).toMatchObject({
    resume: false, autonomy: 'full', noSubagents: false, mcp: { url: `memory://${k.id}` }, allowCommands: k.doneCommands,
  });
  expect(h.calls('master')[0]!.autonomy).toBe('edits');
  expect(kCalls[0]!.prompt).toContain('## Delegation');
  expect(kCalls[1]!.resume).toBe(true);
  expect(kWake).toContain('### k-a: Title k-a [done]');
  expect(kWake).toContain('### k-b: Title k-b [done]');
  expect(h.calls('k-a')[0]).toMatchObject({ noSubagents: true, mcp: { url: expect.stringContaining('memory://') } });

  // The master hears of k once, with the summary k gave node_finish.
  expect(h.calls('master')).toHaveLength(2);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain('### k: Title k [done]');
  expect(wakes[0]).toContain('[from: node k]\nk-a and k-b are in');
  expect(wakes[0]).not.toContain('not the summary');
  expect(wakes[0]).toContain('- k-a.txt');
  expect(k.summary).toBe('k-a and k-b are in');
  expect(countMetrics(db, r.taskId).kernel_nudge).toBe(0);
  expect(h.host.registered().size).toBe(0);
  // F6: each automatic plan approval names the plan's owner; the final merge is the task's own.
  const autos = db.prepare("SELECT node_id AS nodeId, json_extract(detail_json, '$.kind') AS kind FROM metric_events WHERE task_id = ? AND kind = 'auto_approval' ORDER BY id")
    .all(r.taskId);
  expect(autos).toEqual([{ nodeId: r.masterNodeId, kind: 'plan' }, { nodeId: k.id, kind: 'plan' }, { nodeId: null, kind: 'final_merge' }]);
}, T);

test('depth 3: a delegating node under a delegating node plans; each level merges into its parent, and the task finishes done', async () => {
  const wakes: string[] = [];
  const nodeWakes: { k: string[]; j: string[] } = { k: [], j: [] };
  /** A delegating node: plans `plan` from its brief, finishes at its first wake-up. */
  const delegating = (plan: PlanSpec, summary: string): Script => async (i, tools) => {
    if (isBrief(i.prompt)) {
      const r = await tools.planSubmit(i.node.id, plan);
      if (!r.ok) throw new Error(r.text);
    } else if (isWake(i.prompt)) {
      nodeWakes[i.node.key as 'k' | 'j'].push(i.prompt);
      const r = await tools.nodeFinish(i.node.id, { outcome: 'done', summary });
      if (!r.ok) throw new Error(r.text);
    }
    return {};
  };
  const h = harness({
    master: master({ nodes: [lead('k', { doneCommands: [exists('j-a.txt')] })] }, wakes),
    k: delegating({ nodes: [lead('j', { doneCommands: [exists('j-a.txt')] })] }, 'j is in'),
    j: delegating({ nodes: [spec('j-a')] }, 'j-a is in'),
  }, { limits: { maxDepth: 3 } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  const [k, j, jA] = ['k', 'j', 'j-a'].map((key) => byKey(r.taskId, key)) as [NodeRecord, NodeRecord, NodeRecord];
  expect([k, j, jA].map((n) => [n.key, n.depth, n.parentId, n.status, n.mayDelegate])).toEqual([
    ['k', 1, r.masterNodeId, 'done', true], ['j', 2, k.id, 'done', true], ['j-a', 3, j.id, 'done', false],
  ]);
  expect(fs.readFileSync(path.join(repo.dir, 'j-a.txt'), 'utf8')).toBe('j-a\n');
  // j-a was merged into j, j into k, k into the master, and the master into the target.
  const log = git(repo.dir, 'log', '--format=%s', 'main');
  for (const m of ['trellis: merge j-a (Title j-a)', 'trellis: merge j (Title j)', 'trellis: merge k (Title k)', 'trellis: Demo task']) {
    expect(log).toContain(m);
  }
  // Each parent was woken once, with its own child's report.
  expect(nodeWakes.j).toHaveLength(1);
  expect(nodeWakes.j[0]).toContain('### j-a: Title j-a [done]');
  expect(nodeWakes.k).toHaveLength(1);
  expect(nodeWakes.k[0]).toContain('### j: Title j [done]');
  expect(nodeWakes.k[0]).toContain('[from: node j]\nj-a is in');
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain('### k: Title k [done]');
  expect(wakes[0]).toContain('[from: node k]\nj is in');
  expect(wakes[0]).toContain('Changed files:\n- j-a.txt'); // k's changes: what its sub-plan merged into it
  expect(wakes[0]).not.toContain('### j');
  expect(h.host.registered().size).toBe(0);
}, T);

test('a delegating child that never plans just finishes: gate, merge, report', async () => {
  const wakes: string[] = [];
  saveRole(db, { ...BUILTIN_ROLES[0]!, name: 'careful-dev', title: 'Careful', maxAutonomy: 'edits' });
  const h = harness({
    master: master({ nodes: [lead('k', { role: 'careful-dev' })] }, wakes),
    k: async (i, tools) => {
      await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'k did it alone' });
      return { writes: { 'k.txt': 'k\n' } };
    },
  }, { autonomy: 'full' });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['k', 'done']]);
  expect(fs.readFileSync(path.join(repo.dir, 'k.txt'), 'utf8')).toBe('k\n');
  expect(h.calls('k')).toHaveLength(1);
  expect(h.calls('k')[0]!.autonomy).toBe('edits'); // its role caps the task's autonomy
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain('### k: Title k [done]');
  expect(wakes[0]).toContain('k did it alone');
  expect(wakes[0]).toContain('Changed files:\n- k.txt');
  expect(byKey(r.taskId, 'k').summary).toBe('k did it alone');
}, T);

test('a merge conflict among its sub-nodes goes to the delegating child, not the master', async () => {
  const wakes: string[] = [];
  const conflicts: TurnInput[] = [];
  const shared = { doneCommands: [exists('shared.txt')] };
  const h = harness({
    master: master({ nodes: [lead('k', shared)] }, wakes),
    k: async (i, tools) => {
      if (isBrief(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('k-a', shared), spec('k-b', shared)] });
      else if (isConflict(i.prompt)) {
        conflicts.push(i);
        return { writes: { 'shared.txt': 'from k-a\nfrom k-b\n' } };
      } else if (isWake(i.prompt)) await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'both are in' });
      return {};
    },
    'k-a': async () => ({ writes: { 'shared.txt': 'from k-a\n' } }),
    'k-b': async () => ({ writes: { 'shared.txt': 'from k-b\n' } }),
  });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['k', 'done'], ['k-a', 'done'], ['k-b', 'done']]);
  expect(conflicts).toHaveLength(1);
  const k = byKey(r.taskId, 'k');
  expect(conflicts[0]!.node.id).toBe(k.id);
  expect(conflicts[0]!.prompt).toMatch(/^\[from: kernel\]\nMerging the work of node "k-[ab]" into your branch produced conflicts in these files:\n- shared\.txt\n/);
  expect(h.calls('master').some((c) => isConflict(c.prompt))).toBe(false);
  expect(countMetrics(db, r.taskId).merge_conflict).toBe(1);
  expect(fs.readFileSync(path.join(repo.dir, 'shared.txt'), 'utf8')).toBe('from k-a\nfrom k-b\n');
  expect(wakes).toHaveLength(1);
}, T);

test('its turn failing fails it, cancels its open sub-nodes and wakes the master with the report', async () => {
  const wakes: string[] = [];
  let aStopped = false;
  const h = harness({
    master: master({ nodes: [lead('k')] }, wakes, 'failed'),
    k: async (i, tools) => {
      if (isBrief(i.prompt)) {
        await tools.planSubmit(i.node.id, { nodes: [spec('k-a'), spec('k-b'), spec('k-c', { dependsOn: ['k-a'] })] });
        return {};
      }
      return { ok: false, error: 'boom', exitCode: 1 }; // woken with k-b's report (no barrier) while k-a still runs
    },
    'k-a': async (i) => {
      const r = await untilAborted(i.signal);
      aStopped = true;
      return r;
    },
  }, { limits: { barrier: false } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'failed', error: 'master reported failure' });
  expect(aStopped).toBe(true);
  expect(statuses(r.taskId)).toEqual([['master', 'failed'], ['k', 'failed'], ['k-a', 'canceled'], ['k-b', 'done'], ['k-c', 'canceled']]);
  expect(byKey(r.taskId, 'k').error).toBe('boom');
  expect(byKey(r.taskId, 'k-a').error).toBe('node k failed');
  expect(byKey(r.taskId, 'k-c').error).toBe('node k failed');
  expect(h.calls('k-c')).toHaveLength(0);
  expect(h.calls('k')).toHaveLength(2);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain('### k: Title k [failed]');
  expect(wakes[0]).toContain('Error: boom');
  expect(h.host.registered().size).toBe(0);
}, T);

test('a delegating child that never finishes fails after its finish nudges; the task goes on', async () => {
  const wakes: string[] = [];
  const h = harness({
    master: master({ nodes: [spec('alpha'), lead('k')] }, wakes, 'failed'),
    k: async () => ({}),
  }, { limits: { finishNudges: 2 } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'failed', error: 'master reported failure' });
  const kCalls = h.calls('k');
  expect(kCalls).toHaveLength(3); // its brief and two nudges
  for (const c of kCalls.slice(1)) {
    expect(isFinishNudge(c.prompt)).toBe(true);
    expect(c.prompt).toContain('node_finish');
  }
  expect(byKey(r.taskId, 'k')).toMatchObject({ status: 'failed', error: 'node k did not finish' });
  expect(byKey(r.taskId, 'alpha').status).toBe('done');
  expect(countMetrics(db, r.taskId).kernel_nudge).toBe(2);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain('### alpha: Title alpha [done]');
  expect(wakes[0]).toContain('### k: Title k [failed]');
  expect(wakes[0]).toContain('Error: node k did not finish');
}, T);

test('with maxParallel 1 and depth 2 the run completes: a node waiting for its children holds no slot', async () => {
  const wakes: string[] = [];
  let active = 0;
  let peak = 0;
  const leaf: Script = async (i) => {
    active++;
    peak = Math.max(peak, active);
    await sleep(100);
    active--;
    return writeOwnFile(i);
  };
  const delegating = (sub: string): Script => async (i, tools) => {
    if (isBrief(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec(sub)] });
    else if (isWake(i.prompt)) await tools.nodeFinish(i.node.id, { outcome: 'done', summary: `${sub} is in` });
    return {};
  };
  // Two delegating nodes, each waiting for its own sub-node at some point, and a single slot.
  const h = harness({
    master: master({ nodes: [lead('k', { doneCommands: [exists('k-a.txt')] }), lead('j', { doneCommands: [exists('j-a.txt')] })] }, wakes),
    k: delegating('k-a'), j: delegating('j-a'), 'k-a': leaf, 'j-a': leaf,
  }, { limits: { maxParallel: 1 } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['k', 'done'], ['j', 'done'], ['k-a', 'done'], ['j-a', 'done']]);
  expect(['k-a.txt', 'j-a.txt'].every((f) => fs.existsSync(path.join(repo.dir, f)))).toBe(true);
  expect(peak).toBe(1);
}, T);

test('its gate failing sends the evidence into its session; after the attempts it fails and its parent gets the evidence', async () => {
  const wakes: string[] = [];
  const fixes: { input: TurnInput; toolset: Toolset | undefined }[] = [];
  const h = harness({
    master: master({ nodes: [lead('k')] }, wakes, 'failed'),
    k: async (i, tools) => {
      if (isBrief(i.prompt)) await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'nothing to show' });
      else if (isFix(i.prompt)) fixes.push({ input: i, toolset: h.host.registered().get(i.node.id) });
      return {};
    },
  }, { limits: { gateFixMax: 1 } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'failed', error: 'master reported failure' });
  const k = byKey(r.taskId, 'k');
  expect(k).toMatchObject({ status: 'failed', error: 'gate failed after 1 fix attempts' });
  expect(h.calls('k')).toHaveLength(2);
  expect(fixes).toHaveLength(1);
  expect(fixes[0]!.toolset).toBe('delegate');
  expect(fixes[0]!.input).toMatchObject({ resume: true, noSubagents: false, mcp: { url: `memory://${k.id}` } });
  expect(fixes[0]!.input.prompt).toContain("existsSync('k.txt')");
  expect(countMetrics(db, r.taskId).gate_fail).toBe(2);
  expect(wakes).toHaveLength(1);
  for (const text of ['### k: Title k [failed]', 'nothing to show', 'Done check failed', "existsSync('k.txt')", 'Error: gate failed after 1 fix attempts']) {
    expect(wakes[0]).toContain(text);
  }
}, T);

test('node_finish failed ends it as failed: its open sub-nodes are canceled, and in a fix turn of its gate no further check runs', async () => {
  const wakes: string[] = [];
  const h = harness({
    master: master({ nodes: [lead('k'), lead('j')] }, wakes, 'failed'),
    k: async (i, tools) => {
      await tools.planSubmit(i.node.id, { nodes: [spec('k-a')] });
      await tools.nodeFinish(i.node.id, { outcome: 'failed', summary: 'k gave up' });
      return {};
    },
    j: async (i, tools) => {
      if (isBrief(i.prompt)) await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'j is complete' });
      else if (isFix(i.prompt)) await tools.nodeFinish(i.node.id, { outcome: 'failed', summary: 'the check cannot pass' });
      return {};
    },
  }, { limits: { gateFixMax: 2 } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'failed', error: 'master reported failure' });
  expect(byKey(r.taskId, 'k')).toMatchObject({ status: 'failed', error: 'finished as failed: k gave up' });
  expect(byKey(r.taskId, 'k-a')).toMatchObject({ status: 'canceled', error: 'node k failed' });
  expect(h.calls('k-a')).toHaveLength(0);
  expect(byKey(r.taskId, 'j')).toMatchObject({ status: 'failed', error: 'finished as failed: the check cannot pass' });
  expect(h.calls('j')).toHaveLength(2); // its brief and one fix turn: no second fix
  expect(countMetrics(db, r.taskId).gate_fail).toBe(1); // only j's first check ran
  expect(wakes).toHaveLength(1);
  for (const text of ['### k: Title k [failed]', '[from: node k]\nk gave up', 'Error: finished as failed: k gave up',
    '### j: Title j [failed]', '[from: node j]\nthe check cannot pass', 'Error: finished as failed: the check cannot pass']) {
    expect(wakes[0]).toContain(text);
  }
  expect(wakes[0]).not.toContain('Done check failed');
}, T);

test('node_finish done in a fix turn of its gate replaces the summary of its report', async () => {
  const wakes: string[] = [];
  const h = harness({
    master: master({ nodes: [lead('k')] }, wakes),
    k: async (i, tools) => {
      if (isBrief(i.prompt)) await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'first summary' });
      else if (isFix(i.prompt)) {
        const reply = await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'second summary' });
        if (!reply.ok) throw new Error(reply.text);
        return { writes: { 'k.txt': 'k\n' }, finalText: 'fixed it' };
      }
      return {};
    },
  }, { limits: { gateFixMax: 1 } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(byKey(r.taskId, 'k')).toMatchObject({ status: 'done', summary: 'second summary' });
  expect(wakes[0]).toContain('[from: node k]\nsecond summary');
  expect(wakes[0]).not.toContain('first summary');
  expect(wakes[0]).not.toContain('fixed it');
}, T);

/** k plans g; g fails its check and k gives up: k fails while g stays `failed` below it (only open nodes are canceled). */
const failsWithG: Script = async (i, tools) => {
  if (i.node.version === 1 && isBrief(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('g')] });
  else if (i.node.version === 1 && isWake(i.prompt)) await tools.nodeFinish(i.node.id, { outcome: 'failed', summary: 'g failed' });
  else if (i.node.version > 1 && isBrief(i.prompt)) {
    // The new version does the work itself.
    await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'k did it itself' });
    return { writes: { 'k.txt': 'k\n' } };
  }
  return {};
};

test('F1: once the master reruns a delegating node whose sub-node failed, task_finish done is accepted', async () => {
  const finishes: ToolReply[] = [];
  let wakes = 0;
  const h = harness({
    master: async (i, tools) => {
      if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [lead('k')] });
      else if (isWake(i.prompt) && ++wakes === 1) {
        const r = await tools.nodeRerun(i.node.id, { key: 'k', note: 'do it yourself' });
        if (!r.ok) throw new Error(r.text);
      } else if (isWake(i.prompt)) {
        const r = await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'k is in' });
        finishes.push(r);
        if (!r.ok) await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'refused' });
      }
      return {};
    },
    k: failsWithG,
    g: async () => ({}), // never writes g.txt: its check fails
  });

  const r = await runGraphTask(h.input);

  expect(finishes).toEqual([{ ok: true, text: 'Finish accepted. End your turn now.' }]);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(listNodes(db, r.taskId).filter((n) => n.kind !== 'review').map((n) => [n.key, n.version, n.status])).toEqual([
    ['master', 1, 'done'], ['k', 1, 'failed'], ['g', 1, 'failed'], ['k', 2, 'done'],
  ]);
  expect(fs.readFileSync(path.join(repo.dir, 'k.txt'), 'utf8')).toBe('k\n');
}, T);

test('F1: once the user reverts a delegating node whose sub-node failed, task_finish done is accepted', async () => {
  const finishes: ToolReply[] = [];
  let reverted: ControlReply | undefined;
  let control: GraphControl | undefined;
  const h = harness({
    master: async (i, tools) => {
      if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [lead('k'), spec('alpha')] });
      else if (isWake(i.prompt)) {
        reverted = await control!.revert(byKey(i.node.taskId, 'k').id); // applied by the loop while this turn runs
        const r = await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'alpha is in' });
        finishes.push(r);
        if (!r.ok) await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'refused' });
      }
      return {};
    },
    k: failsWithG,
    g: async () => ({}),
  }, { onControl: (c) => { control = c; } });

  const r = await runGraphTask(h.input);

  expect(reverted).toEqual({ ok: true, text: 'Node k and the nodes below it are reverted: their worktrees and branches are removed.' });
  expect(finishes).toEqual([{ ok: true, text: 'Finish accepted. End your turn now.' }]);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(statuses(r.taskId)).toEqual([['master', 'done'], ['k', 'canceled'], ['alpha', 'done'], ['g', 'failed']]);
}, T);

test("the gate of a delegating node that led a sub-plan runs no review: its sub-nodes were reviewed", async () => {
  const wakes: string[] = [];
  const h = harness({
    master: master({ nodes: [spec('alpha'), lead('k', { doneCommands: [exists('k.txt', 'k-a.txt')] })] }, wakes),
    k: async (i, tools) => {
      if (isBrief(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('k-a')] });
      else if (isWake(i.prompt)) {
        await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'k is in' });
        return { writes: { 'k.txt': 'k\n' } };
      }
      return {};
    },
  }, { review: true, limits: { gateFixMax: 1 } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  const k = byKey(r.taskId, 'k');
  const alpha = byKey(r.taskId, 'alpha');
  const kA = byKey(r.taskId, 'k-a');
  // The run reviews (alpha and k's sub-node k-a, of the same role, were reviewed); k's gate has no review step.
  const reviews = listNodes(db, r.taskId).filter((n) => n.kind === 'review');
  expect(reviews.map((n) => [n.key, n.parentId])).toEqual([['alpha-review', alpha.id], ['k-a-review', kA.id]]);
  expect(listNodes(db, r.taskId).filter((n) => n.parentId === k.id).map((n) => n.key)).toEqual(['k-a']);
  expect(k).toMatchObject({ status: 'done', summary: 'k is in' });
  const section = (key: string): string => wakes[0]!.split('\n### ').find((s) => s.startsWith(`${key}: Title ${key} [done]`))!;
  expect(section('alpha')).toContain('Review: passed');
  expect(section('k')).not.toContain('Review:');
  expect(h.calls('k')).toHaveLength(2);
}, T);

test('F4: a delegating node that does the work itself is reviewed in its gate, and a flag goes back to it as for a leaf', async () => {
  // The done check takes file names; a red flag's evidence must be a done check, optionally with plain arguments.
  fs.writeFileSync(path.join(repo.dir, 'check.cjs'), "process.exit(process.argv.slice(2).every((f) => require('fs').existsSync(f)) ? 0 : 1);\n");
  git(repo.dir, 'add', 'check.cjs');
  git(repo.dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'test setup');
  const wakes: string[] = [];
  const kTurns: TurnInput[] = [];
  let reviews = 0;
  const h = harness({
    master: master({ nodes: [lead('k', { doneCommands: ['node check.cjs k.txt'] })] }, wakes),
    k: async (i, tools): Promise<ScriptResult> => {
      kTurns.push(i);
      if (isBrief(i.prompt)) {
        await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'k did it alone' });
        return { writes: { 'k.txt': 'k\n' } };
      }
      return { writes: { 'k-extra.txt': 'extra\n' } }; // the review's fix turn
    },
    'k-review': async (i, tools) => {
      // The first round flags a missing file with a check that fails; the second passes.
      const r = await tools.reviewSubmit(i.node.id, ++reviews === 1
        ? { reasoning: 'k-extra.txt was never written', verdict: 'changes', findings: [{
          title: 'k-extra.txt is missing', detail: 'The goal asks for k-extra.txt.', severity: 'red', command: 'node check.cjs k.txt k-extra.txt' }] }
        : PASS);
      if (!r.ok) throw new Error(`review_submit refused: ${r.text}`);
      return {};
    },
  }, { review: true, limits: { gateFixMax: 1 } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  const k = byKey(r.taskId, 'k');
  const reviewNodes = listNodes(db, r.taskId).filter((n) => n.kind === 'review');
  expect(reviewNodes.map((n) => [n.key, n.parentId, n.status])).toEqual([['k-review', k.id, 'done']]);
  expect(reviews).toBe(2);
  // The flag came back into k's own session with the reviewer's evidence, as for a leaf; k kept its delegate tools.
  expect(kTurns).toHaveLength(2);
  expect(kTurns[1]).toMatchObject({ resume: true, noSubagents: false, mcp: { url: `memory://${k.id}` } });
  expect(kTurns[1]!.prompt.startsWith('[from: kernel]\nA reviewer found problems (attempt 1 of 1):')).toBe(true);
  expect(kTurns[1]!.prompt).toContain('k-extra.txt is missing');
  expect(countMetrics(db, r.taskId).gate_fail).toBe(1);
  expect(['k.txt', 'k-extra.txt'].every((f) => fs.existsSync(path.join(repo.dir, f)))).toBe(true);
  expect(k).toMatchObject({ status: 'done', summary: 'k did it alone' });
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain('Review: passed (another vendor, 2 rounds)');
}, T);

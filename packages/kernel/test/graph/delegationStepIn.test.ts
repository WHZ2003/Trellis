import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { FALLBACK } from '../helpers/catalog.js';
import type { NodeRecord } from '../../src/core/types.js';
import type { ControlReply, GraphControl } from '../../src/graph/control.js';
import { headlessHuman, type HumanChannel } from '../../src/graph/human.js';
import type { TurnInput } from '../../src/graph/nodeRunner.js';
import { runGraphTask, type GraphRunInput } from '../../src/graph/orchestrator.js';
import type { PlanNodeSpec, PlanSpec } from '../../src/graph/plan.js';
import { chatMessage, renderChatNote, tag } from '../../src/graph/prompts.js';
import { DEFAULT_LIMITS, type GraphLimits } from '../../src/graph/scheduler.js';
import { mergeInProgress } from '../../src/git/git.js';
import { createUiHumanChannel } from '../../src/human/uiChannel.js';
import { listEntries } from '../../src/memory/store.js';
import type { ToolHandlers, ToolReply } from '../../src/mcp/toolServer.js';
import { openDb, type Db } from '../../src/store/db.js';
import { countMetrics, getNode, listHumanRequests, listNodes, setNodeSession } from '../../src/store/repo.js';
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
const gitBranches = (dir: string, pattern: string): string[] =>
  git(dir, 'branch', '--list', pattern, '--format=%(refname:short)').split('\n').filter((b) => b !== '');
/** Gate command: exits 0 when every file exists in the node's worktree. */
const exists = (...files: string[]): string =>
  `node -e "process.exit(${files.map((f) => `require('fs').existsSync('${f}')`).join('&&')}?0:1)"`;
/** Gate command that hangs for 30 s (until it is killed). */
const HANGS = 'node -e "setTimeout(()=>process.exit(1),30000)"';
const spec = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec => ({
  key, title: `Title ${key}`, goal: `Goal of ${key}`, deliverables: `${key}.txt`, doneCommands: [exists(`${key}.txt`)], ...over,
});
/** A node that may split its part into a sub-plan of its own (§7.8). */
const lead = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec => spec(key, { mayDelegate: true, ...over });
const isPlanning = (p: string): boolean => p.startsWith('[from: kernel]\nYou are the master agent');
/** A child's first prompt: its brief. */
const isBrief = (p: string): boolean => p.startsWith('[from: parent]\n## Role');
const isWake = (p: string): boolean => p.startsWith('[from: kernel]\nChild nodes have finished');
const isUser = (p: string): boolean => p.startsWith('[from: user]\n');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 20_000): Promise<void> => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await sleep(10);
  if (!cond()) throw new Error('condition not reached');
};
const untilAborted = (s: AbortSignal): Promise<ScriptResult> => new Promise((resolve) => {
  const done = (): void => resolve({ ok: false, canceled: true, exitCode: null });
  if (s.aborted) done(); else s.addEventListener('abort', done, { once: true });
});
const ok = (text: string): ControlReply => ({ ok: true, text });

type Script = (i: TurnInput, tools: ToolHandlers, control: GraphControl) => Promise<ScriptResult>;
const writeOwnFile = async (i: TurnInput): Promise<ScriptResult> =>
  ({ writes: { [`${i.node.key}.txt`]: `${i.node.key}\n` }, finalText: `wrote ${i.node.key}.txt` });
/** The node writes a memory note titled `<key> note`. */
const note = async (i: TurnInput, tools: ToolHandlers): Promise<void> => {
  const r = await tools.memoryWrite(i.node.id, { type: 'note', title: `${i.node.key} note`, body: `from ${i.node.key}` });
  if (!r.ok) throw new Error(`memory_write refused: ${r.text}`);
};
/** The master: submits `plan`, keeps each wake-up prompt in `wakes` and finishes as done at the first one. */
const master = (plan: PlanSpec, wakes: string[]): Script => async (i, tools) => {
  if (isPlanning(i.prompt)) {
    const r = await tools.planSubmit(i.node.id, plan);
    if (!r.ok) throw new Error(`plan refused: ${r.text}`);
  } else if (isWake(i.prompt)) {
    wakes.push(i.prompt);
    await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'finished done' });
  }
  return {};
};

/**
 * Each node follows the script of its key; a node without one writes `<key>.txt`. Nodes store their session id as
 * their turn starts (as the CLI executor does); every session the run closes is recorded in `released`.
 */
function harness(scripts: Record<string, Script>,
  over: Partial<Omit<GraphRunInput, 'limits'>> & { limits?: Partial<GraphLimits> } = {}) {
  const host = memoryToolHost();
  let control: GraphControl | undefined;
  const released = new Set<string>();
  const exec = scriptedExecutor((i) => {
    setNodeSession(db, i.node.id, `s-${i.node.key}-v${i.node.version}`);
    return (scripts[i.node.key ?? ''] ?? writeOwnFile)(i, host.handlers(), control!);
  });
  exec.release = async (id) => { released.add(id); };
  const { limits, ...rest } = over;
  const input: GraphRunInput = {
    db, repoPath: repo.dir, dataDir, taskTitle: 'Demo task', taskText: 'Build the demo.', masterVendor: 'claude',
    vendors: ['claude', 'codex'], models: {}, efforts: {}, catalog: FALLBACK, autonomy: 'edits', review: false, exec, startTools: host.start, human: headlessHuman(),
    limits: { ...DEFAULT_LIMITS, maxDepth: 2, gateFixMax: 0, checkTimeoutMs: 40_000, ...limits },
    turnTimeoutMs: 40_000, taskTimeoutMs: 90_000, signal: new AbortController().signal,
    onControl: (c) => { control = c; }, ...rest,
  };
  const calls = (key: string): TurnInput[] => exec.calls.filter((c) => c.node.key === key);
  /** The latest version of the node with `key`, as stored now; undefined before it has had a turn. */
  const nodeIf = (key: string): NodeRecord | undefined => {
    const id = calls(key).at(-1)?.node.id;
    return id === undefined ? undefined : getNode(db, id);
  };
  const node = (key: string): NodeRecord => {
    const n = nodeIf(key);
    if (!n) throw new Error(`node ${key} never ran`);
    return n;
  };
  return { host, exec, input, released, calls, node, nodeIf, control: (): GraphControl => control! };
}

const byKey = (taskId: string, key: string): NodeRecord[] => listNodes(db, taskId).filter((n) => n.key === key && n.kind !== 'review');
const quarantined = (): string[] => listEntries(db, { statuses: ['quarantined'] }).map((e) => e.title).sort();

test('a message to a delegating node reaches it as its next turn', async () => {
  const wakes: string[] = [];
  const replies: Record<string, ControlReply> = {};
  const kTurns: string[] = [];
  let release!: () => void;
  const go = new Promise<void>((r) => { release = r; });
  const h = harness({
    master: master({ nodes: [lead('k', { doneCommands: [exists('k-a.txt')] })] }, wakes),
    k: async (i, tools, control) => {
      kTurns.push(i.prompt);
      if (isBrief(i.prompt)) {
        await tools.planSubmit(i.node.id, { nodes: [spec('k-a')] });
        replies.busy = await control.message(i.node.id, 'use sqlite'); // its turn is in flight
      } else if (isWake(i.prompt)) await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'k-a is in' });
      return {};
    },
    'k-a': async (i) => {
      await go;
      return writeOwnFile(i);
    },
  });

  const run = runGraphTask(h.input);
  await until(() => kTurns.length === 2);
  await sleep(150); // the turn with its mail has ended: it waits for k-a, idle
  replies.idle = await h.control().message(h.node('k').id, 'add a README');
  await until(() => kTurns.length === 3);
  release();
  const r = await run;

  expect(replies).toEqual({
    busy: ok('Node k gets your message when its current turn ends.'), idle: ok('Node k is woken with your message.'),
  });
  expect(kTurns.slice(1)).toEqual([tag('user', 'use sqlite'), tag('user', 'add a README'), expect.stringMatching(/^\[from: kernel\]\nChild nodes have finished/)]);
  expect(h.calls('k').slice(1).map((c) => c.resume)).toEqual([true, true, true]);
  // Its own parent, the master, hears of the exchange at its next wake-up.
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain(renderChatNote([chatMessage('k', 'use sqlite'), chatMessage('k', 'add a README')]));
  expect(countMetrics(db, r.taskId).human_nudge).toBe(2);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('retune works on a delegating node while the task runs: its next turn uses the new values and resumes its session', async () => {
  const wakes: string[] = [];
  let retune: ControlReply | undefined;
  let release!: () => void;
  const go = new Promise<void>((r) => { release = r; });
  const h = harness({
    master: master({ nodes: [lead('k', { doneCommands: [exists('k-a.txt')] })] }, wakes),
    k: async (i, tools) => {
      if (isBrief(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('k-a')] });
      else if (isWake(i.prompt)) await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'k-a is in' });
      return {};
    },
    'k-a': async (i) => {
      await go;
      return writeOwnFile(i);
    },
  });

  const run = runGraphTask(h.input);
  await until(() => h.calls('k').length === 1);
  await sleep(150); // its first turn has ended: it waits for k-a
  retune = await h.control().retune(h.node('k').id, { model: 'opus', effort: 'high' });
  release();
  const r = await run;

  expect(retune).toEqual(ok('Node k uses model opus, effort high from its next turn; its work and conversation are kept.'));
  const [first, next] = h.calls('k');
  expect(first!.node).toMatchObject({ model: null, effort: null });
  expect(next!.node).toMatchObject({ model: 'opus', effort: 'high', sessionId: expect.stringMatching(/^s-k/) });
  expect(next!.resume).toBe(true);
  expect(wakes[0]).toContain('The user switched k to model opus, effort high, keeping its work.');
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test("the user's exchange with a grandchild is noted for the grandchild's own parent, not for the master", async () => {
  const wakes: string[] = [];
  let kWake = '';
  const h = harness({
    master: master({ nodes: [lead('k', { doneCommands: [exists('k-a.txt')] })] }, wakes),
    k: async (i, tools) => {
      if (isBrief(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('k-a')] });
      else if (isWake(i.prompt)) {
        kWake = i.prompt;
        await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'k-a is in' });
      }
      return {};
    },
    'k-a': async (i) => (i.prompt.endsWith(tag('user', 'hello k-a')) ? writeOwnFile(i) : untilAborted(i.signal)),
  });

  const run = runGraphTask(h.input);
  await until(() => h.calls('k-a').length === 1);
  const reply = await h.control().message(h.node('k-a').id, 'hello k-a');
  const r = await run;

  expect(reply).toEqual(ok('Node k-a continues with your message.'));
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(kWake).toContain(renderChatNote([chatMessage('k-a', 'hello k-a')]));
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).not.toContain('hello k-a');
  expect(wakes[0]).not.toContain('The user talked to your child nodes');
}, T);

test('pause and resume of a delegating node are refused with the text above', async () => {
  const wakes: string[] = [];
  const replies: Record<string, ControlReply> = {};
  const h = harness({
    master: master({ nodes: [lead('k', { doneCommands: [exists('k-a.txt')] })] }, wakes),
    k: async (i, tools, control) => {
      if (isBrief(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('k-a')] });
      else if (isWake(i.prompt)) {
        await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'k-a is in' });
        // From here on k and everything below it is finishing (its gate runs next).
        replies.finishingK = await control.message(i.node.id, 'one more thing');
        replies.finishingKa = await control.rerun(h.node('k-a').id, {});
      }
      return {};
    },
    'k-a': async (i) => (i.prompt.endsWith(tag('user', 'Continue.')) ? writeOwnFile(i) : untilAborted(i.signal)),
  });

  const run = runGraphTask(h.input);
  await until(() => h.calls('k-a').length === 1);
  const k = h.node('k');
  const kA = h.node('k-a');
  replies.pauseK = await h.control().pause(k.id);
  replies.resumeK = await h.control().resume(k.id);
  // What the refusal says works: its sub-nodes can be paused and resumed.
  replies.pauseKa = await h.control().pause(kA.id);
  replies.resumeKa = await h.control().resume(kA.id);
  const r = await run;

  const refused = { ok: false, text: 'Node k leads sub-nodes: pause them instead, or revert it.' };
  expect(replies).toEqual({
    pauseK: refused, resumeK: refused, pauseKa: ok('Node k-a is paused.'), resumeKa: ok('Node k-a continues.'),
    finishingK: { ok: false, text: 'node k is finishing' }, finishingKa: { ok: false, text: 'node k is finishing' },
  });
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(h.calls('k')).toHaveLength(2); // its brief and its wake-up: nothing came of the refused controls
  expect(h.calls('k-a')).toHaveLength(2);
}, T);

test('reverting a delegating node cancels its whole subtree, removes their worktrees and branches, and quarantines their memory', async () => {
  // Interactive, so that j-a's question stays open; plans and approvals are granted at once.
  const human: HumanChannel = {
    ...createUiHumanChannel(db), headless: false, approve: async () => true, reviewPlan: async (_c, plan) => ({ decision: 'approve', plan }),
  };
  const wakes: string[] = [];
  let bStopped = false;
  const h = harness({
    master: master({ nodes: [lead('k')] }, wakes),
    k: async (i, tools) => {
      if (isBrief(i.prompt)) {
        await note(i, tools);
        await tools.planSubmit(i.node.id, { nodes: [spec('k-a'), spec('k-b'), lead('j')] });
      }
      return {};
    },
    'k-b': async (i) => {
      const r = await untilAborted(i.signal);
      bStopped = true;
      return r;
    },
    j: async (i, tools) => {
      if (isBrief(i.prompt)) {
        await note(i, tools);
        await tools.planSubmit(i.node.id, { nodes: [spec('j-a')] });
      }
      return {};
    },
    'j-a': async (i, tools) => {
      await note(i, tools);
      await tools.askHuman(i.node.id, { question: 'Which port?' });
      return {};
    },
  }, { human, limits: { maxDepth: 3, maxParallel: 4 } });

  const run = runGraphTask(h.input);
  await until(() => h.calls('k-b').length === 1 && h.nodeIf('k-a')?.status === 'done' && h.nodeIf('j-a')?.status === 'waiting_input'
    && listHumanRequests(db, h.node('j-a').taskId, 'open').some((q) => q.kind === 'question'));
  const [k, kA, kB, j, jA] = ['k', 'k-a', 'k-b', 'j', 'j-a'].map((key) => h.node(key)) as [NodeRecord, NodeRecord, NodeRecord, NodeRecord, NodeRecord];
  const reply = await h.control().revert(k.id);
  // As the reply comes: every level has stopped and its work is gone.
  const now = (n: NodeRecord): [string | null, string, string | null] => {
    const x = getNode(db, n.id)!;
    return [x.key, x.status, x.error];
  };
  expect(reply).toEqual(ok('Node k and the nodes below it are reverted: their worktrees and branches are removed.'));
  expect(bStopped).toBe(true);
  expect([k, kA, kB, j, jA].map(now)).toEqual([
    ['k', 'canceled', 'reverted by the user'], ['k-a', 'done', null], ['k-b', 'canceled', 'reverted by the user'],
    ['j', 'canceled', 'reverted by the user'], ['j-a', 'canceled', 'reverted by the user'],
  ]);
  for (const n of [k, kA, kB, j, jA]) expect(fs.existsSync(n.cwd)).toBe(false);
  expect(gitBranches(repo.dir, 'trellis/*')).toEqual([`trellis/${k.taskId.slice(0, 8)}/master-v1`]);
  expect(listHumanRequests(db, k.taskId, 'open')).toEqual([]); // j-a's question is withdrawn
  expect(quarantined()).toEqual(['j note', 'j-a note', 'k note']);
  for (const n of [k, j, jA]) expect(h.host.registered().has(n.id)).toBe(false); // no coordinator, no tools left

  const r = await run;
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(fs.existsSync(path.join(repo.dir, 'k-a.txt'))).toBe(false);
  // The master is woken once, with the revert report and the note on it.
  expect(wakes).toHaveLength(1);
  for (const text of ['### k: Title k [canceled]', 'Error: reverted by the user',
    'The user reverted k and the nodes below it: their worktrees and branches were removed and their work discarded.']) {
    expect(wakes[0]).toContain(text);
  }
  expect(h.calls('j-a')).toHaveLength(1);
  for (const n of listNodes(db, r.taskId)) expect(h.released.has(n.id)).toBe(true);
}, T);

test('rerunning a delegating node while its sub-nodes run cancels them and starts the new version fresh', async () => {
  const wakes: string[] = [];
  let bStopped = false;
  let bNoted = false;
  const v2: { input: TurnInput; reply: ToolReply }[] = [];
  const h = harness({
    master: master({ nodes: [lead('k', { doneCommands: [exists('k2-a.txt')] })] }, wakes),
    k: async (i, tools) => {
      if (i.node.version === 2) {
        if (isBrief(i.prompt)) v2.push({ input: i, reply: await tools.planSubmit(i.node.id, { nodes: [spec('k2-a')] }) });
        else if (isWake(i.prompt)) v2.push({ input: i, reply: await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'k2-a is in' }) });
      } else if (isBrief(i.prompt)) {
        await note(i, tools);
        await tools.planSubmit(i.node.id, { nodes: [spec('k-a'), spec('k-b')] });
      }
      return {};
    },
    'k-b': async (i, tools) => {
      await note(i, tools);
      bNoted = true;
      const r = await untilAborted(i.signal);
      bStopped = true;
      return r;
    },
  });

  const run = runGraphTask(h.input);
  await until(() => bNoted && h.nodeIf('k-a')?.status === 'done');
  const [k1, kA, kB] = ['k', 'k-a', 'k-b'].map((key) => h.node(key)) as [NodeRecord, NodeRecord, NodeRecord];
  const reply = await h.control().rerun(k1.id, { note: 'start over' });
  const now = (n: NodeRecord): [string | null, string, string | null] => {
    const x = getNode(db, n.id)!;
    return [x.key, x.status, x.error];
  };
  expect(reply).toEqual(ok('Node k runs again as version 2.'));
  expect(bStopped).toBe(true);
  expect([k1, kA, kB].map(now)).toEqual([
    ['k', 'canceled', 'replaced by a new version'], ['k-a', 'done', null], ['k-b', 'canceled', 'reverted by the user'],
  ]);
  // k-b's work is gone as in a revert; the old version keeps its own (with k-a's merged in), as a rerun does.
  expect(fs.existsSync(kB.cwd)).toBe(false);
  expect(fs.existsSync(k1.cwd)).toBe(true);
  expect(fs.existsSync(path.join(k1.cwd, 'k-a.txt'))).toBe(true);
  const branches = gitBranches(repo.dir, 'trellis/*');
  expect(branches).not.toContain(kB.branch);
  expect(branches).toContain(k1.branch);
  expect(quarantined()).toEqual(['k-b note']);
  expect(h.host.registered().has(k1.id)).toBe(false);

  const r = await run;
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  // The new version starts afresh from its brief and plans again.
  const k2 = byKey(r.taskId, 'k').find((n) => n.version === 2)!;
  expect(k2).toMatchObject({ status: 'done', supersedes: k1.id, mayDelegate: true, depth: 1, summary: 'k2-a is in' });
  expect(v2.map((x) => x.reply.ok)).toEqual([true, true]);
  expect(v2[0]!.input).toMatchObject({ resume: false });
  expect(v2[0]!.input.prompt).toContain(tag('user', 'start over'));
  expect(v2[0]!.input.prompt).toContain('The previous attempt (version 1) was stopped before it finished');
  expect(byKey(r.taskId, 'k2-a')[0]!.parentId).toBe(k2.id);
  expect(fs.existsSync(path.join(repo.dir, 'k2-a.txt'))).toBe(true);
  expect(fs.existsSync(path.join(repo.dir, 'k-a.txt'))).toBe(false);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain('### k: Title k [done]');
}, T);

test("a parent's node_rerun that arrives while the user's rerun of a delegating node tears its subtree down makes no second version", async () => {
  const wakes: string[] = [];
  let masterRerun: ToolReply | undefined;
  let tearingDown!: () => void;
  const inTeardown = new Promise<void>((r) => { tearingDown = r; });
  let masterDone!: () => void;
  const masterCalled = new Promise<void>((r) => { masterDone = r; });
  const h = harness({
    master: async (i, tools) => {
      if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [lead('k', { doneCommands: [exists('k2-a.txt')] })] });
      else if (isUser(i.prompt)) {
        // The master's turn is in flight while the user's rerun waits for k's subtree to stop.
        await inTeardown;
        masterRerun = await tools.nodeRerun(i.node.id, { key: 'k', note: 'the master reruns it too' });
        masterDone();
      } else if (isWake(i.prompt)) {
        wakes.push(i.prompt);
        await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'finished done' });
      }
      return {};
    },
    k: async (i, tools) => {
      if (i.node.version === 1 && isBrief(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('k-a')] });
      else if (i.node.version > 1 && isBrief(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec(`k${i.node.version}-a`)] });
      else if (isWake(i.prompt)) await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'k is in' });
      return {};
    },
    'k-a': async (i) => untilAborted(i.signal),
  });
  let k1 = '';
  // Closing k's session is part of the teardown: it waits until the master's node_rerun has been answered.
  h.exec.release = async (id) => {
    h.released.add(id);
    if (id !== k1) return;
    tearingDown();
    await masterCalled;
  };

  const run = runGraphTask(h.input);
  await until(() => h.calls('k-a').length === 1 && h.calls('k').length === 1);
  expect((await h.control().message(h.node('master').id, 'check k')).ok).toBe(true);
  await until(() => h.calls('master').some((c) => isUser(c.prompt)));
  k1 = h.node('k').id;
  const reply = await h.control().rerun(k1, { note: 'start over' });
  const r = await run;

  expect(reply).toEqual(ok('Node k runs again as version 2.'));
  expect(masterRerun).toEqual({ ok: false, text: 'node k is queued; node_rerun works only on failed, done or canceled nodes' });
  const ks = byKey(r.taskId, 'k');
  expect(ks.map((n) => [n.version, n.status, n.supersedes])).toEqual([[1, 'canceled', null], [2, 'done', k1]]);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(wakes).toHaveLength(1);
}, T);

test('canceling the task stops every level; its worktrees and branches are kept for inspection, as at depth 1', async () => {
  const stopped: string[] = [];
  const block = async (i: TurnInput): Promise<ScriptResult> => {
    const r = await untilAborted(i.signal);
    stopped.push(i.node.key!);
    return r;
  };
  const parent = (plan: PlanSpec, first: (p: string) => boolean): Script => async (i, tools) => {
    if (first(i.prompt)) await tools.planSubmit(i.node.id, plan);
    else if (isUser(i.prompt)) return block(i);
    return {};
  };
  const h = harness({
    master: parent({ nodes: [lead('k')] }, isPlanning),
    k: parent({ nodes: [spec('k-a', { doneCommands: [HANGS] }), lead('j')] }, isBrief),
    j: parent({ nodes: [spec('j-a')] }, isBrief),
    'j-a': block,
  }, { limits: { maxDepth: 3, maxParallel: 4 } });

  const run = runGraphTask(h.input);
  await until(() => h.calls('j-a').length === 1 && h.nodeIf('k-a')?.status === 'verifying');
  // A turn in flight at depths 0, 1 and 2, k-a's gate at depth 2 and j-a's run at depth 3.
  for (const key of ['master', 'k', 'j']) expect((await h.control().message(h.node(key).id, 'status?')).ok).toBe(true);
  await until(() => ['master', 'k', 'j'].every((key) => h.calls(key).some((c) => isUser(c.prompt))));
  await sleep(200);
  const t0 = Date.now();
  h.control().cancel();
  const r = await run;

  expect(Date.now() - t0).toBeLessThan(20_000); // k-a's check (30 s) was stopped too
  expect(r).toMatchObject({ status: 'canceled', mergedToTarget: false, keptWorktrees: true });
  expect(stopped.sort()).toEqual(['j', 'j-a', 'k', 'master']);
  const nodes = listNodes(db, r.taskId);
  expect(nodes.map((n) => [n.key, n.status])).toEqual([
    ['master', 'canceled'], ['k', 'canceled'], ['k-a', 'canceled'], ['j', 'canceled'], ['j-a', 'canceled'],
  ]);
  for (const n of nodes) expect(h.released.has(n.id)).toBe(true);
  expect(h.host.registered().size).toBe(0);
  for (const n of nodes) expect(fs.existsSync(n.cwd)).toBe(true);
  expect(gitBranches(repo.dir, 'trellis/*')).toHaveLength(5);
  expect(git(repo.dir, 'rev-parse', 'main')).toBe(repo.head);
}, T);

test('a failed delegating node reopened by its parent leads again: it extends its sub-plan with node_add, and its first turn holds a slot', async () => {
  let masterWakes = 0;
  let kWakes = 0;
  const kReplies: Record<string, ToolReply> = {};
  let active = 0;
  let peak = 0;
  const timed = async (f: () => Promise<ScriptResult>): Promise<ScriptResult> => {
    peak = Math.max(peak, ++active);
    await sleep(150);
    active--;
    return f();
  };
  const must = (r: ToolReply): void => { if (!r.ok) throw new Error(r.text); };
  const h = harness({
    master: async (i, tools) => {
      if (isPlanning(i.prompt)) must(await tools.planSubmit(i.node.id, { nodes: [lead('k', { doneCommands: [exists('k-a.txt', 'k-b.txt')] })] }));
      else if (isWake(i.prompt) && ++masterWakes === 1) {
        must(await tools.nodeMessage(i.node.id, { key: 'k', message: 'try again with k-b' }));
        must(await tools.nodeAdd(i.node.id, { nodes: [spec('y')] }));
      } else if (isWake(i.prompt)) must(await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'all in' }));
      return {};
    },
    k: async (i, tools) => {
      if (isBrief(i.prompt)) must(await tools.planSubmit(i.node.id, { nodes: [spec('k-a')] }));
      else if (i.prompt === tag('parent', 'try again with k-b')) {
        return timed(async () => {
          kReplies.toolset = { ok: true, text: h.host.registered().get(i.node.id) ?? '' };
          kReplies.plan = await tools.planSubmit(i.node.id, { nodes: [spec('k-c')] });
          kReplies.add = await tools.nodeAdd(i.node.id, { nodes: [spec('k-b')] });
          return {};
        });
      } else if (isWake(i.prompt)) {
        must(await tools.nodeFinish(i.node.id, ++kWakes === 1 ? { outcome: 'failed', summary: 'gave up' } : { outcome: 'done', summary: 'k-a and k-b are in' }));
      }
      return {};
    },
    y: (i) => timed(() => writeOwnFile(i)),
  }, { limits: { maxParallel: 1 } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(kReplies).toEqual({
    toolset: ok('delegate'),
    plan: { ok: false, text: 'a plan was already accepted; use node_add' },
    add: ok('Added 1 node(s): k-b. They start after your turn ends; you will be woken with their reports.'),
  });
  expect(listNodes(db, r.taskId).map((n) => [n.key, n.status])).toEqual([
    ['master', 'done'], ['k', 'done'], ['k-a', 'done'], ['y', 'done'], ['k-b', 'done'],
  ]);
  const kCalls = h.calls('k');
  expect(kCalls.map((c) => c.resume)).toEqual([false, true, true, true]);
  expect(kCalls[2]!.prompt).toBe(tag('parent', 'try again with k-b'));
  expect(peak).toBe(1); // y waited for the slot k's first turn after the reopen held
  expect(['k-a.txt', 'k-b.txt', 'y.txt'].every((f) => fs.existsSync(path.join(repo.dir, f)))).toBe(true);
}, T);

test("rerunning a delegating node in its conflict turn aborts the merge in its kept worktree only once that turn's process is gone", async () => {
  const wakes: string[] = [];
  const notices: string[] = [];
  const shared = { doneCommands: [exists('shared.txt')] };
  const isConflict = (p: string): boolean => p.startsWith('[from: kernel]\nMerging the work of node');
  const h = harness({
    master: master({ nodes: [lead('k', { doneCommands: [exists('k.txt')] })] }, wakes),
    k: async (i, tools) => {
      if (i.node.version === 1 && isBrief(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('k-a', shared), spec('k-b', shared)] });
      else if (i.node.version === 1 && isConflict(i.prompt)) return untilAborted(i.signal); // the user reruns k meanwhile
      else if (i.node.version === 2 && isBrief(i.prompt)) {
        await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'k v2 is in' });
        return { writes: { 'k.txt': 'k\n' } };
      }
      return {};
    },
    'k-a': async () => ({ writes: { 'shared.txt': 'from k-a\n' } }),
    'k-b': async () => ({ writes: { 'shared.txt': 'from k-b\n' } }),
  }, { onNotice: (t) => notices.push(t) });
  // A real CLI stops a moment after its turn is aborted: here k's conflict turn holds its worktree's index lock for 300 ms
  // after the abort before its process is gone (its turn settles only then).
  const run1 = h.exec.run.bind(h.exec);
  h.exec.run = async (i) => {
    if (!(i.node.key === 'k' && i.node.version === 1 && isConflict(i.prompt))) return run1(i);
    const lock = path.resolve(i.node.cwd, git(i.node.cwd, 'rev-parse', '--git-path', 'index.lock'));
    const out = await run1(i);
    fs.writeFileSync(lock, '');
    await sleep(300);
    fs.rmSync(lock, { force: true });
    return out;
  };

  const run = runGraphTask(h.input);
  await until(() => h.calls('k').some((c) => isConflict(c.prompt)));
  const k1 = h.node('k');
  expect(await mergeInProgress(k1.cwd)).toBe(true); // the merge waits in k's worktree for k to resolve it
  const reply = await h.control().rerun(k1.id, { note: 'start over' });
  // As the reply comes, the old version keeps its worktree, with the merge it was resolving aborted.
  const kept = { exists: fs.existsSync(k1.cwd), merging: await mergeInProgress(k1.cwd) };
  const r = await run;

  expect(reply).toEqual(ok('Node k runs again as version 2.'));
  expect(kept).toEqual({ exists: true, merging: false });
  expect(notices.filter((t) => t.includes('could not abort'))).toEqual([]);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(byKey(r.taskId, 'k').map((n) => [n.version, n.status])).toEqual([[1, 'canceled'], [2, 'done']]);
}, T);

test('F7: a delegating node that asks the user in a fix turn of its gate waits for the answer, then its gate goes on with it', async () => {
  // Interactive: plans and approvals are granted at once; the question waits for the test's answer.
  const ch = createUiHumanChannel(db);
  const human: HumanChannel = { ...ch, approve: async () => true, reviewPlan: async (_c, plan) => ({ decision: 'approve', plan }) };
  const wakes: string[] = [];
  const asked: ToolReply[] = [];
  const h = harness({
    master: master({ nodes: [lead('k')] }, wakes),
    k: async (i, tools) => {
      if (isBrief(i.prompt)) await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'k is in' }); // k.txt is missing
      else if (i.prompt.startsWith('[from: kernel]\nYour done checks failed')) asked.push(await tools.askHuman(i.node.id, { question: 'Which name?' }));
      else if (i.prompt.includes(tag('user', 'call it k.txt'))) return writeOwnFile(i);
      return {};
    },
  }, { human, limits: { gateFixMax: 2 } });

  const run = runGraphTask(h.input);
  await until(() => h.calls('k').length === 2 && listHumanRequests(db, h.node('k').taskId, 'open').some((q) => q.kind === 'question'));
  await sleep(300); // its fix turn has ended: with its question open, the gate waits for the answer
  const k = h.node('k');
  const meanwhile = { status: k.status, gateFails: countMetrics(db, k.taskId).gate_fail, turns: h.calls('k').length };
  const question = listHumanRequests(db, k.taskId, 'open').find((q) => q.kind === 'question')!;
  expect(question.nodeId).toBe(k.id);
  ch.respond(question.id, { answer: 'call it k.txt' });
  const r = await run;

  expect(asked).toEqual([{ ok: true, text: 'Your question was sent to the user. End your turn now; you will be resumed with the answer.' }]);
  expect(meanwhile).toEqual({ status: 'waiting_input', gateFails: 1, turns: 2 });
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  // Its gate went on in its own session with the answer, with its delegate tools, and passed.
  const kCalls = h.calls('k');
  expect(kCalls).toHaveLength(3);
  expect(kCalls[2]).toMatchObject({ resume: true, noSubagents: false });
  expect(kCalls[2]!.prompt).toContain('You asked the user: Which name?');
  expect(kCalls[2]!.prompt).toContain(tag('user', 'call it k.txt'));
  expect(h.host.registered().get(k.id)).toBeUndefined();
  expect(countMetrics(db, r.taskId).gate_fail).toBe(1);
  expect(byKey(r.taskId, 'k')[0]).toMatchObject({ status: 'done', summary: 'k is in' });
  expect(fs.readFileSync(path.join(repo.dir, 'k.txt'), 'utf8')).toBe('k\n');
  expect(wakes).toHaveLength(1);
}, T);

test("a sub-node its delegating parent reopened in its turn in flight names that parent's turn when it refuses a control", async () => {
  const wakes: string[] = [];
  const replies: ControlReply[] = [];
  let kWakes = 0;
  const h = harness({
    master: master({ nodes: [lead('k', { doneCommands: [exists('k-a.txt')] })] }, wakes),
    k: async (i, tools, control) => {
      if (isBrief(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('k-a')] });
      else if (isWake(i.prompt) && ++kWakes === 1) {
        const r = await tools.nodeMessage(i.node.id, { key: 'k-a', message: 'write k-a.txt' });
        if (!r.ok) throw new Error(r.text);
        // k-a is `running` again but continues only once this turn ends.
        replies.push(await control.pause(h.node('k-a').id));
      } else if (isWake(i.prompt)) await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'k-a is in' });
      return {};
    },
    'k-a': async (i) => (i.prompt === tag('parent', 'write k-a.txt') ? writeOwnFile(i) : {}), // its first check fails
  });

  const r = await runGraphTask(h.input);

  expect(replies).toEqual([{ ok: false, text: "node k-a continues after node k's turn; try again then" }]);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
}, T);

test('the sub-nodes of a delegating node that has ended refuse controls until it leads again', async () => {
  const wakes: string[] = [];
  const replies: Record<string, ControlReply> = {};
  let kWakes = 0;
  let release!: () => void;
  const go = new Promise<void>((r) => { release = r; });
  const h = harness({
    master: master({ nodes: [lead('k', { doneCommands: [exists('k-a.txt')] }), spec('slow')] }, wakes),
    k: async (i, tools, control) => {
      if (isBrief(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('k-a')] });
      else if (i.prompt === tag('user', 'check k-a again')) replies.leading = await control.message(h.node('k-a').id, 'add a line');
      else if (isWake(i.prompt)) await tools.nodeFinish(i.node.id, { outcome: 'done', summary: `k-a is in (${++kWakes})` });
      return {};
    },
    'k-a': async (i) => (i.prompt.endsWith(tag('user', 'add a line')) ? { writes: { 'k-a.txt': 'k-a\nmore\n' } } : writeOwnFile(i)),
    slow: async (i) => {
      await go;
      return writeOwnFile(i);
    },
  });

  const run = runGraphTask(h.input);
  await until(() => h.nodeIf('k')?.status === 'done');
  const kA = h.node('k-a');
  replies.message = await h.control().message(kA.id, 'add a line');
  replies.rerun = await h.control().rerun(kA.id, {});
  replies.revert = await h.control().revert(kA.id);
  replies.reopen = await h.control().message(h.node('k').id, 'check k-a again');
  await until(() => kWakes === 2);
  release();
  const r = await run;

  const refused = { ok: false, text: 'node k-a belongs to node k, which leads no sub-plan now; act on k instead' };
  expect(replies).toEqual({
    message: refused, rerun: refused, revert: refused, reopen: ok('Node k is reopened with your message.'),
    leading: ok('Node k-a is reopened with your message.'),
  });
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(listNodes(db, r.taskId).map((n) => [n.key, n.status])).toEqual([['master', 'done'], ['k', 'done'], ['slow', 'done'], ['k-a', 'done']]);
  expect(fs.readFileSync(path.join(repo.dir, 'k-a.txt'), 'utf8')).toBe('k-a\nmore\n');
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain('k-a is in (2)');
}, T);

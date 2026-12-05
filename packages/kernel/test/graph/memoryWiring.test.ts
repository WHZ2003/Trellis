import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { FALLBACK } from '../helpers/catalog.js';
import type { GraphControl } from '../../src/graph/control.js';
import * as lifecycle from '../../src/memory/lifecycle.js';
import type { InterjectResult } from '../../src/adapters/session.js';
import type { AgentEvent } from '../../src/core/types.js';
import { headlessHuman } from '../../src/graph/human.js';
import type { TurnExecutor, TurnInput } from '../../src/graph/nodeRunner.js';
import { runGraphTask, type GraphRunInput } from '../../src/graph/orchestrator.js';
import type { PlanNodeSpec, PlanSpec } from '../../src/graph/plan.js';
import { renderBrief, renderPlannerPrompt, tag } from '../../src/graph/prompts.js';
import { DEFAULT_LIMITS } from '../../src/graph/scheduler.js';
import type { ToolHandlers, ToolReply } from '../../src/mcp/toolServer.js';
import { selectForTouch } from '../../src/memory/select.js';
import { getEntry, insertEntry, listEntries, listProposals, type NewEntry } from '../../src/memory/store.js';
import type { MemoryEntry } from '../../src/memory/types.js';
import { openDb, type Db } from '../../src/store/db.js';
import { getNode, listEvents, listNodes } from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo } from '../helpers/gitRepo.js';
import { memoryToolHost, scriptedExecutor, type ScriptResult } from '../helpers/graphHarness.js';

const failStatus = vi.hoisted(() => ({ on: false }));
vi.mock('../../src/store/repo.js', async (orig) => {
  const actual = await orig<typeof import('../../src/store/repo.js')>();
  return {
    ...actual,
    setTaskStatus: (...a: Parameters<typeof actual.setTaskStatus>): void => {
      if (failStatus.on) throw new Error('status store down');
      actual.setTaskStatus(...a);
    },
  };
});
vi.mock('../../src/memory/lifecycle.js', async (orig) => {
  const actual = await orig<typeof import('../../src/memory/lifecycle.js')>();
  return { ...actual, endTaskMemory: vi.fn(actual.endTaskMemory) };
});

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

/** Gate command: exits 0 when every file exists in the node's worktree. */
const exists = (...files: string[]): string =>
  `node -e "process.exit(${files.map((f) => `require('fs').existsSync('${f}')`).join('&&')}?0:1)"`;
const spec = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec => ({
  key, title: `Title ${key}`, goal: `Goal of ${key}`, deliverables: `${key}.txt`, doneCommands: [exists(`${key}.txt`)], ...over,
});
// A Codex master's planning prompt starts with the memory core block, so it is recognised by content.
const isPlanning = (p: string): boolean => p.includes('[from: kernel]\nYou are the master agent');
const isWake = (p: string): boolean => p.startsWith('[from: kernel]\nChild nodes have finished');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await sleep(10);
};
const writeOwnFile = async (i: TurnInput): Promise<ScriptResult> =>
  ({ writes: { [`${i.node.key}.txt`]: `${i.node.key}\n` }, finalText: `wrote ${i.node.key}.txt` });

const src = { nodeId: null, nodeKey: null, cli: null, sessionId: null, userWords: 'use newApi, never oldApi' };
/** A correction the user confirmed (project scope), triggered by files under src/auth/. */
const correction = (o: Partial<NewEntry> = {}): NewEntry => ({
  type: 'correction', scope: 'project', taskId: null, title: 'Use newApi', body: '', source: src,
  correction: { wrong: 'use `oldApi()`', right: 'use `newApi()`' },
  triggers: { paths: ['src/auth/**'], symbols: [], keywords: [] }, ...o,
});
const shellCat = (file: string): AgentEvent => ({ kind: 'tool_call', id: `t-${file}`, name: 'shell', input: { command: ['cat', file] } });
const STEER_INTRO = '[from: kernel] Shared memory for what you are working on:';
const coreFileOf = (taskId: string): string => path.join(dataDir, 'memory', taskId, 'core.md');
const injected = (nodeId: string) => listEvents(db, nodeId).map((e) => e.event).filter((e) => e.kind === 'memory_injected');
const nodeId = (taskId: string, key: string): string => listNodes(db, taskId).find((n) => n.key === key)!.id;

type Script = (i: TurnInput, tools: ToolHandlers) => Promise<ScriptResult>;
interface Steer { key: string | null; text: string; result: InterjectResult }

/** Master that submits `plan` when asked to plan and finishes when woken. */
const planThenFinish = (plan: PlanSpec): Script => async (i, tools) => {
  if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, plan);
  else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'done' });
  return {};
};

/**
 * A graph run with scripted turns; every node's script gets the tool handlers. Like the session executor, the executor
 * takes the kernel's steers into a node's turn in flight, except for the nodes in `noSession` (as with the per-turn
 * fallback, which has no session to steer into). Memory entries are seeded into the database before the run starts.
 */
function harness(master: Script, child: Script, over: Partial<GraphRunInput> & { noSession?: string[] } = {}) {
  const host = memoryToolHost();
  const base = scriptedExecutor((i) => (i.node.key === 'master' ? master : child)(i, host.handlers()));
  const inFlight = new Set<string>();
  const steers: Steer[] = [];
  const { noSession = [], ...rest } = over;
  const exec: TurnExecutor = {
    async run(input) {
      inFlight.add(input.node.id);
      try { return await base.run(input); } finally { inFlight.delete(input.node.id); }
    },
    steer(id, text) {
      const key = getNode(db, id)?.key ?? null;
      const result: InterjectResult = inFlight.has(id) && !noSession.includes(key ?? '') ? 'sent' : 'no_turn';
      steers.push({ key, text, result });
      return result;
    },
  };
  const input: GraphRunInput = {
    db, repoPath: repo.dir, dataDir, taskTitle: 'Demo task', taskText: 'Build the demo.', masterVendor: 'claude',
    vendors: ['claude', 'codex'], models: {}, efforts: {}, catalog: FALLBACK, autonomy: 'edits', review: false, exec, startTools: host.start, human: headlessHuman(),
    limits: { ...DEFAULT_LIMITS, gateFixMax: 0, checkTimeoutMs: 20_000 },
    turnTimeoutMs: 20_000, taskTimeoutMs: 60_000, signal: new AbortController().signal, ...rest,
  };
  return {
    input,
    steered: (key: string) => steers.filter((s) => s.key === key),
    calls: (key: string) => base.calls.filter((c) => c.node.key === key),
  };
}

test("a child's first prompt carries the brief and a kernel-tagged memory section with a matching user-verified correction", async () => {
  const c = insertEntry(db, correction(), 'user');
  const docs = insertEntry(db, correction({ title: 'Docs style', triggers: { paths: ['docs/**'], symbols: [], keywords: [] } }), 'user');
  // alpha's deliverables name a file under src/auth/ (siblings only see each other's goals), and alpha depends on beta.
  const plan: PlanSpec = { nodes: [
    spec('beta'),
    spec('alpha', { deliverables: 'alpha.txt and the login fix in src/auth/login.ts', dependsOn: ['beta'] }),
  ] };
  const writes: ToolReply[] = [];
  const h = harness(planThenFinish(plan), async (i, tools) => {
    if (i.node.key === 'beta') {
      writes.push(await tools.memoryWrite(i.node.id, { type: 'decision', title: 'Token API', body: '', topic: 'token', signature: 'issue(): string' }));
    }
    return writeOwnFile(i);
  });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(writes.map((w) => w.text)).toEqual([expect.stringMatching(/^Saved d1\./)]);
  const [first] = h.calls('alpha');
  const alpha = getNode(db, first!.node.id)!;
  expect(alpha.brief).not.toContain('## Relevant memory');
  expect(alpha.brief).not.toContain('None yet.');
  const head = `${alpha.brief}\n\n[from: kernel]\n## Relevant memory\n`;
  expect(first!.prompt.startsWith(head)).toBe(true);
  const section = first!.prompt.slice(head.length);
  expect(section).toContain(`[${c.id}] correction (verified by the user)\nTitle: Use newApi\nNot: use \`oldApi()\`\nInstead: use \`newApi()\``);
  expect(section).toContain('[d1] decision (written by node beta, not verified by the user)'); // alpha depends on beta
  expect(section).not.toContain(`[${docs.id}]`);
  expect(injected(alpha.id)).toEqual([{ kind: 'memory_injected', via: 'brief', entries: [
    { id: c.id, version: 1, title: 'Use newApi', trust: 'user_verified' },
    { id: 'd1', version: 1, title: 'Token API', trust: 'agent' },
  ] }]);
  // Nothing in beta's brief matches: its first prompt is the brief alone.
  const beta = h.calls('beta')[0]!;
  expect(beta.prompt).toBe(getNode(db, beta.node.id)!.brief);
  // A Claude master gets the core block as its system prompt file, not in its planning prompt.
  expect(h.calls('master')[0]!.prompt.startsWith('[from: kernel]\nYou are the master agent')).toBe(true);
}, T);

test("I5: a keyword found only in a child's working rules or in a sibling's line does not select memory for its first prompt", async () => {
  const kw = (title: string, keyword: string, wrong: string): NewEntry => correction({
    title, correction: { wrong: `use \`${wrong}()\``, right: 'use `ok()`' }, triggers: { paths: [], symbols: [], keywords: [keyword] },
  });
  const rules = insertEntry(db, kw('Rules', 'memory_write', 'a'), 'user'); // only in the fixed working rules
  const sibling = insertEntry(db, kw('Sibling', 'Goal of beta', 'b'), 'user'); // only in alpha's list of siblings
  const own = insertEntry(db, kw('Own', 'Goal of alpha', 'c'), 'user'); // alpha's own goal
  const h = harness(planThenFinish({ nodes: [spec('alpha'), spec('beta')] }), writeOwnFile);

  const r = await runGraphTask(h.input);

  expect(r.status).toBe('done');
  const alpha = h.calls('alpha')[0]!.prompt;
  expect(alpha).toContain(`[${own.id}] correction (verified by the user)`);
  expect(alpha).not.toContain(`[${rules.id}]`);
  expect(alpha).not.toContain(`[${sibling.id}]`);
  const beta = h.calls('beta')[0]!.prompt;
  expect(beta).toContain(`[${sibling.id}] correction (verified by the user)`);
  expect(beta).not.toContain(`[${own.id}]`);
}, T);

test("a Codex child's first prompt starts with the core block; a Claude child's turn input carries systemPromptFile instead", async () => {
  const c = insertEntry(db, correction(), 'user');
  const plan: PlanSpec = { nodes: [
    spec('cx', { vendor: 'codex', deliverables: 'cx.txt and the login fix in src/auth/login.ts' }),
    spec('cl', { vendor: 'claude' }),
  ] };
  const h = harness(planThenFinish(plan), writeOwnFile, { masterVendor: 'codex' });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  const coreFile = coreFileOf(r.taskId);
  const core = fs.readFileSync(coreFile, 'utf8');
  expect(core).toContain(`- ${c.id}: Use newApi (not: oldApi()) [paths: src/auth/**]`);
  const cx = h.calls('cx')[0]!;
  const cxBrief = getNode(db, cx.node.id)!.brief;
  expect(cx.prompt.startsWith(`${tag('kernel', core)}\n\n${cxBrief}\n\n[from: kernel]\n## Relevant memory\n`)).toBe(true);
  expect(cx.prompt).toContain(`[${c.id}] correction (verified by the user)`);
  const cl = h.calls('cl')[0]!;
  expect(cl.prompt).toBe(getNode(db, cl.node.id)!.brief);
  // The Codex master gets the core block ahead of its planning prompt, in its first turn only.
  const master = h.calls('master');
  expect(master[0]!.prompt.startsWith(`${tag('kernel', core)}\n\n[from: kernel]\nYou are the master agent`)).toBe(true);
  expect(master.length).toBeGreaterThan(1);
  expect(master.slice(1).some((m) => m.prompt.includes('Shared memory rules'))).toBe(false);
  // Every turn of every node carries the core file (the Claude executor appends it to the system prompt) and its events go to memory.
  for (const call of [...master, ...h.calls('cx'), ...h.calls('cl')]) {
    expect(call.systemPromptFile).toBe(coreFile);
    expect(typeof call.onEvent).toBe('function');
  }
}, T);

test('when core.md cannot be written the run still works and no turn input carries systemPromptFile', async () => {
  fs.writeFileSync(path.join(dataDir, 'memory'), 'a file where the memory directory should be');
  insertEntry(db, correction(), 'user');
  const plan: PlanSpec = { nodes: [
    spec('cx', { vendor: 'codex', deliverables: 'cx.txt and the login fix in src/auth/login.ts' }),
    spec('cl', { vendor: 'claude' }),
  ] };
  const notices: string[] = [];
  const h = harness(planThenFinish(plan), writeOwnFile, { masterVendor: 'codex', onNotice: (t) => notices.push(t) });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(notices).toContainEqual(expect.stringMatching(/^could not write the shared-memory core file: /));
  const calls = [...h.calls('master'), ...h.calls('cx'), ...h.calls('cl')];
  expect(calls.length).toBeGreaterThanOrEqual(4);
  for (const call of calls) {
    expect(call).not.toHaveProperty('systemPromptFile');
    expect(typeof call.onEvent).toBe('function');
  }
  // Codex prompts carry the core text itself, which does not depend on the file.
  expect(h.calls('master')[0]!.prompt.startsWith('[from: kernel]\nShared memory rules')).toBe(true);
  expect(h.calls('cx')[0]!.prompt.startsWith('[from: kernel]\nShared memory rules')).toBe(true);
}, T);

test("a Codex node's shell command on a trigger path steers the correction into its turn; with no turn it is appended to its next Trellis tool reply", async () => {
  const c = insertEntry(db, correction(), 'user');
  const plan: PlanSpec = { nodes: [spec('cx', { vendor: 'codex' }), spec('cy', { vendor: 'codex' })] };
  const replies: ToolReply[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      i.onEvent!(shellCat('src/auth/session.ts')); // the Codex master is observed too
      await until(() => h.steered('master').length > 0);
      await tools.planSubmit(i.node.id, plan);
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'done' });
    return {};
  }, async (i, tools) => {
    i.onEvent!(shellCat('src/auth/login.ts'));
    await until(() => h.steered(i.node.key!).length > 0);
    if (i.node.key === 'cy') {
      replies.push(await tools.memorySearch(i.node.id, { query: 'nothing-like-this' }));
      replies.push(await tools.memorySearch(i.node.id, { query: 'nothing-like-this' }));
    }
    return writeOwnFile(i);
  }, { masterVendor: 'codex', noSession: ['cy'] });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  const memory = `${STEER_INTRO}\n\n[${c.id}] correction (verified by the user)\nTitle: Use newApi`;
  for (const key of ['master', 'cx']) {
    expect(h.steered(key)).toEqual([{ key, text: expect.stringContaining(memory), result: 'sent' }]);
    expect(h.steered(key)[0]!.text.startsWith(memory)).toBe(true);
    expect(injected(nodeId(r.taskId, key)).map((e) => e.kind === 'memory_injected' && e.via)).toEqual(['steer']);
  }
  expect(h.steered('cy')).toMatchObject([{ result: 'no_turn' }]);
  expect(replies[0]!.ok).toBe(true);
  expect(replies[0]!.text.startsWith('No entries found.')).toBe(true);
  expect(replies[0]!.text).toContain(`\n\n${memory}`);
  expect(replies[1]!.text).not.toContain(`[${c.id}]`);
  expect(injected(nodeId(r.taskId, 'cy')).map((e) => e.kind === 'memory_injected' && e.via)).toEqual(['tool_reply']);
}, T);

test('the planner prompt and the brief contain the new memory rules', () => {
  const planner = renderPlannerPrompt({
    taskText: 'Build X', limits: { maxDepth: 1, maxFanout: 8, maxTotalNodes: 16, vendors: ['claude', 'codex'] }, platform: 'linux',
    roles: [{ name: 'general-engineer', description: 'Does it.' }], catalog: FALLBACK, planning: 'Plan it.',
  });
  const rules = planner.indexOf('Rules for the plan:');
  const plannerRule = planner.indexOf('\n- If sibling nodes share an interface, tell the node that owns it to record the interface with memory_write (type "decision") before it finishes, and make the others depend on it.\n');
  expect(rules).toBeGreaterThanOrEqual(0);
  expect(plannerRule).toBeGreaterThan(rules);
  // It replaces the older interface rule: the plan rules name a shared interface once.
  expect(planner.match(/If sibling nodes share an interface/g)).toHaveLength(1);
  expect(planner).not.toContain('let one node write the interface first');
  const brief = renderBrief(spec('api'), [], 'linux', { name: 'general-engineer', description: 'Does it.' });
  const working = brief.indexOf('Working rules:');
  const briefRule = brief.indexOf('\n- Shared memory: entries marked "verified by the user" override what you read. Use memory_search when unsure, and record facts or interface decisions other nodes need with memory_write.\n');
  expect(working).toBeGreaterThanOrEqual(0);
  expect(briefRule).toBeGreaterThan(working);
  // The memory section is no longer part of the brief: the kernel adds it to the first prompt (tagged as its own).
  expect(brief).not.toContain('## Relevant memory');
  expect(brief).not.toContain('None yet.');
});

const untilAborted = (s: AbortSignal): Promise<ScriptResult> => new Promise((resolve) => {
  const done = (): void => resolve({ ok: false, canceled: true, exitCode: null });
  if (s.aborted) done(); else s.addEventListener('abort', done, { once: true });
});
const interactive = (): GraphRunInput['human'] => ({ ...headlessHuman(), headless: false });

test("reverting a child quarantines its entries but keeps the user's correction saved on it injectable", async () => {
  let control: GraphControl | undefined;
  const written: ToolReply[] = [];
  let saved: MemoryEntry | undefined;
  const h = harness(planThenFinish({ nodes: [spec('alpha'), spec('beta')] }), async (i, tools) => {
    if (i.node.key !== 'beta') return writeOwnFile(i);
    written.push(await tools.memoryWrite(i.node.id, { type: 'note', title: 'Beta note', body: 'from beta' }));
    // what a card the user saved on beta's conversation stores: the user's correction, with beta as its source
    saved = insertEntry(db, correction({ taskId: i.node.taskId, source: { ...src, nodeId: i.node.id, nodeKey: 'beta' } }), 'user');
    return untilAborted(i.signal);
  }, { onControl: (c) => { control = c; } });
  h.input.human = interactive();

  const run = runGraphTask(h.input);
  await until(() => written.length === 1 && getNode(db, h.calls('alpha')[0]?.node.id ?? '')?.status === 'done');
  const beta = getNode(db, h.calls('beta')[0]!.node.id)!;
  const reply = await control!.revert(beta.id);
  await run;

  expect(reply.ok).toBe(true);
  expect(listEntries(db, { statuses: ['quarantined'] }).map((e) => e.title)).toEqual(['Beta note']);
  expect(getEntry(db, saved!.id)!.status).toBe('active');
  const scope = { db, taskId: beta.taskId, repoPath: repo.dir };
  const touch = { paths: ['src/auth/login.ts'], text: '' };
  expect((await selectForTouch(scope, repo.dir, touch, new Set())).map((x) => x.entry.id)).toEqual([saved!.id]);
}, T);

test('a finished interactive run leaves an open promote proposal and no active graph entries', async () => {
  const other = insertEntry(db, correction({ scope: 'graph', taskId: 'x' }), 'user'); // another task's: untouched
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i, tools) => {
    await tools.memoryWrite(i.node.id, { type: 'note', title: 'Alpha note', body: 'from alpha' });
    return writeOwnFile(i);
  });
  h.input.human = interactive();

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(listEntries(db, { taskId: r.taskId, statuses: ['active', 'needs_recheck'] })).toEqual([]);
  const proposals = listProposals(db, { taskId: r.taskId });
  expect(proposals).toHaveLength(1);
  expect(proposals[0]).toMatchObject({ kind: 'promote', status: 'open', detail: { checked: [] } });
  expect(getEntry(db, proposals[0]!.entryIds[0]!)).toMatchObject({ title: 'Alpha note', status: 'archived' });
  expect(getEntry(db, other.id)!.status).toBe('active');
}, T);

/** Two project notes on the same path: a group the curator would put to the drafting model. */
const seedMergeGroup = (): void => {
  for (let i = 0; i < 2; i++) insertEntry(db, correction({ type: 'note', correction: undefined, title: `note ${i}` }), 'agent');
};

test('F5: a finished interactive run archives and promotes its graph entries before the curator runs', async () => {
  seedMergeGroup();
  const atCall: { statuses: string[]; promote: number }[] = [];
  let taskId = '';
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i, tools) => {
    taskId = i.node.taskId;
    await tools.memoryWrite(i.node.id, { type: 'note', title: 'Alpha note', body: 'from alpha' });
    return writeOwnFile(i);
  }, {
    drafter: async () => {
      atCall.push({ statuses: listEntries(db, { taskId }).map((e) => e.status), promote: listProposals(db, { taskId, kind: 'promote' }).length });
      return { text: JSON.stringify({ duplicate: false }), costUsd: null };
    },
  });
  h.input.human = interactive();
  const r = await runGraphTask(h.input);
  expect(r.status).toBe('done');
  expect(atCall).toEqual([{ statuses: ['archived'], promote: 1 }]);
}, T);

test('F5: a canceled interactive run archives its graph entries and runs no curator', async () => {
  seedMergeGroup();
  const ac = new AbortController();
  const written: ToolReply[] = [];
  let curator = 0;
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i, tools) => {
    written.push(await tools.memoryWrite(i.node.id, { type: 'note', title: 'Alpha note', body: 'from alpha' }));
    return untilAborted(i.signal);
  }, { signal: ac.signal, drafter: async () => { curator++; return { text: JSON.stringify({ duplicate: false }), costUsd: null }; } });
  h.input.human = interactive();
  const run = runGraphTask(h.input);
  await until(() => written.length === 1);
  ac.abort();
  const r = await run;
  expect(r.status).toBe('canceled');
  expect(curator).toBe(0);
  expect(listEntries(db, { taskId: r.taskId }).map((e) => e.status)).toEqual(['archived']);
}, T);

test('a headless run archives its graph entries and proposes nothing', async () => {
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i, tools) => {
    await tools.memoryWrite(i.node.id, { type: 'note', title: 'Alpha note', body: 'from alpha' });
    return writeOwnFile(i);
  });
  const r = await runGraphTask(h.input);
  expect(listProposals(db, { taskId: r.taskId })).toEqual([]);
  expect(listEntries(db, { taskId: r.taskId }).map((e) => e.status)).toEqual(['archived']);
}, T);

test('a failing memory end becomes a notice and the task result is unchanged', async () => {
  vi.mocked(lifecycle.endTaskMemory).mockImplementationOnce(() => { throw new Error('boom'); });
  const notices: string[] = [];
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), writeOwnFile, { onNotice: (t) => notices.push(t) });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(notices).toContainEqual(expect.stringContaining('boom'));
}, T);

test("a merged child whose changes break a code ref makes this task's graph entry needs_recheck", async () => {
  const seenAtWake: string[] = [];
  const plan: PlanSpec = { nodes: [spec('alpha')] };
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, plan);
    else if (isWake(i.prompt)) {
      seenAtWake.push(getEntry(db, 'n1')?.status ?? 'missing');
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'done' });
    }
    return {};
  }, async (i, tools) => {
    await tools.memoryWrite(i.node.id, { type: 'note', title: 'Alpha note', body: 'b', codeRefs: [{ file: 'alpha.txt', symbol: 'foo' }] });
    return writeOwnFile(i);
  });
  const r = await runGraphTask(h.input);
  expect(r.status).toBe('done');
  expect(seenAtWake).toEqual(['needs_recheck']);
}, T);

test('I2: an internal merge leaves project entries untouched, even when it changes the files they refer to', async () => {
  const e = insertEntry(db, correction({ codeRefs: [{ file: 'README.md', symbol: 'test' }] }), 'user');
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i) =>
    ({ writes: { 'alpha.txt': 'alpha\n', 'README.md': '# changed\n' }, finalText: 'done' }));
  const r = await runGraphTask(h.input);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(fs.readFileSync(path.join(repo.dir, 'README.md'), 'utf8')).toBe('# changed\n');
  expect(getEntry(db, e.id)!.status).toBe('active');
}, T);
test('when conclude itself fails, the fallback result is still failed and the graph entries end archived', async () => {
  const h = harness(planThenFinish({ nodes: [spec('alpha')] }), async (i, tools) => {
    await tools.memoryWrite(i.node.id, { type: 'note', title: 'Alpha note', body: 'from alpha' });
    return writeOwnFile(i);
  });
  failStatus.on = true;
  let r: Awaited<ReturnType<typeof runGraphTask>>;
  try { r = await runGraphTask(h.input); } finally { failStatus.on = false; }
  expect(r.status).toBe('failed');
  const entries = listEntries(db, { taskId: r.taskId });
  expect(entries.map((e) => e.status)).toEqual(['archived']);
}, T);
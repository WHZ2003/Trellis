import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { FALLBACK } from '../helpers/catalog.js';
import type { NodeRecord } from '../../src/core/types.js';
import type { ControlReply, GraphControl } from '../../src/graph/control.js';
import type { TurnInput } from '../../src/graph/nodeRunner.js';
import { runGraphTask, type GraphRunInput } from '../../src/graph/orchestrator.js';
import type { PlanNodeSpec, PlanSpec } from '../../src/graph/plan.js';
import { renderReplanPrompt, tag } from '../../src/graph/prompts.js';
import { DEFAULT_LIMITS, type GraphLimits } from '../../src/graph/scheduler.js';
import { createUiHumanChannel, type HumanResponse, type UiHumanChannel } from '../../src/human/uiChannel.js';
import type { ToolHandlers, ToolReply } from '../../src/mcp/toolServer.js';
import { onStoreChange } from '../../src/store/changes.js';
import { openDb, type Db } from '../../src/store/db.js';
import { countMetrics, getNode, listHumanRequests, listNodes, type HumanRequestRecord } from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo } from '../helpers/gitRepo.js';
import { memoryToolHost, scriptedExecutor, type ScriptResult } from '../helpers/graphHarness.js';

// Delegation (§7.8) on the interactive path: a person answers at the web page (the UI channel), and the nodes' requests
// go through the run's HumanFlow (R9).

const T = 60_000;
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

/** Gate command: exits 0 when every file exists in the node's worktree. */
const exists = (...files: string[]): string =>
  `node -e "process.exit(${files.map((f) => `require('fs').existsSync('${f}')`).join('&&')}?0:1)"`;
const spec = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec => ({
  key, title: `Title ${key}`, goal: `Goal of ${key}`, deliverables: `${key}.txt`, doneCommands: [exists(`${key}.txt`)], ...over,
});
const lead = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec => spec(key, { mayDelegate: true, ...over });
const isPlanning = (p: string): boolean => p.startsWith('[from: kernel]\nYou are the master agent');
const isBrief = (p: string): boolean => p.startsWith('[from: parent]\n## Role');
const isWake = (p: string): boolean => p.startsWith('[from: kernel]\nChild nodes have finished');
const isPlanDecision = (p: string): boolean => p.startsWith('[from: kernel]\nThe user reviewed your plan');
const isUser = (p: string): boolean => p.startsWith('[from: user]\n');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 20_000): Promise<void> => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await sleep(10);
  if (!cond()) throw new Error('condition not reached');
};
const writeOwnFile = async (i: TurnInput): Promise<ScriptResult> =>
  ({ writes: { [`${i.node.key}.txt`]: `${i.node.key}\n` }, finalText: `wrote ${i.node.key}.txt` });
const must = (r: ToolReply): void => { if (!r.ok) throw new Error(r.text); };
const SUBMITTED = { ok: true, text: "Submitted for the user's review. End your turn now; you will be woken with the decision." };

type Script = (i: TurnInput, tools: ToolHandlers) => Promise<ScriptResult>;

/** Each node follows the script of its key; a node without one writes `<key>.txt`. The human channel is the web page's. */
function harness(scripts: Record<string, Script>,
  over: Partial<Omit<GraphRunInput, 'limits'>> & { limits?: Partial<GraphLimits> } = {}) {
  const host = memoryToolHost();
  let control: GraphControl | undefined;
  const exec = scriptedExecutor((i) => (scripts[i.node.key ?? ''] ?? writeOwnFile)(i, host.handlers()));
  const { limits, ...rest } = over;
  const input: GraphRunInput = {
    db, repoPath: repo.dir, dataDir, taskTitle: 'Demo task', taskText: 'Build the demo.', masterVendor: 'claude',
    vendors: ['claude', 'codex'], models: {}, efforts: {}, catalog: FALLBACK, autonomy: 'edits', review: false, exec, startTools: host.start, human: ch,
    limits: { ...DEFAULT_LIMITS, maxDepth: 2, gateFixMax: 0, checkTimeoutMs: 20_000, ...limits },
    turnTimeoutMs: 20_000, taskTimeoutMs: 90_000, signal: new AbortController().signal,
    onControl: (c) => { control = c; }, ...rest,
  };
  const calls = (key: string): TurnInput[] => exec.calls.filter((c) => c.node.key === key);
  const node = (key: string): NodeRecord => {
    const id = calls(key).at(-1)?.node.id;
    if (id === undefined) throw new Error(`node ${key} never ran`);
    return getNode(db, id)!;
  };
  return { host, exec, input, calls, node, control: (): GraphControl => control! };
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
const planOf = (r: HumanRequestRecord): PlanSpec => (r.detail as { plan: PlanSpec }).plan;

test('F2: a delegating node waits for its replan approval without holding up the run; its sub-plan went to plan review through the channel', async () => {
  // The person approves every plan as submitted and the final merge; the replan approval waits for the test.
  webUser((r) => (r.kind === 'plan_review' ? { decision: 'approve', plan: planOf(r) }
    : r.approvalKind === 'final_merge' ? { approved: true } : undefined));
  const wakes: string[] = [];
  const kPrompts: string[] = [];
  const kReplies: ToolReply[] = [];
  const masterHeard: string[] = [];
  let releaseJa!: () => void;
  const jaGo = new Promise<void>((r) => { releaseJa = r; });
  const h = harness({
    master: async (i, tools) => {
      if (isPlanning(i.prompt)) {
        must(await tools.planSubmit(i.node.id, { nodes: [lead('k'), lead('j', { doneCommands: [exists('j-a.txt')] })] }));
      } else if (isUser(i.prompt)) masterHeard.push(i.prompt);
      else if (isWake(i.prompt)) {
        wakes.push(i.prompt);
        must(await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'k and j are in' }));
      }
      return {};
    },
    k: async (i, tools) => {
      kPrompts.push(i.prompt);
      if (isBrief(i.prompt)) kReplies.push(await tools.planSubmit(i.node.id, { nodes: [spec('k-a')] }));
      else if (isWake(i.prompt)) {
        // k-a passed, but k says it goes round in circles: no progress this round, and k stalls.
        must(await tools.reportProgress(i.node.id, { satisfied: false, looping: true, progressing: false, next: 'rethink' }));
      } else if (i.prompt.startsWith('[from: kernel]\nYour part of the work has made no progress')) {
        must(await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'k rethought it' }));
        return { writes: { 'k.txt': 'k\n' } };
      }
      return {};
    },
    j: async (i, tools) => {
      if (isBrief(i.prompt)) must(await tools.planSubmit(i.node.id, { nodes: [spec('j-a')] }));
      else if (isWake(i.prompt)) must(await tools.nodeFinish(i.node.id, { outcome: 'done', summary: 'j-a is in' }));
      return {};
    },
    'j-a': async (i) => {
      await jaGo;
      return writeOwnFile(i);
    },
  }, { limits: { stallThreshold: 1 } });

  const run = runGraphTask(h.input);
  const replanOpen = (): HumanRequestRecord | undefined =>
    listHumanRequests(db, h.node('k').taskId, 'open').find((r) => r.approvalKind === 'replan');
  await until(() => h.calls('k').length > 0 && replanOpen() !== undefined);
  const k = h.node('k');
  const replan = replanOpen()!;
  // Meanwhile the rest of the run goes on: j's sub-node finishes and is merged into j, and j into the master.
  releaseJa();
  await until(() => h.node('j').status === 'done');
  // A user control is applied and answered.
  const reply: ControlReply = await h.control().message(h.node('master').id, 'how is it going?');
  await until(() => masterHeard.length === 1);
  await sleep(100);
  const meanwhile = {
    k: getNode(db, k.id)!.status, replan: listHumanRequests(db, k.taskId).find((r) => r.id === replan.id)!.status,
    kTurns: h.calls('k').length, masterWakes: wakes.length, ja: h.node('j-a').status,
  };
  ch.respond(replan.id, { approved: true });
  const r = await run;

  expect(replan).toMatchObject({ nodeId: k.id, kind: 'approval', approvalKind: 'replan',
    detail: { text: 'Node k made no progress for 1 wake-ups in a row. Let it rethink its approach?' } });
  expect(reply).toEqual({ ok: true, text: 'The master is woken with your message.' });
  expect(masterHeard).toEqual([tag('user', 'how is it going?')]);
  // While it waited, k was stalled and took no turn, and the master (whose barrier still counted k) was not woken.
  expect(meanwhile).toEqual({ k: 'stalled', replan: 'open', kTurns: 3, masterWakes: 0, ja: 'done' });
  // Approved: k got the replan prompt and finished.
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(kPrompts.at(-1)).toBe(tag('kernel', renderReplanPrompt(1, 1, false)));
  expect(listNodes(db, r.taskId).map((n) => [n.key, n.status])).toEqual([
    ['master', 'done'], ['k', 'done'], ['j', 'done'], ['k-a', 'done'], ['j-a', 'done'],
  ]);
  expect(['k.txt', 'k-a.txt', 'j-a.txt'].every((f) => fs.existsSync(path.join(repo.dir, f)))).toBe(true);
  expect(countMetrics(db, r.taskId)).toMatchObject({ stall: 1, replan: 1, auto_approval: 0 });
  expect(wakes).toHaveLength(1);
  for (const text of ['### k: Title k [done]', '### j: Title j [done]']) expect(wakes[0]).toContain(text);

  // F9: k's sub-plan went to the person's plan review with k's id and was approved there; k heard the decision as a turn.
  const reviews = listHumanRequests(db, r.taskId).filter((x) => x.kind === 'plan_review');
  expect(reviews.map((x) => [x.nodeId, x.status, planOf(x).nodes.map((n) => n.key)])).toEqual([
    [r.masterNodeId, 'answered', ['k', 'j']], [k.id, 'answered', ['k-a']], [h.node('j').id, 'answered', ['j-a']],
  ]);
  expect(kReplies).toEqual([SUBMITTED]);
  expect(isPlanDecision(kPrompts[1]!)).toBe(true);
  expect(kPrompts[1]).toContain('Plan accepted with 1 node(s): k-a. The nodes start now.');
}, T);

test('F2: a delegating node whose replan the person refuses fails alone; the run goes on', async () => {
  webUser((r) => (r.kind === 'plan_review' ? { decision: 'approve', plan: planOf(r) }
    : r.approvalKind === 'replan' ? { approved: false } : undefined));
  const wakes: string[] = [];
  const h = harness({
    master: async (i, tools) => {
      if (isPlanning(i.prompt)) must(await tools.planSubmit(i.node.id, { nodes: [lead('k'), spec('alpha')] }));
      else if (isWake(i.prompt)) {
        wakes.push(i.prompt);
        must(await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'k failed' }));
      }
      return {};
    },
    k: async (i, tools) => {
      if (isBrief(i.prompt)) must(await tools.planSubmit(i.node.id, { nodes: [spec('k-a')] }));
      else if (isWake(i.prompt)) must(await tools.reportProgress(i.node.id, { satisfied: false, looping: true, progressing: false, next: 'rethink' }));
      return {};
    },
  }, { limits: { stallThreshold: 1 } });

  const r = await runGraphTask(h.input);

  expect(r).toMatchObject({ status: 'failed', error: 'master reported failure' });
  expect(listNodes(db, r.taskId).map((n) => [n.key, n.status, n.error])).toEqual([
    ['master', 'failed', 'master reported failure'], ['k', 'failed', 'stalled; the replan was not approved'],
    ['alpha', 'done', null], ['k-a', 'done', null],
  ]);
  expect(listHumanRequests(db, r.taskId).filter((x) => x.approvalKind === 'replan').map((x) => [x.nodeId, x.status]))
    .toEqual([[h.node('k').id, 'answered']]);
  expect(wakes).toHaveLength(1);
  for (const text of ['### k: Title k [failed]', 'Error: stalled; the replan was not approved', '### alpha: Title alpha [done]']) {
    expect(wakes[0]).toContain(text);
  }
}, T);

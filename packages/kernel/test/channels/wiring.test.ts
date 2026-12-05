import path from 'node:path';
import type { ForkRequest } from '../../src/adapters/fork.js';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { FALLBACK } from '../helpers/catalog.js';
import { headlessHuman } from '../../src/graph/human.js';
import type { TurnInput } from '../../src/graph/nodeRunner.js';
import { runGraphTask, type GraphRunInput } from '../../src/graph/orchestrator.js';
import type { PlanNodeSpec, PlanSpec } from '../../src/graph/plan.js';
import { DEFAULT_LIMITS, type GraphLimits } from '../../src/graph/scheduler.js';
import type { ToolHandlers } from '../../src/mcp/toolServer.js';
import { getCard, LEASE_MS, liveLeases, statusRecord } from '../../src/registry/store.js';
import { taskSnapshot } from '../../src/server/snapshot.js';
import { openDb, type Db } from '../../src/store/db.js';
import { countMetrics, getNode, listEvents, listNodes } from '../../src/store/repo.js';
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

const spec = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec => ({
  key, title: `Title ${key}`, goal: `Goal of ${key}`, deliverables: `${key}.txt`,
  doneCommands: [`node -e "process.exit(require('fs').existsSync('${key}.txt')?0:1)"`], ...over,
});
const isPlanning = (p: string): boolean => p.includes('You are the master agent');
const isWake = (p: string): boolean => p.startsWith('[from: kernel]\nChild nodes have finished');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await sleep(10);
};
const writeOwn = (i: TurnInput): ScriptResult => ({ writes: { [`${i.node.key}.txt`]: `${i.node.key}\n` } });
const idOf = (taskId: string, key: string): string => listNodes(db, taskId).find((n) => n.key === key && n.supersedes === null)!.id;

type Script = (i: TurnInput, tools: ToolHandlers) => Promise<ScriptResult>;

function harness(master: Script, child: Script, over: Partial<Omit<GraphRunInput, 'limits'>> & { limits?: Partial<GraphLimits> } = {}) {
  const host = memoryToolHost();
  const exec = scriptedExecutor((i) => (i.node.key === 'master' ? master : child)(i, host.handlers()));
  const notices: string[] = [];
  const { limits, ...rest } = over;
  const input: GraphRunInput = {
    db, repoPath: repo.dir, dataDir, taskTitle: 'Demo task', taskText: 'Build the demo.', masterVendor: 'claude',
    vendors: ['claude', 'codex'], models: {}, efforts: {}, catalog: FALLBACK, autonomy: 'edits', review: false, exec, startTools: host.start, human: headlessHuman(),
    limits: { ...DEFAULT_LIMITS, gateFixMax: 0, checkTimeoutMs: 20_000, ...limits },
    turnTimeoutMs: 20_000, taskTimeoutMs: 60_000, signal: new AbortController().signal,
    onNotice: (t) => notices.push(t), ...rest,
  };
  return { input, notices };
}

const planThenFinish = (plan: PlanSpec, atWake?: (i: TurnInput, tools: ToolHandlers) => Promise<void>): Script => async (i, tools) => {
  if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, plan);
  else if (isWake(i.prompt)) {
    await atWake?.(i, tools);
    await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'done' });
  }
  return {};
};


test('channel_ask in a real run: the child asks the master, a fork answers, both sides record it and the metrics count it', async () => {
  const plan: PlanSpec = { nodes: [spec('api')] };
  const forks: ForkRequest[] = [];
  const replies: { ok: boolean; text: string }[] = [];
  const h = harness(planThenFinish(plan), async (i, tools) => {
    replies.push(await tools.channelAsk(i.node.id, { to: 'master', question: 'Which branch do we target?' }));
    return writeOwn(i);
  }, { fork: async (r) => { forks.push(r); return { ok: true, text: 'The main branch.', costUsd: 0.02, inputTokens: 5, outputTokens: 3 }; } });
  const r = await runGraphTask(h.input);
  expect(r.status).toBe('done');
  expect(replies).toHaveLength(1);
  expect(replies[0]!.ok).toBe(true);
  expect(replies[0]!.text).toContain('[from: node master]');
  expect(replies[0]!.text).toContain('The main branch.');
  expect(forks).toHaveLength(1);
  expect(forks[0]).toMatchObject({ vendor: 'claude', sessionId: 's-master', timeoutMs: DEFAULT_LIMITS.askTimeoutMs });
  expect(countMetrics(db, r.taskId).channel_ask).toBe(1);
  const api = idOf(r.taskId, 'api');
  expect(listEvents(db, api).some((e) => e.event.kind === 'channel' && e.event.dir === 'out')).toBe(true);
  expect(listEvents(db, r.masterNodeId).some((e) => e.event.kind === 'channel' && e.event.dir === 'in')).toBe(true);
}, T);

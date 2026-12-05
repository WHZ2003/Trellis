import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { FALLBACK } from '../helpers/catalog.js';
import { headlessHuman, TurnScopes, type HumanChannel } from '../../src/graph/human.js';
import type { TurnInput } from '../../src/graph/nodeRunner.js';
import { runGraphTask } from '../../src/graph/orchestrator.js';
import type { PlanSpec } from '../../src/graph/plan.js';
import { Parents } from '../../src/graph/parents.js';
import { askPermission, createToolHandlers, type HandlerContext } from '../../src/graph/toolHandlers.js';
import { DEFAULT_LIMITS } from '../../src/graph/scheduler.js';
import { createUiHumanChannel } from '../../src/human/uiChannel.js';
import { onStoreChange } from '../../src/store/changes.js';
import { openDb, type Db } from '../../src/store/db.js';
import {
  countMetrics, createNode, createTask, getNode, listHumanRequests, transitionNode,
} from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo } from '../helpers/gitRepo.js';
import { memoryToolHost, scriptedExecutor, type ScriptResult } from '../helpers/graphHarness.js';

let tmp: string;
let db: Db;
let taskId: string;
let nodeId: string;
const offs: (() => void)[] = [];

beforeEach(() => {
  tmp = path.join(os.tmpdir(), `perm ${crypto.randomUUID()}`);
  fs.mkdirSync(tmp, { recursive: true });
  db = openDb(path.join(tmp, 'ga.db'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: tmp, mode: 'graph' }).id;
  const n = createNode(db, { taskId, parentId: null, role: 'worker', vendor: 'claude', model: null, brief: 'b', cwd: tmp });
  for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, n.id, s);
  nodeId = n.id;
});
afterEach(() => {
  for (const off of offs.splice(0)) off();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  cleanupTempRepos();
});

/** The run state of the master `id`, with its plan already accepted or not. */
function parentsOf(id: string, planAccepted: boolean): Parents {
  const parents = new Parents();
  parents.add(id, true).planAccepted = planAccepted;
  return parents;
}

const DENY_HEADLESS = 'No human is available to approve this. The kernel runs your done-criteria checks itself.';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 5000): Promise<void> => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await sleep(10);
};

function handlers(human: HumanChannel, turn: AbortSignal = new AbortController().signal) {
  const ctx: HandlerContext = {
    db, taskId, masterId: nodeId, human, limits: DEFAULT_LIMITS, masterVendor: 'claude', vendors: ['claude'], models: {}, efforts: {}, catalog: FALLBACK,
    parents: parentsOf(nodeId, false), isDelegating: () => false,
    signal: new AbortController().signal, turnSignal: () => turn, flow: null, notice: () => {},
  };
  return createToolHandlers(ctx);
}
const call = { tool_name: 'PowerShell', input: { command: 'node --version' }, tool_use_id: 'tu1' };

test('headless: denied with the fixed reason, as a normal tool result carrying the deny JSON', async () => {
  const r = await handlers(headlessHuman()).permission(nodeId, call);
  expect(r.ok).toBe(true);
  expect(JSON.parse(r.text)).toEqual({ behavior: 'deny', message: DENY_HEADLESS });
  expect(getNode(db, nodeId)!.status).toBe('running');
});

test('interactive: needs_attention while waiting, approve -> allow with the input unchanged, back to running', async () => {
  const ch = createUiHumanChannel(db);
  const statuses: string[] = [];
  offs.push(onStoreChange(() => { const s = getNode(db, nodeId)!.status; if (statuses.at(-1) !== s) statuses.push(s); }));
  const pending = handlers(ch).permission(nodeId, call);
  await until(() => listHumanRequests(db, taskId).some((r) => r.status === 'open'));
  const req = listHumanRequests(db, taskId).find((r) => r.status === 'open')!;
  expect(req.kind).toBe('approval');
  expect(req.approvalKind).toBe('permission');
  expect(JSON.stringify(req.detail)).toContain('PowerShell');
  expect(JSON.stringify(req.detail)).toContain('node --version');
  expect(getNode(db, nodeId)!.status).toBe('needs_attention');
  ch.respond(req.id, { approved: true });
  const r = await pending;
  expect(r.ok).toBe(true);
  expect(r.text).toBe(JSON.stringify({ behavior: 'allow', updatedInput: { command: 'node --version' } }));
  expect(getNode(db, nodeId)!.status).toBe('running');
  expect(statuses).toContain('needs_attention');
  expect(countMetrics(db, taskId).auto_approval).toBe(0);
});

test('interactive: denial -> deny JSON with a reason', async () => {
  const ch = createUiHumanChannel(db);
  const pending = handlers(ch).permission(nodeId, call);
  await until(() => listHumanRequests(db, taskId).some((r) => r.status === 'open'));
  ch.respond(listHumanRequests(db, taskId).find((r) => r.status === 'open')!.id, { approved: false });
  const r = await pending;
  const out = JSON.parse(r.text) as { behavior: string; message: string };
  expect(out.behavior).toBe('deny');
  expect(out.message).toMatch(/denied/i);
  expect(getNode(db, nodeId)!.status).toBe('running');
});

test('the per-call signal (client disconnected) expires the request: deny, never answered later', async () => {
  const ch = createUiHumanChannel(db);
  const call$ = new AbortController();
  const pending = handlers(ch).permission(nodeId, call, call$.signal);
  await until(() => listHumanRequests(db, taskId).some((r) => r.status === 'open'));
  call$.abort();
  const r = await pending;
  expect(JSON.parse(r.text).behavior).toBe('deny');
  expect(listHumanRequests(db, taskId).every((q) => q.status === 'expired')).toBe(true);
});

test('the turn ending expires the request too', async () => {
  const ch = createUiHumanChannel(db);
  const turn = new AbortController();
  const pending = handlers(ch, turn.signal).permission(nodeId, call);
  await until(() => listHumanRequests(db, taskId).some((r) => r.status === 'open'));
  turn.abort();
  expect(JSON.parse((await pending).text).behavior).toBe('deny');
  expect(listHumanRequests(db, taskId).every((q) => q.status === 'expired')).toBe(true);
});

test('the shown detail names the tool and is capped at 2000 characters', async () => {
  const ch = createUiHumanChannel(db);
  const pending = handlers(ch).permission(nodeId, { tool_name: 'Bash', input: { command: 'x'.repeat(5000) } });
  await until(() => listHumanRequests(db, taskId).some((r) => r.status === 'open'));
  const req = listHumanRequests(db, taskId).find((r) => r.status === 'open')!;
  const text = (req.detail as { text: string }).text;
  expect(text.startsWith('Bash')).toBe(true);
  expect(text.length).toBeLessThanOrEqual(2000);
  ch.respond(req.id, { approved: false });
  await pending;
});

// ---- D4: Codex approvals go through the same permission request ----

const T = 30_000;
const CODEX_ASK = { kind: 'command' as const, detail: 'Codex command: `npm install` in D:/w — needs the network' };
/** Gate command: exits 0 when the file exists in the node's worktree. */
const exists = (file: string): string => `node -e "process.exit(require('fs').existsSync('${file}')?0:1)"`;
const writeOwnFile = async (i: TurnInput): Promise<ScriptResult> =>
  ({ writes: { [`${i.node.key}.txt`]: `${i.node.key}\n` }, finalText: `wrote ${i.node.key}.txt` });
/** alpha on Codex, beta on Claude. */
const PLAN: PlanSpec = {
  nodes: ['alpha', 'beta'].map((key) => ({
    key, title: `Title ${key}`, goal: `Goal of ${key}`, deliverables: `${key}.txt`, doneCommands: [exists(`${key}.txt`)],
    vendor: key === 'alpha' ? 'codex' as const : 'claude' as const,
  })),
};

/** A graph run with a Codex master and PLAN; the master plans, then finishes as done once woken. */
async function codexGraph(human: HumanChannel, child: (i: TurnInput) => Promise<ScriptResult>) {
  const repo = await makeTempRepo();
  const host = memoryToolHost();
  const exec = scriptedExecutor(async (i) => {
    if (i.node.key !== 'master') return child(i);
    // A Codex master's planning prompt starts with the shared-memory core block.
    if (i.prompt.includes('[from: kernel]\nYou are the master agent')) await host.handlers().planSubmit(i.node.id, PLAN);
    else if (i.prompt.startsWith('[from: kernel]\nChild nodes have finished')) {
      await host.handlers().taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  });
  const run = runGraphTask({
    db, repoPath: repo.dir, dataDir: path.join(tmp, 'data'), taskTitle: 'Demo task', taskText: 'Build the demo.',
    masterVendor: 'codex', vendors: ['claude', 'codex'], models: {}, efforts: {}, catalog: FALLBACK, autonomy: 'edits', review: false, exec, startTools: host.start, human,
    limits: { ...DEFAULT_LIMITS, gateFixMax: 0, checkTimeoutMs: 20_000 }, turnTimeoutMs: 20_000, taskTimeoutMs: 60_000,
    signal: new AbortController().signal,
  });
  return { run, calls: (key: string) => exec.calls.filter((c) => c.node.key === key) };
}

test('a Codex approval goes through the same permission request: needs_attention, user allows → true', async () => {
  const ch = createUiHumanChannel(db);
  // A person at the page: the plan and the final merge pass at once, permission requests wait for `ch`.
  const human: HumanChannel = {
    headless: false, ask: async () => 'x', reviewPlan: async (_c, plan) => ({ decision: 'approve', plan }),
    approve: (ctx, kind, detail) => (kind === 'permission' ? ch.approve(ctx, kind, detail) : Promise.resolve(true)),
  };
  const answers: boolean[] = [];
  const g = await codexGraph(human, async (i) => {
    if (i.node.key === 'alpha') answers.push(await i.approve!(CODEX_ASK, new AbortController().signal));
    return writeOwnFile(i);
  });
  await until(() => g.calls('alpha').length === 1);
  const alpha = g.calls('alpha')[0]!.node;
  const open = () => listHumanRequests(db, alpha.taskId, 'open').filter((r) => r.kind === 'approval');
  await until(() => open().length === 1);
  const req = open()[0]!;
  expect(req).toMatchObject({ nodeId: alpha.id, approvalKind: 'permission' });
  expect((req.detail as { text: string }).text).toBe(CODEX_ASK.detail);
  expect(getNode(db, alpha.id)!.status).toBe('needs_attention');
  ch.respond(req.id, { approved: true });
  const r = await g.run;

  expect(answers).toEqual([true]);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  expect(getNode(db, alpha.id)!.status).toBe('done');
  // The hook is there for the Codex nodes (master and alpha), not for the Claude node.
  expect(g.calls('master').length).toBeGreaterThan(0);
  expect(g.calls('master').every((c) => typeof c.approve === 'function')).toBe(true);
  expect(g.calls('alpha').every((c) => typeof c.approve === 'function')).toBe(true);
  expect(g.calls('beta').map((c) => c.approve)).toEqual([undefined]);
  expect(countMetrics(db, r.taskId).auto_approval).toBe(0);
}, T);

test('the turn ending expires a pending Codex approval and the node returns to running', async () => {
  const ch = createUiHumanChannel(db);
  const codex = createNode(db, { taskId, parentId: nodeId, role: 'worker', vendor: 'codex', model: null, brief: 'b', cwd: tmp, key: 'cx' });
  for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, codex.id, s);
  let pending: Promise<boolean> | undefined;
  let during: string | undefined;
  const scopes: TurnScopes = new TurnScopes(db, {
    // The Codex session asks while its turn runs; the turn then ends (turn/completed) before anyone answers.
    run: async () => {
      const ctx: HandlerContext = {
        db, taskId, masterId: nodeId, human: ch, limits: DEFAULT_LIMITS, masterVendor: 'claude', vendors: ['claude', 'codex'],
        models: {}, efforts: {}, catalog: FALLBACK, parents: parentsOf(nodeId, true), isDelegating: () => false,
        signal: new AbortController().signal, turnSignal: (id) => scopes.signal(id), flow: null, notice: () => {},
      };
      pending = askPermission(ctx, codex.id, CODEX_ASK.detail, new AbortController().signal);
      await until(() => listHumanRequests(db, taskId, 'open').length === 1);
      during = getNode(db, codex.id)!.status;
      return { ok: true, exitCode: 0, timedOut: false, canceled: false };
    },
  });
  await scopes.executor.run({
    node: getNode(db, codex.id)!, prompt: 'p', resume: false, autonomy: 'edits', allowCommands: [], noSubagents: true,
    timeoutMs: 10_000, signal: new AbortController().signal,
  });

  expect(during).toBe('needs_attention');
  expect(await pending).toBe(false);
  expect(listHumanRequests(db, taskId).map((r) => [r.approvalKind, r.status])).toEqual([['permission', 'expired']]);
  expect(getNode(db, codex.id)!.status).toBe('running');
});

test('headless runs give Codex nodes no approve hook', async () => {
  const g = await codexGraph(headlessHuman(), writeOwnFile);
  const r = await g.run;

  expect(r).toMatchObject({ status: 'done', mergedToTarget: true });
  const calls = [...g.calls('master'), ...g.calls('alpha'), ...g.calls('beta')];
  expect(calls.map((c) => [c.node.key, c.node.vendor])).toEqual(expect.arrayContaining([['master', 'codex'], ['alpha', 'codex']]));
  expect(calls.map((c) => c.approve)).toEqual(calls.map(() => undefined));
}, T);

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { CardService } from '../../src/memory/cards.js';
import type { GraphControl } from '../../src/graph/control.js';
import type { PlanNodeSpec, PlanSpec } from '../../src/graph/plan.js';
import { startHttpServer } from '../../src/server/http.js';
import { createTaskRunner } from '../../src/server/taskRunner.js';
import type { TaskRunnerApi } from '../../src/server/runnerApi.js';
import type { TaskSnapshot } from '../../src/server/apiTypes.js';
import type { ToolHandlers } from '../../src/mcp/toolServer.js';
import { openDb, type Db } from '../../src/store/db.js';
import { createHumanRequest, createTask, getHumanRequest, getTask, listHumanRequests, listNodes } from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo } from '../helpers/gitRepo.js';
import { memoryToolHost, scriptedExecutor, type ScriptResult } from '../helpers/graphHarness.js';
import type { TurnInput } from '../../src/graph/nodeRunner.js';
import type { CatalogSource } from '../../src/models/catalog.js';
import { FALLBACK, catalogWith, codexModel, sourceOf } from '../helpers/catalog.js';
import { setRoute } from '../../src/roles/store.js';
import { ORCHESTRATOR_ROLE } from '../../src/roles/types.js';

const T = 30_000;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async <V>(get: () => Promise<V | undefined | false> | V | undefined | false, ms = 10_000): Promise<V> => {
  for (const end = Date.now() + ms; ; await sleep(15)) {
    const v = await get();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
  }
};

const exists = (...files: string[]): string =>
  `node -e "process.exit(${files.map((f) => `require('fs').existsSync('${f}')`).join('&&')}?0:1)"`;
const spec = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec => ({
  key, title: `Title ${key}`, goal: `Goal of ${key}`, deliverables: `${key}.txt`, doneCommands: [exists(`${key}.txt`)], ...over,
});
const isPlanning = (p: string): boolean => p.startsWith('[from: kernel]\nYou are the master agent');
const isWake = (p: string): boolean => p.startsWith('[from: kernel]\nChild nodes have finished');

type Script = (i: TurnInput, tools: ToolHandlers) => Promise<ScriptResult>;
interface Env {
  db: Db; repo: { dir: string; head: string }; url: string; token: string; runner: ReturnType<typeof createTaskRunner>;
  host: ReturnType<typeof memoryToolHost>; stop(): Promise<void>;
}

let envs: Env[] = [];
let dbs: Db[] = [];
afterEach(async () => {
  for (const e of envs.splice(0)) { await e.runner.closeAll(); await e.stop(); }
  for (const d of dbs.splice(0)) d.close();
  cleanupTempRepos();
});
beforeEach(() => { envs = []; dbs = []; });

async function setup(master: Script, child: Script, opts: { replyTimeoutMs?: number; runner?: (r: TaskRunnerApi) => TaskRunnerApi; cards?: CardService; catalog?: CatalogSource } = {}): Promise<Env> {
  const r = await makeTempRepo();
  const repo = { dir: r.dir, head: r.head! };
  const dataDir = path.join(path.dirname(r.dir), 'data 数据');
  const db = openDb(path.join(dataDir, 'trellis.db'));
  dbs.push(db);
  const host = memoryToolHost();
  const exec = scriptedExecutor((i) => (i.node.key === 'master' ? master : child)(i, host.handlers()));
  const runner = createTaskRunner({
    db, repoPath: repo.dir, dataDir, exec, startTools: host.start, catalog: opts.catalog ?? sourceOf(),
    limits: { checkTimeoutMs: 20_000 }, turnTimeoutMs: 20_000, taskTimeoutMs: 60_000,
    ...(opts.cards ? { cards: opts.cards } : {}),
  });
  const srv = await startHttpServer({
    db, repoPath: repo.dir, webRoot: null, runner: opts.runner ? opts.runner(runner) : runner,
    ...(opts.replyTimeoutMs !== undefined ? { replyTimeoutMs: opts.replyTimeoutMs } : {}),
    ...(opts.cards ? { cards: opts.cards } : {}),
  });
  const env: Env = { db, repo, url: srv.url, token: srv.token, runner, host, stop: () => srv.close() };
  envs.push(env);
  return env;
}

async function call(e: Env, method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const r = await fetch(`${e.url}${p}`, {
    method, headers: { 'X-Trellis-Token': e.token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  return { status: r.status, json: await r.json() };
}
const snapshot = async (e: Env, taskId: string): Promise<TaskSnapshot> => (await call(e, 'GET', `/api/tasks/${taskId}`)).json as TaskSnapshot;
const openOf = (e: Env, taskId: string, kind: string, which: (d: any) => boolean = () => true) =>
  until(async () => (await snapshot(e, taskId)).requests.find((r) => r.kind === kind && which(r.detail)));
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const writeOwn = async (i: TurnInput): Promise<ScriptResult> => ({ writes: { [`${i.node.key}.txt`]: `${i.node.key}\n` } });
const masterPlans = (plan: PlanSpec): Script => async (i, tools) => {
  if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, plan);
  else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
  return {};
};
const NEW = { text: 'Build the demo.\nMore.', masterVendor: 'claude', vendors: ['claude', 'codex'], review: false };
const statusOf = async (e: Env, taskId: string): Promise<string> => (await snapshot(e, taskId)).task.status;

test('a full run over HTTP: create, review plan, answer a question, approve final merge', async () => {
  const plan: PlanSpec = { nodes: [spec('a')] };
  const e = await setup(masterPlans(plan), async (i, tools) => {
    if (i.prompt.includes('blue')) return writeOwn(i);
    await tools.askHuman(i.node.id, { question: 'Which colour?' });
    return {};
  });
  const created = await call(e, 'POST', '/api/tasks', NEW);
  expect(created.status).toBe(200);
  const taskId = created.json.taskId as string;
  expect(getTask(e.db, taskId)).toMatchObject({ title: 'Build the demo.', description: 'Build the demo.\nMore.' });
  expect((await call(e, 'GET', '/api/session')).json.running).toEqual([taskId]);

  const review = await openOf(e, taskId, 'plan_review');
  expect((await call(e, 'POST', `/api/requests/${review.id}`, { decision: 'approve', plan })).status).toBe(200);
  const question = await openOf(e, taskId, 'question');
  expect(question.detail).toMatchObject({ question: 'Which colour?' });
  expect((await call(e, 'POST', `/api/requests/${question.id}`, { answer: 'blue' })).status).toBe(200);
  const merge = await openOf(e, taskId, 'approval', () => true);
  expect(merge.approvalKind).toBe('final_merge');
  expect((await call(e, 'POST', `/api/requests/${merge.id}`, { approved: true })).status).toBe(200);

  await until(async () => (await statusOf(e, taskId)) === 'done');
  const snap = await snapshot(e, taskId);
  expect(snap.task.mergedToTarget).toBe(true);
  expect(git(e.repo.dir, 'show', 'main:a.txt')).toBe('a');
  expect((await call(e, 'GET', '/api/session')).json.running).toEqual([]);
  expect(e.host.closed()).toBe(true);
}, T);

test('answering an expired request is 409 and changes nothing', async () => {
  const plan: PlanSpec = { nodes: [spec('a')] };
  const e = await setup(masterPlans(plan), writeOwn);
  const taskId = (await call(e, 'POST', '/api/tasks', NEW)).json.taskId as string;
  const review = await openOf(e, taskId, 'plan_review');
  expect((await call(e, 'POST', `/api/requests/${review.id}`, { decision: 'approve', plan })).status).toBe(200);
  const before = JSON.stringify(getHumanRequest(e.db, review.id));
  const again = await call(e, 'POST', `/api/requests/${review.id}`, { decision: 'revise', feedback: 'no' });
  expect(again).toEqual({ status: 409, json: { error: 'request expired' } });
  expect(JSON.stringify(getHumanRequest(e.db, review.id))).toBe(before);
  expect((await call(e, 'POST', '/api/requests/nope', { answer: 'x' })).status).toBe(404);
}, T);

test('a reply of the wrong shape is 400 and the request stays open', async () => {
  const plan: PlanSpec = { nodes: [spec('a')] };
  const e = await setup(masterPlans(plan), writeOwn);
  const taskId = (await call(e, 'POST', '/api/tasks', NEW)).json.taskId as string;
  const review = await openOf(e, taskId, 'plan_review');
  const bad = await call(e, 'POST', `/api/requests/${review.id}`, { approved: true });
  expect(bad.status).toBe(400);
  expect(bad.json.error).toContain('plan_review');
  expect(JSON.stringify(bad.json)).not.toMatch(/\bat \w.*:\d+/); // no stack trace
  expect(getHumanRequest(e.db, review.id)!.status).toBe('open');
  expect((await call(e, 'POST', `/api/requests/${review.id}`, 'not json')).status).toBe(400);
  expect((await call(e, 'POST', `/api/requests/${review.id}`, [1])).status).toBe(400);
}, T);

test('an invalid edited plan: 200, then a new plan_review with errors; a valid plan then runs', async () => {
  const submitted: PlanSpec = { nodes: [spec('a')] };
  const invalid: PlanSpec = { nodes: [spec('a', { doneCommands: [] }), spec('b', { dependsOn: ['ghost'] })] };
  const e = await setup(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, submitted);
    else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwn);
  const taskId = (await call(e, 'POST', '/api/tasks', NEW)).json.taskId as string;
  const first = await openOf(e, taskId, 'plan_review');
  expect((await call(e, 'POST', `/api/requests/${first.id}`, { decision: 'approve', plan: invalid })).status).toBe(200);
  const second = await openOf(e, taskId, 'plan_review', (d) => Array.isArray(d.errors));
  expect(second.id).not.toBe(first.id);
  expect((second.detail as { errors: unknown[] }).errors.length).toBeGreaterThan(0);
  expect(listNodes(e.db, taskId).filter((n) => n.key !== 'master')).toHaveLength(0);
  expect((await call(e, 'POST', `/api/requests/${second.id}`, { decision: 'approve', plan: submitted })).status).toBe(200);
  const merge = await openOf(e, taskId, 'approval');
  await call(e, 'POST', `/api/requests/${merge.id}`, { approved: true });
  await until(async () => (await statusOf(e, taskId)) === 'done');
  expect(listNodes(e.db, taskId).filter((n) => n.key === 'a')).toHaveLength(1);
}, T);

test('node actions call GraphControl and return its reply; no running task -> 409', async () => {
  const plan: PlanSpec = { nodes: [spec('a')] };
  let release = (): void => {};
  const gate = new Promise<void>((r) => { release = r; });
  const e = await setup(masterPlans(plan), async (i) => { await gate; return writeOwn(i); });
  const taskId = (await call(e, 'POST', '/api/tasks', NEW)).json.taskId as string;
  const review = await openOf(e, taskId, 'plan_review');
  await call(e, 'POST', `/api/requests/${review.id}`, { decision: 'approve', plan });
  const node = await until(() => listNodes(e.db, taskId).find((n) => n.key === 'a' && n.status === 'running'));

  const paused = await call(e, 'POST', `/api/nodes/${node.id}/actions`, { action: 'pause' });
  expect(paused.status).toBe(200);
  expect(paused.json).toEqual({ ok: true, text: expect.any(String) });
  const msg = await call(e, 'POST', `/api/nodes/${node.id}/actions`, { action: 'message', text: 'hello' });
  expect(msg.status).toBe(200);
  const refused = await call(e, 'POST', `/api/nodes/${node.id}/actions`, { action: 'rerun', edits: { vendor: 'nope' } });
  expect(refused.status).toBe(200);
  expect(refused.json.ok).toBe(false);
  expect((await call(e, 'POST', `/api/nodes/${node.id}/actions`, { action: 'dance' })).status).toBe(400);
  expect((await call(e, 'POST', `/api/nodes/${node.id}/actions`, { action: 'message' })).status).toBe(400);
  expect((await call(e, 'POST', '/api/nodes/nope/actions', { action: 'pause' })).status).toBe(404);

  release();
  expect((await call(e, 'POST', `/api/nodes/${node.id}/actions`, { action: 'resume' })).status).toBe(200);
  const merge = await openOf(e, taskId, 'approval');
  await call(e, 'POST', `/api/requests/${merge.id}`, { approved: true });
  await until(async () => (await statusOf(e, taskId)) === 'done');
  const late = await call(e, 'POST', `/api/nodes/${node.id}/actions`, { action: 'pause' });
  expect(late).toEqual({ status: 409, json: { error: 'the task is not running' } });
}, T);

test('a node action that the task does not answer within the cap is 202 queued', async () => {
  const never = new Promise<{ ok: boolean; text: string }>(() => {});
  const control: GraphControl = {
    pause: () => never, resume: () => never, message: () => never, rerun: () => never, retune: () => never, revert: () => never, cancel: () => {},
  };
  const e = await setup(masterPlans({ nodes: [spec('a')] }), writeOwn, {
    replyTimeoutMs: 80, runner: (r) => ({ ...r, control: () => control }),
  });
  const taskId = (await call(e, 'POST', '/api/tasks', NEW)).json.taskId as string;
  const nodeId = listNodes(e.db, taskId)[0]!.id;
  const started = Date.now();
  const r = await call(e, 'POST', `/api/nodes/${nodeId}/actions`, { action: 'pause' });
  expect(r).toEqual({ status: 202, json: { ok: true, queued: true, text: 'queued — the node will act on it when its current step ends' } });
  expect(Date.now() - started).toBeLessThan(3000);
}, T);

test("POST /api/nodes/:id/actions {action:'retune'} reaches the control and returns its reply", async () => {
  const seen: unknown[] = [];
  const reply = (text: string) => Promise.resolve({ ok: true, text });
  const never = new Promise<{ ok: boolean; text: string }>(() => {});
  const control: GraphControl = {
    pause: () => never, resume: () => never, message: () => never, rerun: () => never, revert: () => never, cancel: () => {},
    retune: (nodeId, edits) => { seen.push([nodeId, edits]); return reply('Node a uses effort high from its next turn; its work and conversation are kept.'); },
  };
  const e = await setup(masterPlans({ nodes: [spec('a')] }), writeOwn, { runner: (r) => ({ ...r, control: () => control }) });
  const taskId = (await call(e, 'POST', '/api/tasks', NEW)).json.taskId as string;
  const nodeId = listNodes(e.db, taskId)[0]!.id;

  const r = await call(e, 'POST', `/api/nodes/${nodeId}/actions`, { action: 'retune', model: null, effort: 'high' });
  expect(r).toEqual({ status: 200, json: { ok: true, text: 'Node a uses effort high from its next turn; its work and conversation are kept.' } });
  expect((await call(e, 'POST', `/api/nodes/${nodeId}/actions`, { action: 'retune', effort: 'low' })).status).toBe(200);
  expect(seen).toEqual([[nodeId, { model: null, effort: 'high' }], [nodeId, { effort: 'low' }]]);
}, T);

test('a reply that blocks past the cap is 202 queued', async () => {
  const e = await setup(masterPlans({ nodes: [spec('a')] }), writeOwn, {
    replyTimeoutMs: 80, runner: (r) => ({ ...r, respond: () => new Promise<void>(() => {}) }),
  });
  const r = await call(e, 'POST', '/api/requests/whatever', { answer: 'x' });
  expect(r.status).toBe(202);
  expect(r.json).toMatchObject({ ok: true, queued: true });
}, T);

test('a second task while one is running is 409; bad new-task bodies are 400', async () => {
  const e = await setup(masterPlans({ nodes: [spec('a')] }), writeOwn);
  const bad: [unknown, RegExp][] = [
    [{}, /text/], [{ ...NEW, masterVendor: 'gpt' }, /master/], [{ ...NEW, vendors: ['codex'] }, /include the master/],
    [{ ...NEW, vendors: ['claude'], models: { codex: 'x' } }, /codex model needs codex/], [{ ...NEW, maxParallel: 9 }, /maxParallel/],
    [{ ...NEW, gateFixMax: -1 }, /gateFixMax/], [{ ...NEW, autonomy: 'read' }, /autonomy/], [{ ...NEW, extra: 1 }, /unknown field/],
  ];
  for (const [body, re] of bad) {
    const r = await call(e, 'POST', '/api/tasks', body);
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(re);
  }
  expect((await call(e, 'GET', '/api/tasks')).json).toEqual([]);
  const first = await call(e, 'POST', '/api/tasks', NEW);
  expect(first.status).toBe(200);
  expect(await call(e, 'POST', '/api/tasks', NEW)).toEqual({ status: 409, json: { error: 'a task is already running' } });
  expect((await call(e, 'GET', '/api/tasks')).json).toHaveLength(1);
}, T);

test("NewTaskRequest.efforts is checked (unknown vendor, vendor not in the task, unsupported effort) and the master starts with its vendor's effort", async () => {
  const source = sourceOf(catalogWith([codexModel('gpt-a', ['low', 'high'])]));
  const e = await setup(async (i, tools) => {
    await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'only the master was needed' });
    return {};
  }, writeOwn, { catalog: source });
  const bad: [unknown, string][] = [
    [{ ...NEW, efforts: 'high' }, 'efforts must be an object'],
    [{ ...NEW, efforts: { gpt: 'high' } }, 'efforts: unknown vendor "gpt"; use claude, codex'],
    [{ ...NEW, efforts: { claude: '' } }, 'claude effort must be a non-empty text'],
    [{ ...NEW, vendors: ['claude'], efforts: { codex: 'low' } }, 'a codex effort needs codex in vendors'],
    [{ ...NEW, efforts: { claude: 'turbo' } }, 'claude effort: effort "turbo" is not supported by claude; use one of: low, medium, high, xhigh, max, or leave it out.'],
    [{ ...NEW, models: { codex: 'gpt-a' }, efforts: { codex: 'medium' } },
      'codex effort: effort "medium" is not supported by codex model "gpt-a"; use one of: low, high, or leave it out.'],
    [{ ...NEW, models: { claude: 'gpt-a' } }, 'claude model: model "gpt-a" is not available on claude; use one of: fable, opus, sonnet, haiku, or leave it out.'],
    [{ ...NEW, models: { codex: 'gpt-z' } }, 'codex model: model "gpt-z" is not available on codex; use one of: gpt-a, or leave it out.'],
  ];
  for (const [body, error] of bad) expect(await call(e, 'POST', '/api/tasks', body)).toEqual({ status: 400, json: { error } });
  expect((await call(e, 'GET', '/api/tasks')).json).toEqual([]);

  // A Claude-only task does not fetch Codex's list (D3); its master starts with Claude's model and effort.
  const gets = source.gets;
  const cl = await call(e, 'POST', '/api/tasks', { ...NEW, vendors: ['claude'], models: { claude: 'opus' }, efforts: { claude: 'high' } });
  expect(cl.status).toBe(200);
  expect(source.gets).toBe(gets);
  expect(listNodes(e.db, cl.json.taskId as string).find((n) => n.key === 'master')).toMatchObject({ vendor: 'claude', model: 'opus', effort: 'high' });
  await until(async () => (await statusOf(e, cl.json.taskId as string)) === 'failed');
  await until(() => e.runner.running().length === 0);

  // A task with Codex fetches it; a Codex master starts with Codex's effort, not Claude's.
  const cx = await call(e, 'POST', '/api/tasks', { ...NEW, masterVendor: 'codex', models: { codex: 'gpt-a' }, efforts: { claude: 'max', codex: 'low' } });
  expect(cx.status).toBe(200);
  expect(source.gets).toBeGreaterThan(gets);
  expect(listNodes(e.db, cx.json.taskId as string).find((n) => n.key === 'master')).toMatchObject({ vendor: 'codex', model: 'gpt-a', effort: 'low' });
  await until(async () => (await statusOf(e, cx.json.taskId as string)) === 'failed');
}, T);

const finishAtOnce: Script = async (i, tools) => {
  await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'only the master was needed' });
  return {};
};
const masterOf = (e: Env, taskId: string) => listNodes(e.db, taskId).find((n) => n.key === 'master');

test("a new task without masterVendor takes the 主控 card's vendor", async () => {
  const e = await setup(finishAtOnce, writeOwn);
  setRoute(e.db, { role: ORCHESTRATOR_ROLE, vendor: 'codex', model: null, effort: null }, FALLBACK);
  const { masterVendor: _omit, ...noMaster } = NEW;
  const both = await call(e, 'POST', '/api/tasks', { ...noMaster, vendors: ['claude', 'codex'] });
  expect(both.status).toBe(200);
  expect(masterOf(e, both.json.taskId as string)).toMatchObject({ vendor: 'codex' });
  await until(async () => (await statusOf(e, both.json.taskId as string)) === 'failed');
  await until(() => e.runner.running().length === 0);
  // A task that does not use the card's vendor keeps claude.
  const one = await call(e, 'POST', '/api/tasks', { ...noMaster, vendors: ['claude'] });
  expect(one.status).toBe(200);
  expect(masterOf(e, one.json.taskId as string)).toMatchObject({ vendor: 'claude' });
  await until(async () => (await statusOf(e, one.json.taskId as string)) === 'failed');
}, T);

test('masterModel and masterEffort set the master only', async () => {
  const e = await setup(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('a')] });
    else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwn);
  const r = await call(e, 'POST', '/api/tasks', { ...NEW, vendors: ['claude'], models: { claude: 'sonnet' }, masterModel: 'opus', masterEffort: 'high' });
  expect(r.status).toBe(200);
  const id = r.json.taskId as string;
  expect(masterOf(e, id)).toMatchObject({ vendor: 'claude', model: 'opus', effort: 'high' });
  const plan = await openOf(e, id, 'plan_review');
  await call(e, 'POST', `/api/requests/${plan.id}`, { decision: 'approve', plan: { nodes: [spec('a')] } });
  // The task's default stays sonnet: a later node gets it, not the master's choice.
  const child = await until(() => listNodes(e.db, id).find((n) => n.key === 'a'));
  expect(child.model).toBe('sonnet');
  await call(e, 'POST', `/api/tasks/${id}/cancel`);
}, T);

test('a master model the catalog does not offer is a 400 naming it; masterModel must be a non-empty text', async () => {
  const e = await setup(finishAtOnce, writeOwn);
  const r = await call(e, 'POST', '/api/tasks', { ...NEW, masterModel: 'gpt-z' });
  expect(r.status).toBe(400);
  expect(r.json.error).toMatch(/^master model: /);
  const eff = await call(e, 'POST', '/api/tasks', { ...NEW, masterModel: 'opus', masterEffort: 'turbo' });
  expect(eff.status).toBe(400);
  expect(eff.json.error).toMatch(/^master effort: /);
  for (const body of [{ ...NEW, masterModel: '' }, { ...NEW, masterEffort: '' }]) {
    expect((await call(e, 'POST', '/api/tasks', body)).status).toBe(400);
  }
  expect((await call(e, 'GET', '/api/tasks')).json).toEqual([]);
}, T);

test('a new task may set maxDepth from 1 to 3; the master plans within it', async () => {
  const prompts: string[] = [];
  const e = await setup(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      prompts.push(i.prompt);
      await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'only the prompt was needed' });
    }
    return {};
  }, writeOwn);
  for (const maxDepth of [0, 4, 1.5, '2']) {
    const r = await call(e, 'POST', '/api/tasks', { ...NEW, maxDepth });
    expect(r).toEqual({ status: 400, json: { error: 'maxDepth must be an integer from 1 to 3' } });
  }
  const deep = await call(e, 'POST', '/api/tasks', { ...NEW, maxDepth: 2 });
  expect(deep.status).toBe(200);
  await until(async () => (await statusOf(e, deep.json.taskId as string)) === 'failed');
  await until(() => e.runner.running().length === 0); // the task reads failed before its run has settled and freed the runner
  const flat = await call(e, 'POST', '/api/tasks', NEW);
  expect(flat.status).toBe(200);
  await until(async () => (await statusOf(e, flat.json.taskId as string)) === 'failed');
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain('at most 2 level(s) of nodes');
  expect(prompts[0]).toContain('Mark mayDelegate: true only on a node');
  expect(prompts[1]).toContain('at most 1 level(s) of nodes'); // the default
  expect(prompts[1]).not.toContain('mayDelegate');
}, T);

test('starting on a repository that is not ready is 400 and nothing stays running', async () => {
  const e = await setup(masterPlans({ nodes: [spec('a')] }), writeOwn);
  const bare = await makeTempRepo({ commit: false });
  const srv = await startHttpServer({
    db: e.db, repoPath: bare.dir, webRoot: null,
    runner: createTaskRunner({ db: e.db, repoPath: bare.dir, dataDir: path.join(bare.dir, '..', 'd'), exec: scriptedExecutor(async () => ({})), startTools: e.host.start, catalog: sourceOf() }),
  });
  try {
    const r = await fetch(`${srv.url}/api/tasks`, { method: 'POST', headers: { 'X-Trellis-Token': srv.token, 'Content-Type': 'application/json' }, body: JSON.stringify(NEW) });
    expect(r.status).toBe(400);
    expect(typeof ((await r.json()) as { error: string }).error).toBe('string');
  } finally { await srv.close(); }
}, T);

test('cancel: stops the running task; a task that is not running is 409', async () => {
  const e = await setup(async () => { await sleep(60_000); return {}; }, writeOwn);
  const taskId = (await call(e, 'POST', '/api/tasks', NEW)).json.taskId as string;
  expect((await call(e, 'POST', '/api/tasks/nope/cancel')).status).toBe(404);
  expect((await call(e, 'POST', `/api/tasks/${taskId}/cancel`)).json).toEqual({ ok: true });
  await until(async () => (await statusOf(e, taskId)) === 'canceled');
  await until(() => e.runner.running().length === 0);
  expect((await call(e, 'POST', `/api/tasks/${taskId}/cancel`)).status).toBe(409);
  expect((await call(e, 'GET', `/api/tasks/${taskId}/cancel`)).status).toBe(405);
}, T);

test('F2: a done task whose target got dirty is not merged; the kernel notice is an event on the master', async () => {
  const plan: PlanSpec = { nodes: [spec('a')] };
  const e = await setup(async (i, tools) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, plan);
    else if (isWake(i.prompt)) {
      fs.writeFileSync(path.join(e.repo.dir, 'README.md'), '# edited, not committed\n'); // the user's checkout is dirty now
      await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, writeOwn);
  const taskId = (await call(e, 'POST', '/api/tasks', NEW)).json.taskId as string;
  const review = await openOf(e, taskId, 'plan_review');
  await call(e, 'POST', `/api/requests/${review.id}`, { decision: 'approve', plan });
  await until(async () => (await statusOf(e, taskId)) === 'done');

  const snap = await snapshot(e, taskId);
  expect(snap.task.mergedToTarget).toBe(false);
  const master = snap.nodes.find((n) => n.parentId === null)!;
  const branch = listNodes(e.db, taskId).find((n) => n.id === master.id)!.branch!;
  const events = (await call(e, 'GET', `/api/nodes/${master.id}/events`)).json.events as { event: { kind: string; level?: string; message?: string } }[];
  const notices = events.map((x) => x.event).filter((x) => x.kind === 'notice');
  expect(notices).toEqual([expect.objectContaining({
    level: 'warning', message: expect.stringMatching(new RegExp(`did not merge it into main: .*uncommitted changes.*git merge ${branch}`)),
  })]);
}, T);

test('F4a: a snapshot says whether this service runs the task (live)', async () => {
  const plan: PlanSpec = { nodes: [spec('a')] };
  const e = await setup(masterPlans(plan), writeOwn);
  const taskId = (await call(e, 'POST', '/api/tasks', NEW)).json.taskId as string;
  // A task another process left "running" (its service is gone, or it is another trellis on the same data).
  const ghost = createTask(e.db, { title: 'ghost', description: 'd', repoPath: e.repo.dir, mode: 'graph' }).id;
  expect(getTask(e.db, ghost)!.status).toBe('running');

  expect((await snapshot(e, taskId)).live).toBe(true);
  expect((await snapshot(e, ghost)).live).toBe(false);
  const review = await openOf(e, taskId, 'plan_review');
  await call(e, 'POST', `/api/requests/${review.id}`, { decision: 'approve', plan });
  const merge = await openOf(e, taskId, 'approval');
  await call(e, 'POST', `/api/requests/${merge.id}`, { approved: true });
  await until(async () => (await statusOf(e, taskId)) === 'done');
  await until(() => e.runner.running().length === 0);
  expect((await snapshot(e, taskId)).live).toBe(false);
}, T);

test('F4b: answering a request of a task this service does not run is 409, and the request stays open', async () => {
  const e = await setup(masterPlans({ nodes: [spec('a')] }), writeOwn);
  const taskId = (await call(e, 'POST', '/api/tasks', NEW)).json.taskId as string;
  await openOf(e, taskId, 'plan_review'); // this service runs a task of its own meanwhile
  const ghost = createTask(e.db, { title: 'ghost', description: 'd', repoPath: e.repo.dir, mode: 'graph' }).id;
  const foreign = createHumanRequest(e.db, { taskId: ghost, nodeId: null, kind: 'question', detail: { question: 'Still there?' } });

  const r = await call(e, 'POST', `/api/requests/${foreign.id}`, { answer: 'yes' });

  expect(r).toEqual({ status: 409, json: { error: 'the task of this request is not run by this service' } });
  expect(getHumanRequest(e.db, foreign.id)!.status).toBe('open');
}, T);

test('closeAll cancels the running task and leaves the target branch untouched', async () => {
  const plan: PlanSpec = { nodes: [spec('a')] };
  const e = await setup(masterPlans(plan), writeOwn);
  const taskId = (await call(e, 'POST', '/api/tasks', NEW)).json.taskId as string;
  const review = await openOf(e, taskId, 'plan_review');
  await call(e, 'POST', `/api/requests/${review.id}`, { decision: 'approve', plan });
  await openOf(e, taskId, 'approval'); // the final merge waits for a person
  const mainBefore = git(e.repo.dir, 'rev-parse', 'main');

  await e.runner.closeAll();

  expect(git(e.repo.dir, 'rev-parse', 'main')).toBe(mainBefore);
  expect(getTask(e.db, taskId)!.status).toBe('canceled');
  expect(e.runner.running()).toEqual([]);
  expect(e.host.closed()).toBe(true);
  expect(listHumanRequests(e.db, taskId, 'open')).toEqual([]);
  await expect(e.runner.start(NEW as never)).rejects.toThrow(/shutting down/);
}, T);

test('a message to a node and the answer to a question are offered to the card service', async () => {
  const heard: { taskId: string; nodeId: string; text: string }[] = [];
  const cards = { userMessage: (a: { taskId: string; nodeId: string; text: string }) => { heard.push(a); } } as unknown as CardService;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const plan: PlanSpec = { nodes: [spec('a')] };
  const e = await setup(masterPlans(plan), async (i, tools) => {
    if (i.prompt.includes('blue')) { await gate; return writeOwn(i); }
    await tools.askHuman(i.node.id, { question: 'Which colour?' });
    return {};
  }, { cards });
  const taskId = (await call(e, 'POST', '/api/tasks', NEW)).json.taskId as string;
  const review = await openOf(e, taskId, 'plan_review');
  await call(e, 'POST', `/api/requests/${review.id}`, { decision: 'approve', plan });
  const question = await openOf(e, taskId, 'question');
  expect((await call(e, 'POST', `/api/requests/${question.id}`, { answer: 'blue' })).status).toBe(200);
  const node = await until(() => listNodes(e.db, taskId).find((n) => n.key === 'a' && n.status === 'running'));
  expect(heard).toEqual([{ taskId, nodeId: node.id, text: 'blue' }]);
  expect((await call(e, 'POST', `/api/nodes/${node.id}/actions`, { action: 'pause' })).status).toBe(200);
  expect((await call(e, 'POST', `/api/nodes/${node.id}/actions`, { action: 'message', text: 'use newApi' })).status).toBe(200);
  expect((await call(e, 'POST', `/api/nodes/${node.id}/actions`, { action: 'message' })).status).toBe(400);
  expect(heard.slice(1)).toEqual([{ taskId, nodeId: node.id, text: 'use newApi' }]);
  release();
  await call(e, 'POST', `/api/nodes/${node.id}/actions`, { action: 'resume' });
}, T);

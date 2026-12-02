import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { headlessHuman, type HumanChannel } from '../../src/graph/human.js';
import { createToolHandlers, type HandlerContext } from '../../src/graph/toolHandlers.js';
import { DEFAULT_LIMITS } from '../../src/graph/scheduler.js';
import { createUiHumanChannel } from '../../src/human/uiChannel.js';
import { onStoreChange } from '../../src/store/changes.js';
import { openDb, type Db } from '../../src/store/db.js';
import {
  countMetrics, createNode, createTask, getNode, listHumanRequests, transitionNode,
} from '../../src/store/repo.js';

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
});

const DENY_HEADLESS = 'No human is available to approve this. The kernel runs your done-criteria checks itself.';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 5000): Promise<void> => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await sleep(10);
};

function handlers(human: HumanChannel, turn: AbortSignal = new AbortController().signal) {
  const ctx: HandlerContext = {
    db, taskId, masterId: nodeId, human, limits: DEFAULT_LIMITS, masterVendor: 'claude', vendors: ['claude'], models: {},
    state: { planAccepted: false, finish: null, fresh: new Set(), reopens: new Map(), round: 1, looping: false },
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

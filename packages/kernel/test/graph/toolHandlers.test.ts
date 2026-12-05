// Model and effort through the parent's tools (Plan 6a Task 3): plan_submit, node_add and node_rerun take them from the
// plan or the call, fill the rest from the role's route and the task's defaults, and check new values against the catalog.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { NodeRecord, Vendor } from '../../src/core/types.js';
import { headlessHuman } from '../../src/graph/human.js';
import { Parents } from '../../src/graph/parents.js';
import type { PlanNodeSpec } from '../../src/graph/plan.js';
import { DEFAULT_LIMITS } from '../../src/graph/scheduler.js';
import { createToolHandlers, rerunChild, type HandlerContext } from '../../src/graph/toolHandlers.js';
import { setRoute } from '../../src/roles/store.js';
import type { ModelCatalog } from '../../src/server/apiTypes.js';
import { openDb, type Db } from '../../src/store/db.js';
import { createNode, createTask, getNode, listNodes, transitionNode } from '../../src/store/repo.js';
import { catalogWith, codexModel } from '../helpers/catalog.js';

let tmp: string;
let db: Db;
let taskId: string;
let master: NodeRecord;
let parents: Parents;

const CAT = catalogWith([codexModel('gpt-a', ['low', 'high']), 'gpt-b']);

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis-th-'));
  db = openDb(path.join(tmp, 'x.db'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: tmp, mode: 'graph' }).id;
  master = running(createNode(db, { taskId, parentId: null, role: 'orchestrator', vendor: 'claude', model: null, brief: 'b', cwd: tmp, key: 'master', title: 'M', depth: 0 }));
  parents = new Parents();
  parents.add(master.id, true);
});
afterEach(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

function running(n: NodeRecord): NodeRecord {
  for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, n.id, s);
  return getNode(db, n.id)!;
}
/** A queued new version starts and fails. */
function fail(n: NodeRecord): NodeRecord {
  transitionNode(db, n.id, 'running');
  return transitionNode(db, n.id, 'failed');
}
/** A child of the master that failed, on `vendor` with `effort`. */
function failedChild(key: string, vendor: Vendor, effort: string | null, model: string | null = null): NodeRecord {
  const n = running(createNode(db, {
    taskId, parentId: master.id, role: 'general-engineer', vendor, model, effort, brief: 'b', cwd: tmp, key, title: key, depth: 1,
    doneCommands: ['npm test'],
  }));
  return transitionNode(db, n.id, 'failed');
}

function context(o: {
  efforts?: Partial<Record<Vendor, string>>; models?: Partial<Record<Vendor, string>>; catalog?: ModelCatalog; notices?: string[];
} = {}): HandlerContext {
  return {
    db, taskId, masterId: master.id, human: headlessHuman(), limits: DEFAULT_LIMITS,
    masterVendor: 'claude', vendors: ['claude', 'codex'], models: o.models ?? {}, efforts: o.efforts ?? {}, catalog: o.catalog ?? CAT, parents,
    isDelegating: () => false, signal: new AbortController().signal, turnSignal: () => new AbortController().signal, flow: null,
    notice: (t) => { o.notices?.push(t); },
  };
}

const spec = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec =>
  ({ key, title: `T ${key}`, goal: `g ${key}`, deliverables: 'd', doneCommands: ['npm test'], ...over });
const byKey = (key: string): NodeRecord => listNodes(db, taskId).filter((n) => n.key === key).at(-1)!;
const settings = (n: NodeRecord) => ({ vendor: n.vendor, model: n.model, effort: n.effort });

test("plan nodes take the plan's effort, then their route's (same vendor), then the task's default for their vendor", async () => {
  setRoute(db, { role: 'reviewer', vendor: 'codex', model: 'gpt-a', effort: 'high' }, CAT);
  const h = createToolHandlers(context({ efforts: { claude: 'max', codex: 'low' }, models: { codex: 'gpt-b' } }));
  const r = await h.planSubmit(master.id, { nodes: [
    spec('a', { vendor: 'claude', effort: 'low' }),
    spec('b', { role: 'reviewer' }),
    spec('c', { vendor: 'codex' }),
    spec('d'),
    spec('e', { role: 'reviewer', vendor: 'claude' }),
  ] });
  expect(r.ok).toBe(true);
  expect(settings(byKey('a'))).toEqual({ vendor: 'claude', model: null, effort: 'low' });
  expect(settings(byKey('b'))).toEqual({ vendor: 'codex', model: 'gpt-a', effort: 'high' });
  expect(settings(byKey('c'))).toEqual({ vendor: 'codex', model: 'gpt-b', effort: 'low' });
  expect(settings(byKey('d'))).toEqual({ vendor: 'claude', model: null, effort: 'max' });
  expect(settings(byKey('e'))).toEqual({ vendor: 'claude', model: null, effort: 'max' });
});

test('plan_submit refuses a model or effort the catalog does not offer, checking a node without a vendor on its route\'s vendor', async () => {
  setRoute(db, { role: 'reviewer', vendor: 'codex', model: null }, CAT);
  const h = createToolHandlers(context());
  const r = await h.planSubmit(master.id, { nodes: [
    spec('a', { role: 'reviewer', effort: 'xhigh' }),
    spec('b', { vendor: 'claude', model: 'gpt-a' }),
  ] });
  expect(r).toEqual({ ok: false, text: [
    'The plan was rejected. Fix these problems and call plan_submit again:',
    '- Node "a": effort "xhigh" is not supported by codex; use one of: low, medium, high, or leave it out.',
    '- Node "b": model "gpt-a" is not available on claude; use one of: fable, opus, sonnet, haiku, or leave it out.',
  ].join('\n') });
  expect(listNodes(db, taskId)).toHaveLength(1);
});

test('node_add and node_rerun take an effort and check it', async () => {
  parents.root().planAccepted = true;
  const h = createToolHandlers(context());
  // node_add: the node structure takes an effort, checked like a plan's.
  expect(await h.nodeAdd(master.id, { nodes: [spec('x', { vendor: 'codex', model: 'gpt-a', effort: 'medium' })] })).toEqual({ ok: false, text: [
    'The new nodes were rejected. Fix these problems and call node_add again:',
    '- Node "x": effort "medium" is not supported by codex model "gpt-a"; use one of: low, high, or leave it out.',
  ].join('\n') });
  expect((await h.nodeAdd(master.id, { nodes: [spec('x', { vendor: 'codex', model: 'gpt-a', effort: 'high' })] })).ok).toBe(true);
  expect(settings(byKey('x'))).toEqual({ vendor: 'codex', model: 'gpt-a', effort: 'high' });

  // node_rerun: an effort for the new version, checked against its vendor and model.
  const w = failedChild('w', 'claude', null);
  const rejected = (problem: string) => ({ ok: false, text: `The rerun was rejected. Fix these problems and call node_rerun again:\n- Node "w": ${problem}` });
  expect(await h.nodeRerun(master.id, { key: 'w', effort: 'turbo' }))
    .toEqual(rejected('effort "turbo" is not supported by claude; use one of: low, medium, high, xhigh, max, or leave it out.'));
  expect(await h.nodeRerun(master.id, { key: 'w', vendor: 'codex', model: 'gpt-z' }))
    .toEqual(rejected('model "gpt-z" is not available on codex; use one of: gpt-a, gpt-b, or leave it out.'));
  expect(await h.nodeRerun(master.id, { key: 'w', vendor: 'codex', model: 'gpt-a', effort: 'medium' }))
    .toEqual(rejected('effort "medium" is not supported by codex model "gpt-a"; use one of: low, high, or leave it out.'));
  expect(byKey('w').id).toBe(w.id); // nothing was rerun
  expect((await h.nodeRerun(master.id, { key: 'w', effort: 'xhigh' })).ok).toBe(true);
  expect(byKey('w')).toMatchObject({ version: 2, vendor: 'claude', model: null, effort: 'xhigh' });
});

test("a rerun on another vendor without an effort takes the new vendor's task default", async () => {
  parents.root().planAccepted = true;
  const ctx = context({ efforts: { claude: 'max', codex: 'low' } });
  const h = createToolHandlers(ctx);
  failedChild('w', 'claude', 'high');
  // Another vendor: that vendor's default, not the old vendor's effort.
  expect((await h.nodeRerun(master.id, { key: 'w', vendor: 'codex' })).ok).toBe(true);
  const v2 = byKey('w');
  expect(v2).toMatchObject({ version: 2, vendor: 'codex', effort: 'low' });
  // The same vendor: the old version's effort stays.
  fail(v2);
  ctx.efforts = { claude: 'max', codex: 'medium' };
  expect((await h.nodeRerun(master.id, { key: 'w' })).ok).toBe(true);
  const v3 = byKey('w');
  expect(v3).toMatchObject({ version: 3, vendor: 'codex', effort: 'low' });
  // The user's rerun takes the same rule (rerunChild without an effort).
  const v4 = rerunChild(ctx, fail(v3), { vendor: 'claude', model: null, note: undefined, doneCommands: undefined, from: 'user' }, false);
  expect(v4).toMatchObject({ version: 4, vendor: 'claude', effort: 'max' });
  // A vendor without a task default: null, the CLI decides.
  fail(v4);
  ctx.efforts = {};
  expect((await h.nodeRerun(master.id, { key: 'w', vendor: 'codex' })).ok).toBe(true);
  expect(byKey('w')).toMatchObject({ version: 5, vendor: 'codex', effort: null });
});

/** gpt-a supports low and high, gpt-c only medium; codex's default model low, medium and high. */
const CAT2 = catalogWith([codexModel('gpt-a', ['low', 'high']), codexModel('gpt-c', ['medium'])]);

test('an inherited effort the node\'s model does not support is dropped with one notice per role or vendor, and the plan is accepted (Ruling 6)', async () => {
  setRoute(db, { role: 'reviewer', vendor: 'codex', model: null, effort: 'high' }, CAT2);
  const notices: string[] = [];
  const h = createToolHandlers(context({ models: { codex: 'gpt-c' }, efforts: { claude: 'max', codex: 'low' }, catalog: CAT2, notices }));
  const r = await h.planSubmit(master.id, { nodes: [
    spec('a', { role: 'reviewer' }), spec('b', { role: 'reviewer' }),
    spec('c', { vendor: 'codex' }), spec('d', { vendor: 'codex', model: 'gpt-a' }), spec('e', { vendor: 'codex' }),
    spec('f'),
  ] });
  expect(r.ok).toBe(true);
  // The route's high and the task's low are not gpt-c efforts: dropped to null (the CLI's default), never sent.
  expect(settings(byKey('a'))).toEqual({ vendor: 'codex', model: 'gpt-c', effort: null });
  expect(settings(byKey('b'))).toEqual({ vendor: 'codex', model: 'gpt-c', effort: null });
  expect(settings(byKey('c'))).toEqual({ vendor: 'codex', model: 'gpt-c', effort: null });
  expect(settings(byKey('e'))).toEqual({ vendor: 'codex', model: 'gpt-c', effort: null });
  // Where the model supports them they stay.
  expect(settings(byKey('d'))).toEqual({ vendor: 'codex', model: 'gpt-a', effort: 'low' });
  expect(settings(byKey('f'))).toEqual({ vendor: 'claude', model: null, effort: 'max' });
  expect(notices).toEqual([
    'the effort "high" of role "reviewer" is not supported by codex model "gpt-c"; node "a" runs with the default effort',
    'the task\'s codex effort "low" is not supported by codex model "gpt-c"; node "c" runs with the default effort',
  ]);
});

test('an explicit effort with no plan model is checked against the route\'s or the task default\'s model (Ruling 7)', async () => {
  setRoute(db, { role: 'reviewer', vendor: 'codex', model: 'gpt-a' }, CAT2);
  const h = createToolHandlers(context({ models: { codex: 'gpt-c' }, catalog: CAT2 }));
  expect(await h.planSubmit(master.id, { nodes: [
    spec('x', { role: 'reviewer', effort: 'medium' }),
    spec('y', { vendor: 'codex', effort: 'high' }),
  ] })).toEqual({ ok: false, text: [
    'The plan was rejected. Fix these problems and call plan_submit again:',
    '- Node "x": effort "medium" is not supported by codex model "gpt-a"; use one of: low, high, or leave it out.',
    '- Node "y": effort "high" is not supported by codex model "gpt-c"; use one of: medium, or leave it out.',
  ].join('\n') });
  expect((await h.planSubmit(master.id, { nodes: [spec('x', { role: 'reviewer', effort: 'high' }), spec('y', { vendor: 'codex', effort: 'medium' })] })).ok).toBe(true);
  expect(settings(byKey('x'))).toEqual({ vendor: 'codex', model: 'gpt-a', effort: 'high' });
  expect(settings(byKey('y'))).toEqual({ vendor: 'codex', model: 'gpt-c', effort: 'medium' });
});

test('a rerun drops a kept or default effort its new model does not support, with a notice (Ruling 6)', async () => {
  parents.root().planAccepted = true;
  const notices: string[] = [];
  const ctx = context({ efforts: { codex: 'low' }, catalog: CAT2, notices });
  const h = createToolHandlers(ctx);
  // The same vendor with another model: the kept effort is not a gpt-c effort.
  failedChild('w', 'codex', 'high', 'gpt-a');
  expect((await h.nodeRerun(master.id, { key: 'w', model: 'gpt-c' })).ok).toBe(true);
  const w2 = byKey('w');
  expect(w2).toMatchObject({ version: 2, vendor: 'codex', model: 'gpt-c', effort: null });
  // Another vendor: its task default is not a gpt-c effort either.
  failedChild('z', 'claude', 'max');
  expect((await h.nodeRerun(master.id, { key: 'z', vendor: 'codex', model: 'gpt-c' })).ok).toBe(true);
  expect(byKey('z')).toMatchObject({ version: 2, vendor: 'codex', model: 'gpt-c', effort: null });
  expect(notices).toEqual([
    'the effort "high" of node "w" is not supported by codex model "gpt-c"; its new version runs with the default effort',
    'the task\'s codex effort "low" is not supported by codex model "gpt-c"; node "z" runs with the default effort',
  ]);
  // An effort the parent writes is still refused, not dropped.
  fail(w2);
  expect((await h.nodeRerun(master.id, { key: 'w', effort: 'high' })).ok).toBe(false);
  // The user's rerun follows the same rule.
  const w3 = rerunChild(ctx, getNode(db, w2.id)!, { vendor: 'codex', model: 'gpt-a', note: undefined, doneCommands: undefined, from: 'user' }, false);
  expect(w3).toMatchObject({ version: 3, model: 'gpt-a', effort: null }); // gpt-c's null is kept: nothing to judge
  // Without a model change the kept effort is not judged (a hand-typed model keeps its effort).
  failedChild('k', 'codex', 'xhigh', 'gpt-legacy');
  expect((await h.nodeRerun(master.id, { key: 'k' })).ok).toBe(true);
  expect(byKey('k')).toMatchObject({ version: 2, model: 'gpt-legacy', effort: 'xhigh' });
  expect(notices).toHaveLength(2);
});

test('a plan node with the master role is rejected', async () => {
  const h = createToolHandlers(context());
  const r = await h.planSubmit(master.id, { nodes: [spec('a', { role: 'orchestrator' })] });
  expect(r.ok).toBe(false);
  expect(r.text).toContain('orchestrator');
  expect(listNodes(db, taskId)).toHaveLength(1);
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FALLBACK } from '../helpers/catalog.js';
import { headlessHuman } from '../../src/graph/human.js';
import { DEFAULT_LIMITS } from '../../src/graph/scheduler.js';
import { openDb } from '../../src/store/db.js';
import { createNode, createTask, listLedger, listNodes, transitionNode } from '../../src/store/repo.js';
import { Parents } from '../../src/graph/parents.js';
import { createToolHandlers, type HandlerContext } from '../../src/graph/toolHandlers.js';

const cleanup: string[] = [];
const dbs: { close(): void }[] = [];
afterEach(() => { for (const d of dbs.splice(0)) d.close(); for (const d of cleanup.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('Parents', () => {
  it('Parents keeps one state per parent and knows which nodes are fresh in any of them', () => {
    const parents = new Parents();
    const a = parents.add('a', true);
    const b = parents.add('b', false);
    expect(parents.root()).toBe(a);
    expect(parents.get('b')).toBe(b);
    expect(parents.get('c')).toBeUndefined();
    expect(parents.all()).toEqual([a, b]);
    a.fresh.add('x');
    b.fresh.add('y');
    expect(parents.isFresh('x')).toBe(true);
    expect(parents.isFresh('y')).toBe(true);
    expect(parents.isFresh('z')).toBe(false);
    parents.remove('b');
    expect(parents.get('b')).toBeUndefined();
    expect(parents.isFresh('y')).toBe(false);
  });

  it("a tool call is checked against the caller's own parent state", async () => {
    const parents = new Parents();
    const a = parents.add('a', true);
    const b = parents.add('b', false);
    a.planAccepted = true;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'parents-'));
    cleanup.push(tmp);
    const db = openDb(path.join(tmp, 'ga.db'));
    dbs.push(db);
    const taskId = createTask(db, { title: 't', description: 'd', repoPath: tmp, mode: 'graph' }).id;
    createNode(db, { taskId, parentId: null, role: 'worker', vendor: 'claude', model: null, brief: 'b', cwd: tmp });
    const ctx: HandlerContext = {
      db, taskId, masterId: 'a', human: headlessHuman(), limits: DEFAULT_LIMITS, masterVendor: 'claude', vendors: ['claude'], models: {}, efforts: {}, catalog: FALLBACK,
      parents, isDelegating: (id) => parents.get(id)?.root === false,
      signal: new AbortController().signal, turnSignal: () => new AbortController().signal, flow: null, notice: () => {},
    };
    const h = createToolHandlers(ctx);
    // b has no accepted plan, a has: node_add is judged against each caller's own state (a's acceptance never leaks into b).
    const fromB = await h.nodeAdd('b', { nodes: [] } as never);
    expect(fromB.ok).toBe(false);
    expect(b.planAccepted).toBe(false);
    expect(a.planAccepted).toBe(true);
    const fin = await h.taskFinish('b', { outcome: 'failed', summary: 's' });
    expect(fin.ok).toBe(false);
    expect(a.finish).toBeNull();
    expect(b.finish).toBeNull();
    // a's finish must not leak into b: b's node_message is judged by b's own state (no child, not "finished").
    a.finish = { outcome: 'done', summary: 'x' };
    const msg = await h.nodeMessage('b', { key: 'k', message: 'm' });
    expect(msg.text).not.toMatch(/already accepted/);
    a.finish = null;
    const ok = await h.taskFinish('a', { outcome: 'failed', summary: 's' });
    expect(ok.ok).toBe(true);
    expect(a.finish).toEqual({ outcome: 'failed', summary: 's' });
    expect(b.finish).toBeNull();
  });

  it('two parents keep their own plan and finish through the handlers', async () => {
    const parents = new Parents();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'parents-'));
    cleanup.push(tmp);
    const db = openDb(path.join(tmp, 'ga.db'));
    dbs.push(db);
    const taskId = createTask(db, { title: 't', description: 'd', repoPath: tmp, mode: 'graph' }).id;
    const mk = (parentId: string | null, key: string, depth: number) => {
      const n = createNode(db, { taskId, parentId, role: 'general-engineer', vendor: 'claude', model: null, brief: 'b', cwd: tmp,
        key, title: key, depth, doneCommands: ['npm test'] });
      for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, n.id, s);
      return n;
    };
    const master = mk(null, 'master', 0);
    const lead = mk(master.id, 'lead', 1);
    const a = parents.add(master.id, true);
    const b = parents.add(lead.id, false);
    const ctx: HandlerContext = {
      db, taskId, masterId: master.id, human: headlessHuman(), limits: { ...DEFAULT_LIMITS, maxDepth: 2, autoMaxDepth: 2 },
      masterVendor: 'claude', vendors: ['claude'], models: {}, efforts: {}, catalog: FALLBACK, parents, isDelegating: (id) => parents.get(id)?.root === false,
      signal: new AbortController().signal, turnSignal: () => new AbortController().signal, flow: null, notice: () => {},
    };
    const h = createToolHandlers(ctx);
    const plan = (key: string) => ({ nodes: [{ key, title: key, goal: 'g', deliverables: 'd', doneCommands: ['npm test'] }] });
    const NO_PLAN = { ok: false, text: 'no plan has been accepted yet; submit your plan with plan_submit' };
    // Each parent plans for itself: the lead's sub-plan leaves the master without one, and the other way round.
    expect(await h.nodeAdd(lead.id, plan('x'))).toEqual(NO_PLAN);
    expect((await h.planSubmit(lead.id, plan('lead-a'))).ok).toBe(true);
    expect([b.planAccepted, a.planAccepted]).toEqual([true, false]);
    expect(await h.nodeAdd(master.id, plan('x'))).toEqual(NO_PLAN);
    expect((await h.planSubmit(master.id, plan('other'))).ok).toBe(true);
    expect(a.planAccepted).toBe(true);
    expect(listNodes(db, taskId).filter((n) => n.parentId === lead.id).map((n) => [n.key, n.depth])).toEqual([['lead-a', 2]]);
    expect(listNodes(db, taskId).filter((n) => n.parentId === master.id).map((n) => n.key)).toEqual(['lead', 'other']);
    expect((await h.nodeAdd(lead.id, plan('lead-b'))).ok).toBe(true);
    // Each finishes for itself: the lead's finish is not the master's, and task_finish stays the master's.
    expect((await h.taskFinish(lead.id, { outcome: 'failed', summary: 's' })).ok).toBe(false);
    expect((await h.nodeFinish(lead.id, { outcome: 'failed', summary: 'gave up' })).ok).toBe(true);
    expect([b.finish, a.finish]).toEqual([{ outcome: 'failed', summary: 'gave up' }, null]);
    expect(await h.nodeAdd(lead.id, plan('lead-c'))).toEqual({ ok: false, text: 'node_finish was already accepted; end your turn' });
    expect((await h.nodeAdd(master.id, plan('more'))).ok).toBe(true);
    expect((await h.taskFinish(master.id, { outcome: 'failed', summary: 'm' })).ok).toBe(true);
    expect(a.finish).toEqual({ outcome: 'failed', summary: 'm' });
    expect(b.finish).toEqual({ outcome: 'failed', summary: 'gave up' });
  });

  it("a child's progress entry keeps its parent's round", async () => {
    const parents = new Parents();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'parents-'));
    cleanup.push(tmp);
    const db = openDb(path.join(tmp, 'ga.db'));
    dbs.push(db);
    const taskId = createTask(db, { title: 't', description: 'd', repoPath: tmp, mode: 'graph' }).id;
    const master = createNode(db, { taskId, parentId: null, role: 'orchestrator', vendor: 'claude', model: null, brief: 'b', cwd: tmp });
    const child = createNode(db, { taskId, parentId: master.id, role: 'worker', vendor: 'claude', model: null, brief: 'b', cwd: tmp });
    parents.add(master.id, true).round = 3;
    const ctx: HandlerContext = {
      db, taskId, masterId: master.id, human: headlessHuman(), limits: DEFAULT_LIMITS, masterVendor: 'claude', vendors: ['claude'], models: {}, efforts: {}, catalog: FALLBACK,
      parents, isDelegating: (id) => parents.get(id)?.root === false,
      signal: new AbortController().signal, turnSignal: () => new AbortController().signal, flow: null, notice: () => {},
    };
    const h = createToolHandlers(ctx);
    const entry = { satisfied: false, looping: true, progressing: false, next: 'n' };
    await h.reportProgress(child.id, entry);
    await h.reportProgress(master.id, entry);
    expect(listLedger(db, taskId, child.id).map((l) => l.round)).toEqual([3]);
    expect(listLedger(db, taskId, master.id).map((l) => l.round)).toEqual([3]);
    expect(parents.root().looping).toBe(true);
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { NodeRecord } from '../../src/core/types.js';
import { makeReviewHost, pickReviewer, reviewOn, type TaskVendors } from '../../src/review/wiring.js';
import { deleteRole, saveRole, setRoute } from '../../src/roles/store.js';
import { openDb, type Db } from '../../src/store/db.js';
import { createNode, createTask } from '../../src/store/repo.js';
import { catalogWith, codexModel, FALLBACK } from '../helpers/catalog.js';

let db: Db;
let dir: string;
let taskId: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis-wiring-'));
  db = openDb(path.join(dir, 'x.db'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: dir, mode: 'graph' }).id;
});
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const node = (vendor: 'claude' | 'codex' | 'fake', extra: Record<string, unknown> = {}): NodeRecord =>
  createNode(db, { taskId, parentId: null, role: 'general-engineer', vendor, model: null, brief: 'b', cwd: dir, key: 'w', ...extra } as never);
const task = (o: Partial<TaskVendors> = {}): TaskVendors =>
  ({ vendors: ['claude', 'codex'], masterVendor: 'claude', models: { claude: 'opus', codex: 'gpt' }, efforts: {}, catalog: FALLBACK, ...o });
const customRole = (o: Record<string, unknown>): void => {
  saveRole(db, { name: 'web-dev', title: 'Web', description: 'Builds the web UI.', writablePaths: ['web/**'], maxAutonomy: 'edits',
    doneCommands: [], review: { enabled: true, vendor: 'other', role: 'reviewer' }, ...o });
};

describe('pickReviewer', () => {
  test('other picks the first other vendor; a single-vendor task reviews with the same vendor', () => {
    const told = new Set<string>();
    const notes: string[] = [];
    const r = pickReviewer(db, node('claude'), task(), told, (t) => notes.push(t));
    expect(r).toMatchObject({ vendor: 'codex', model: 'gpt', writablePaths: [] });
    expect(r.role.name).toBe('reviewer');
    expect(pickReviewer(db, node('claude'), task({ vendors: ['claude'] }), told, (t) => notes.push(t)))
      .toMatchObject({ vendor: 'claude', model: 'opus' });
    expect(pickReviewer(db, node('fake'), task({ vendors: ['fake'] as never, masterVendor: 'codex' }), told, (t) => notes.push(t)).vendor).toBe('codex');
    expect(notes).toEqual([]);
  });

  test('a named vendor the task does not use falls back and is noticed once per role', () => {
    customRole({ review: { enabled: true, vendor: 'codex', role: 'reviewer' } });
    const told = new Set<string>();
    const notes: string[] = [];
    const w = node('claude', { role: 'web-dev' });
    const t = task({ vendors: ['claude'] });
    expect(pickReviewer(db, w, t, told, (x) => notes.push(x)).vendor).toBe('claude');
    expect(pickReviewer(db, w, t, told, (x) => notes.push(x)).vendor).toBe('claude');
    expect(notes).toEqual(['the review vendor of role "web-dev" is codex, which this task does not use; its nodes are reviewed on claude instead']);
    expect([...told]).toEqual(['web-dev']);
    // a named vendor the task does use applies as named
    expect(pickReviewer(db, w, task(), told, (x) => notes.push(x)).vendor).toBe('codex');
    expect(notes).toHaveLength(1);
  });

  test("the review role's route model applies only when its vendor is the one picked", () => {
    setRoute(db, { role: 'reviewer', vendor: 'codex', model: 'gpt-review' }, catalogWith(['gpt-review']));
    const w = node('claude');
    expect(pickReviewer(db, w, task(), new Set(), () => undefined)).toMatchObject({ vendor: 'codex', model: 'gpt-review' });
    // the picked vendor is claude (w is codex): the route points to codex, so the task's model is used
    expect(pickReviewer(db, node('codex', { key: 'w2' }), task(), new Set(), () => undefined)).toMatchObject({ vendor: 'claude', model: 'opus' });
  });

  test("a review node takes its route's effort, then the task default", () => {
    const efforts = { claude: 'max', codex: 'low' };
    // No route: the task's default for the picked vendor, else null.
    expect(pickReviewer(db, node('claude'), task({ efforts }), new Set(), () => undefined)).toMatchObject({ vendor: 'codex', effort: 'low' });
    expect(pickReviewer(db, node('claude', { key: 'w0' }), task(), new Set(), () => undefined)).toMatchObject({ vendor: 'codex', effort: null });
    setRoute(db, { role: 'reviewer', vendor: 'codex', model: null, effort: 'high' }, FALLBACK);
    // The route's effort when it points to the picked vendor.
    expect(pickReviewer(db, node('claude', { key: 'w1' }), task({ efforts }), new Set(), () => undefined))
      .toMatchObject({ vendor: 'codex', model: 'gpt', effort: 'high' });
    // Another vendor picked (w is codex): the route gives nothing, the task's default for claude applies.
    expect(pickReviewer(db, node('codex', { key: 'w2' }), task({ efforts }), new Set(), () => undefined))
      .toMatchObject({ vendor: 'claude', model: 'opus', effort: 'max' });
    // A route without an effort falls through to the task's default.
    setRoute(db, { role: 'reviewer', vendor: 'codex', model: null }, FALLBACK);
    expect(pickReviewer(db, node('claude', { key: 'w3' }), task({ efforts }), new Set(), () => undefined)).toMatchObject({ vendor: 'codex', effort: 'low' });
  });

  test("a review node drops an inherited effort its model does not support, with one notice per role or vendor (Ruling 6)", () => {
    const catalog = catalogWith([codexModel('gpt-c', ['medium'])]);
    setRoute(db, { role: 'reviewer', vendor: 'codex', model: null, effort: 'high' }, FALLBACK);
    const told = new Set<string>();
    const notes: string[] = [];
    const t = task({ models: { claude: 'opus', codex: 'gpt-c' }, efforts: { codex: 'low', claude: 'max' }, catalog });
    // The route's high with the task's codex model gpt-c: dropped, said once for the role.
    expect(pickReviewer(db, node('claude', { key: 'a' }), t, told, (x) => notes.push(x))).toMatchObject({ vendor: 'codex', model: 'gpt-c', effort: null });
    expect(pickReviewer(db, node('claude', { key: 'b' }), t, told, (x) => notes.push(x))).toMatchObject({ vendor: 'codex', effort: null });
    // Without the route's effort, the task's low is not a gpt-c effort either: said once for codex.
    setRoute(db, { role: 'reviewer', vendor: 'codex', model: null }, FALLBACK);
    expect(pickReviewer(db, node('claude', { key: 'c' }), t, told, (x) => notes.push(x))).toMatchObject({ vendor: 'codex', effort: null });
    expect(pickReviewer(db, node('claude', { key: 'd' }), t, told, (x) => notes.push(x))).toMatchObject({ vendor: 'codex', effort: null });
    // Claude's max with opus is supported.
    expect(pickReviewer(db, node('codex', { key: 'e' }), t, told, (x) => notes.push(x))).toMatchObject({ vendor: 'claude', effort: 'max' });
    expect(notes).toEqual([
      'the effort "high" of role "reviewer" is not supported by codex model "gpt-c"; node "a-review" runs with the default effort',
      'the task\'s codex effort "low" is not supported by codex model "gpt-c"; node "c-review" runs with the default effort',
    ]);
  });

  test('a deleted custom review role falls back to the built-in reviewer', () => {
    customRole({ name: 'strict', title: 'Strict', review: { enabled: false, vendor: 'other', role: 'reviewer' } });
    customRole({ review: { enabled: true, vendor: 'other', role: 'strict' } });
    const w = node('claude', { role: 'web-dev' });
    expect(pickReviewer(db, w, task(), new Set(), () => undefined).role.name).toBe('strict');
    expect(deleteRole(db, 'strict')).toBe('deleted');
    const r = pickReviewer(db, w, task(), new Set(), () => undefined);
    expect(r.role.name).toBe('reviewer');
    expect(r.writablePaths).toEqual(['web/**']);
  });
});

describe('reviewOn', () => {
  test('reviews writing nodes whose role asks for it, when the run reviews', () => {
    const w = node('claude');
    expect(reviewOn(db, true, w)).toBe(true);
    expect(reviewOn(db, false, w)).toBe(false);
    expect(reviewOn(db, true, { ...w, readOnly: true })).toBe(false);
    expect(reviewOn(db, true, { ...w, kind: 'review' })).toBe(false);
    expect(reviewOn(db, true, { ...w, role: 'reviewer' })).toBe(false); // the reviewer role does not ask for review
    expect(reviewOn(db, true, { ...w, role: 'gone' })).toBe(true); // a deleted role reviews like general-engineer
  });
});

test('makeReviewHost beats a review node before registering it and passes the rest through', async () => {
  const calls: string[] = [];
  const w = node('claude');
  const host = makeReviewHost({
    db, taskId, exec: {} as never, waits: {} as never, limits: { checkTimeoutMs: 1, turnTimeoutMs: 2 },
    register: (id) => { calls.push(`register ${id}`); return { url: 'u' } as never; },
    unregister: (id) => { calls.push(`unregister ${id}`); },
    release: async (id) => { calls.push(`release ${id}`); },
    beat: (id) => { calls.push(`beat ${id}`); },
    turnExtras: () => ({}), pick: () => ({ vendor: 'codex', model: null, effort: null, role: {} as never, writablePaths: ['x'] }),
    notice: (t) => { calls.push(`notice ${t}`); },
  });
  expect(host.register('r1')).toEqual({ url: 'u' });
  host.unregister('r1');
  await host.release('r1');
  host.notice('hi');
  expect(host.reviewerFor(w).vendor).toBe('codex');
  expect(host.limits).toEqual({ checkTimeoutMs: 1, turnTimeoutMs: 2 });
  expect(calls).toEqual(['beat r1', 'register r1', 'unregister r1', 'release r1', 'notice hi']);
});

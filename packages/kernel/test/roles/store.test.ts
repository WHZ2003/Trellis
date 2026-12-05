import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { normalizeGlob } from '../../src/memory/match.js';
import { BUILTIN_ROLES, DEFAULT_ROLE } from '../../src/roles/types.js';
import {
  RoleValidationError, capAutonomy, deleteRole, getRole, listRoles, listRoutes, resolveNodeSettings, roleOrDefault, saveRole, setRoute, workerRoles,
} from '../../src/roles/store.js';
import { openDb, type Db } from '../../src/store/db.js';
import { catalogWith, codexModel, FALLBACK } from '../helpers/catalog.js';

let db: Db;
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis-roles-')); db = openDb(path.join(dir, 'x.db')); });
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const custom = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'web-dev', title: '网页开发', description: 'Builds the web UI.', writablePaths: ['packages/web/**'],
  maxAutonomy: 'edits', doneCommands: ['npm test'], review: { enabled: true, vendor: 'other', role: 'reviewer' }, ...o,
});
const msg = (fn: () => unknown): string => {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(RoleValidationError); return (e as Error).message; }
  throw new Error('did not throw');
};

test('built-in roles exist without any row and come first', () => {
  saveRole(db, custom({ name: 'aaa' }));
  const roles = listRoles(db);
  expect(roles.map((r) => r.name)).toEqual(['orchestrator', 'general-engineer', 'reviewer', 'aaa']);
  expect(roles[1]).toMatchObject({ builtin: true, customized: false });
  expect(roles[3]).toMatchObject({ builtin: false });
  expect(getRole(db, 'reviewer')?.maxAutonomy).toBe('edits');
  expect(db.prepare('SELECT COUNT(*) AS n FROM roles').get()).toEqual({ n: 1 });
});

test('saving a custom role validates every field', () => {
  expect(msg(() => saveRole(db, custom({ name: 'Web Dev' })))).toMatch(/name.*title.*Chinese.*lowercase letters, digits and hyphens/s);
  expect(msg(() => saveRole(db, custom({ name: '网页' })))).toContain('name');
  expect(msg(() => saveRole(db, custom({ title: 'x'.repeat(41) })))).toContain('title');
  expect(msg(() => saveRole(db, custom({ description: '' })))).toContain('description');
  expect(msg(() => saveRole(db, custom({ writablePaths: ['/abs'] })))).toContain('writablePaths');
  expect(msg(() => saveRole(db, custom({ writablePaths: Array(21).fill('a') })))).toContain('writablePaths');
  expect(msg(() => saveRole(db, custom({ maxAutonomy: 'all' })))).toContain('maxAutonomy');
  expect(msg(() => saveRole(db, custom({ doneCommands: ['a\nb'] })))).toContain('doneCommands');
  expect(msg(() => saveRole(db, custom({ doneCommands: Array(11).fill('a') })))).toContain('doneCommands');
  expect(msg(() => saveRole(db, custom({ review: { enabled: 'yes', vendor: 'other', role: 'reviewer' } })))).toContain('review.enabled');
  expect(msg(() => saveRole(db, custom({ review: { enabled: true, vendor: 'gpt', role: 'reviewer' } })))).toContain('review.vendor');
  expect(msg(() => saveRole(db, custom({ review: { enabled: true, vendor: 'other', role: 'nobody' } })))).toContain('review.role');
  expect(msg(() => saveRole(db, 'nope'))).toContain('object');
  expect(listRoles(db)).toHaveLength(3);
});

test('editing a built-in keeps it and deleting it resets it', () => {
  const edited = saveRole(db, { ...BUILTIN_ROLES[0]!, title: '工程师' });
  expect(edited).toMatchObject({ title: '工程师', builtin: true, customized: true });
  expect(listRoles(db)[1]!.title).toBe('工程师');
  expect(deleteRole(db, DEFAULT_ROLE)).toBe('reset');
  expect(listRoles(db)[1]).toMatchObject({ title: '通用工程师', customized: false });
  expect(deleteRole(db, 'nobody')).toBe('none');
  saveRole(db, custom());
  setRoute(db, { role: 'web-dev', vendor: 'codex', model: null }, FALLBACK);
  expect(deleteRole(db, 'web-dev')).toBe('deleted');
  expect(db.prepare('SELECT COUNT(*) AS n FROM routes').get()).toEqual({ n: 0 });
});

test('a role text that looks like a secret is refused', () => {
  expect(msg(() => saveRole(db, custom({ description: 'use sk-abcdefghijklmnopqrstuvwxyz123456 here' })))).toContain('secret');
  expect(msg(() => saveRole(db, custom({ doneCommands: ['API_KEY=abc npm test'] })))).toContain('secret');
});

test('roleOrDefault falls back to general-engineer and says it is missing', () => {
  expect(roleOrDefault(db, 'reviewer')).toMatchObject({ role: { name: 'reviewer' }, missing: false });
  const r = roleOrDefault(db, 'gone');
  expect(r.missing).toBe(true);
  expect(r.role.name).toBe('general-engineer');
});

const ctx = { vendors: ['claude', 'codex'] as const, masterVendor: 'claude' as const, models: { claude: 'sonnet', codex: 'gpt-x' }, efforts: {} };
const route = { role: 'r', vendor: 'codex' as const, model: 'gpt-r', effort: null };

test('resolveNodeSettings: plan vendor beats route beats master', () => {
  expect(resolveNodeSettings({ vendor: 'claude', model: 'opus', role: 'r' }, [route], ctx)).toEqual({ vendor: 'claude', model: 'opus', effort: null });
  expect(resolveNodeSettings({ vendor: 'claude', role: 'r' }, [route], ctx)).toEqual({ vendor: 'claude', model: 'sonnet', effort: null });
  expect(resolveNodeSettings({ role: 'r' }, [route], ctx)).toEqual({ vendor: 'codex', model: 'gpt-r', effort: null });
  expect(resolveNodeSettings({ role: 'other' }, [route], ctx)).toEqual({ vendor: 'claude', model: 'sonnet', effort: null });
  expect(resolveNodeSettings({ role: 'r' }, [{ ...route, model: null }], ctx)).toEqual({ vendor: 'codex', model: 'gpt-x', effort: null });
});

test("the route's model applies only with the route's vendor", () => {
  expect(resolveNodeSettings({ vendor: 'claude', role: 'r' }, [route], ctx).model).toBe('sonnet');
  expect(resolveNodeSettings({ role: 'r' }, [], { ...ctx, models: {} })).toEqual({ vendor: 'claude', model: null, effort: null });
});

test('a route to an unavailable vendor is ignored and reported', () => {
  const out = resolveNodeSettings({ role: 'r' }, [route], { ...ctx, vendors: ['claude'] });
  expect(out).toEqual({ vendor: 'claude', model: 'sonnet', effort: null, ignoredRoute: route });
});

test('resolveNodeSettings: plan, then route (same vendor), then the task default, else null — for model and effort', () => {
  const r = { role: 'r', vendor: 'codex' as const, model: 'gpt-r', effort: 'high' };
  const full = { ...ctx, efforts: { claude: 'max', codex: 'low' } };
  // the plan's values first
  expect(resolveNodeSettings({ role: 'r', model: 'gpt-p', effort: 'medium' }, [r], full)).toEqual({ vendor: 'codex', model: 'gpt-p', effort: 'medium' });
  // then the route's, when the node runs on the route's vendor
  expect(resolveNodeSettings({ role: 'r' }, [r], full)).toEqual({ vendor: 'codex', model: 'gpt-r', effort: 'high' });
  expect(resolveNodeSettings({ role: 'r', vendor: 'codex' }, [r], full)).toEqual({ vendor: 'codex', model: 'gpt-r', effort: 'high' });
  // a route value left unset falls through to the task's default for that vendor
  expect(resolveNodeSettings({ role: 'r' }, [{ ...r, model: null, effort: null }], full)).toEqual({ vendor: 'codex', model: 'gpt-x', effort: 'low' });
  // another vendor than the route's: the route gives nothing, the task's defaults for the node's vendor apply
  expect(resolveNodeSettings({ role: 'r', vendor: 'claude' }, [r], full)).toEqual({ vendor: 'claude', model: 'sonnet', effort: 'max' });
  // nothing set anywhere: null
  expect(resolveNodeSettings({ role: 'r', vendor: 'claude' }, [], { ...ctx, models: {}, efforts: {} })).toEqual({ vendor: 'claude', model: null, effort: null });
  // a route to a vendor the task does not use is ignored for the effort too
  expect(resolveNodeSettings({ role: 'r' }, [r], { ...full, vendors: ['claude'] })).toEqual({ vendor: 'claude', model: 'sonnet', effort: 'max', ignoredRoute: r });
});

test('resolveNodeSettings drops an inherited effort the resolved model does not support, never the node\'s own (Ruling 6)', () => {
  const catalog = catalogWith([codexModel('gpt-a', ['low', 'high']), codexModel('gpt-c', ['medium'])]);
  const r = { role: 'r', vendor: 'codex' as const, model: null, effort: 'high' };
  const c = { ...ctx, models: { codex: 'gpt-c' }, efforts: { codex: 'low' }, catalog };
  // The route's effort with the task's codex model, gpt-c: not supported, dropped to null.
  expect(resolveNodeSettings({ role: 'r' }, [r], c)).toEqual({ vendor: 'codex', model: 'gpt-c', effort: null, droppedEffort: { effort: 'high', from: 'route' } });
  // The task's default effort with the plan's model: not supported either.
  expect(resolveNodeSettings({ role: 'x', vendor: 'codex' }, [], c))
    .toEqual({ vendor: 'codex', model: 'gpt-c', effort: null, droppedEffort: { effort: 'low', from: 'task' } });
  // Supported inherited efforts stay.
  expect(resolveNodeSettings({ role: 'r', model: 'gpt-a' }, [r], c)).toEqual({ vendor: 'codex', model: 'gpt-a', effort: 'high' });
  // The node's own effort is never dropped here: the plan check refuses it instead.
  expect(resolveNodeSettings({ role: 'r', effort: 'xhigh' }, [r], c)).toEqual({ vendor: 'codex', model: 'gpt-c', effort: 'xhigh' });
  // Without a catalog nothing is judged.
  const { catalog: _judge, ...unjudged } = c;
  expect(resolveNodeSettings({ role: 'r' }, [r], unjudged)).toEqual({ vendor: 'codex', model: 'gpt-c', effort: 'high' });
});

test('a stored hand-typed route model can be sent back unchanged with a new effort; any other model is still checked (D7)', () => {
  // A route written before the catalog existed, with a model no list offers.
  db.prepare('INSERT INTO routes (role, vendor, model, updated_at) VALUES (?, ?, ?, ?)').run('reviewer', 'codex', 'gpt-legacy', new Date().toISOString());
  expect(setRoute(db, { role: 'reviewer', vendor: 'codex', model: 'gpt-legacy', effort: 'high' }, FALLBACK))
    .toEqual({ role: 'reviewer', vendor: 'codex', model: 'gpt-legacy', effort: 'high' });
  expect(listRoutes(db)).toEqual([{ role: 'reviewer', vendor: 'codex', model: 'gpt-legacy', effort: 'high' }]);
  // The effort is still checked (against the vendor's efforts, as for any model the list does not know).
  expect(msg(() => setRoute(db, { role: 'reviewer', vendor: 'codex', model: 'gpt-legacy', effort: 'xhigh' }, FALLBACK)))
    .toBe('effort "xhigh" is not supported by codex model "gpt-legacy"; use one of: low, medium, high, or leave it out.');
  // Another model, or the same text on another vendor, is new: checked strictly.
  expect(msg(() => setRoute(db, { role: 'reviewer', vendor: 'codex', model: 'gpt-legacy-2' }, FALLBACK)))
    .toBe('model "gpt-legacy-2" is not available on codex; use one of: none (only the default), or leave it out.');
  expect(msg(() => setRoute(db, { role: 'reviewer', vendor: 'claude', model: 'gpt-legacy' }, FALLBACK)))
    .toBe('model "gpt-legacy" is not available on claude; use one of: fable, opus, sonnet, haiku, or leave it out.');
  // Nothing refused was stored; once the route moves away from the legacy model, it cannot come back.
  expect(listRoutes(db)).toEqual([{ role: 'reviewer', vendor: 'codex', model: 'gpt-legacy', effort: 'high' }]);
  setRoute(db, { role: 'reviewer', vendor: 'codex', model: null, effort: 'low' }, FALLBACK);
  expect(msg(() => setRoute(db, { role: 'reviewer', vendor: 'codex', model: 'gpt-legacy' }, FALLBACK))).toContain('model "gpt-legacy" is not available on codex');
  // Another role's legacy model is not this role's.
  db.prepare('INSERT INTO routes (role, vendor, model, updated_at) VALUES (?, ?, ?, ?)').run('general-engineer', 'codex', 'gpt-old', new Date().toISOString());
  expect(msg(() => setRoute(db, { role: 'reviewer', vendor: 'codex', model: 'gpt-old' }, FALLBACK))).toContain('model "gpt-old" is not available on codex');
});

test('setRoute stores the effort and refuses one the catalog does not allow', () => {
  const cat = catalogWith([codexModel('gpt-a', ['low', 'high']), 'gpt-b']);
  expect(setRoute(db, { role: 'reviewer', vendor: 'claude', model: 'opus', effort: 'xhigh' }, cat))
    .toEqual({ role: 'reviewer', vendor: 'claude', model: 'opus', effort: 'xhigh' });
  expect(setRoute(db, { role: 'general-engineer', vendor: 'codex', model: 'gpt-a', effort: 'high' }, cat))
    .toEqual({ role: 'general-engineer', vendor: 'codex', model: 'gpt-a', effort: 'high' });
  expect(listRoutes(db)).toEqual([
    { role: 'general-engineer', vendor: 'codex', model: 'gpt-a', effort: 'high' },
    { role: 'reviewer', vendor: 'claude', model: 'opus', effort: 'xhigh' },
  ]);
  // left out, the effort is null
  expect(setRoute(db, { role: 'reviewer', vendor: 'claude' }, cat)).toEqual({ role: 'reviewer', vendor: 'claude', model: null, effort: null });
  expect(msg(() => setRoute(db, { role: 'reviewer', vendor: 'claude', effort: 'turbo' }, cat)))
    .toBe('effort "turbo" is not supported by claude; use one of: low, medium, high, xhigh, max, or leave it out.');
  expect(msg(() => setRoute(db, { role: 'reviewer', vendor: 'codex', model: 'gpt-a', effort: 'medium' }, cat)))
    .toBe('effort "medium" is not supported by codex model "gpt-a"; use one of: low, high, or leave it out.');
  expect(msg(() => setRoute(db, { role: 'reviewer', vendor: 'codex', model: 'gpt-z' }, cat)))
    .toBe('model "gpt-z" is not available on codex; use one of: gpt-a, gpt-b, or leave it out.');
  expect(msg(() => setRoute(db, { role: 'reviewer', vendor: 'claude', effort: 3 }, cat))).toContain('effort');
  // nothing refused was stored
  expect(listRoutes(db).find((r) => r.role === 'reviewer')).toEqual({ role: 'reviewer', vendor: 'claude', model: null, effort: null });
});

test("capAutonomy never raises the task's autonomy", () => {
  const full = BUILTIN_ROLES[0]!;
  const edits = BUILTIN_ROLES[1]!;
  expect(capAutonomy('edits', full)).toBe('edits');
  expect(capAutonomy('full', edits)).toBe('edits');
  expect(capAutonomy('full', full)).toBe('full');
});

test('normalizeGlob turns .\\src\\*.ts into src/*.ts and rejects /abs, C:\\x and a/../b', () => {
  expect(normalizeGlob('.\\src\\*.ts')).toBe('src/*.ts');
  expect(normalizeGlob('./a/**')).toBe('a/**');
  expect(normalizeGlob('/abs')).toBeNull();
  expect(normalizeGlob('C:\\x')).toBeNull();
  expect(normalizeGlob('a/../b')).toBeNull();
  expect(normalizeGlob('')).toBeNull();
});

test('the master role is a built-in listed first and left out of workerRoles', () => {
  expect(listRoles(db).map((r) => r.name)).toEqual(['orchestrator', 'general-engineer', 'reviewer']);
  expect(listRoles(db)[0]).toMatchObject({ title: '主控', builtin: true, customized: false, master: true });
  expect(listRoles(db).filter((r) => r.master).map((r) => r.name)).toEqual(['orchestrator']);
  expect(workerRoles(db).map((r) => r.name)).toEqual(['general-engineer', 'reviewer']);
});

test('saving the master role keeps only its title and description', () => {
  const v = saveRole(db, { name: 'orchestrator', title: '总控', description: 'Plan in two levels.',
    writablePaths: ['src/**'], maxAutonomy: 'edits', doneCommands: ['npm test'], review: { enabled: true, vendor: 'claude', role: 'reviewer' } });
  expect(v).toMatchObject({ title: '总控', description: 'Plan in two levels.', writablePaths: [], maxAutonomy: 'full', doneCommands: [],
    review: { enabled: false, vendor: 'other', role: 'reviewer' }, customized: true, master: true });
  expect(saveRole(db, { name: 'orchestrator', title: '主控', description: 'x' }).doneCommands).toEqual([]);
});

test('no role may name the master role as its reviewer', () => {
  expect(() => saveRole(db, { ...BUILTIN_ROLES[0]!, name: 'dev', title: 'Dev', review: { enabled: true, vendor: 'other', role: 'orchestrator' } }))
    .toThrow(/master/);
});

test('a custom role saved as "orchestrator" before this change loads as the edited master card', () => {
  db.prepare('INSERT INTO roles (name, json, updated_at) VALUES (?, ?, ?)').run('orchestrator',
    JSON.stringify({ ...BUILTIN_ROLES[0]!, name: 'orchestrator', title: 'Mine', description: 'My way.', doneCommands: ['make'] }), 'now');
  expect(listRoles(db)[0]).toMatchObject({ name: 'orchestrator', title: 'Mine', description: 'My way.', customized: true, master: true });
  expect(getRole(db, 'orchestrator')).toMatchObject({ doneCommands: [], writablePaths: [], maxAutonomy: 'full', review: { enabled: false } });
  expect(roleOrDefault(db, 'orchestrator').role).toMatchObject({ title: 'Mine', doneCommands: [] });
});

test('resetting the master card removes its edits and its route', () => {
  saveRole(db, { name: 'orchestrator', title: 'X', description: 'Y' });
  setRoute(db, { role: 'orchestrator', vendor: 'claude', model: null, effort: null }, FALLBACK);
  expect(deleteRole(db, 'orchestrator')).toBe('reset');
  expect(getRole(db, 'orchestrator')).toMatchObject({ title: '主控' });
  expect(listRoutes(db).find((r) => r.role === 'orchestrator')).toBeUndefined();
});

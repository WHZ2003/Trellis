import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { normalizeGlob } from '../../src/memory/match.js';
import { BUILTIN_ROLES, DEFAULT_ROLE } from '../../src/roles/types.js';
import {
  RoleValidationError, capAutonomy, deleteRole, getRole, listRoles, resolveVendorModel, roleOrDefault, saveRole, setRoute,
} from '../../src/roles/store.js';
import { openDb, type Db } from '../../src/store/db.js';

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
  expect(roles.map((r) => r.name)).toEqual(['general-engineer', 'reviewer', 'aaa']);
  expect(roles[0]).toMatchObject({ builtin: true, customized: false });
  expect(roles[2]).toMatchObject({ builtin: false });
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
  expect(listRoles(db)).toHaveLength(2);
});

test('editing a built-in keeps it and deleting it resets it', () => {
  const edited = saveRole(db, { ...BUILTIN_ROLES[0]!, title: '工程师' });
  expect(edited).toMatchObject({ title: '工程师', builtin: true, customized: true });
  expect(listRoles(db)[0]!.title).toBe('工程师');
  expect(deleteRole(db, DEFAULT_ROLE)).toBe('reset');
  expect(listRoles(db)[0]).toMatchObject({ title: '通用工程师', customized: false });
  expect(deleteRole(db, 'nobody')).toBe('none');
  saveRole(db, custom());
  setRoute(db, { role: 'web-dev', vendor: 'codex', model: null });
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

const ctx = { vendors: ['claude', 'codex'] as const, masterVendor: 'claude' as const, models: { claude: 'sonnet', codex: 'gpt-x' } };
const route = { role: 'r', vendor: 'codex' as const, model: 'gpt-r' };

test('resolveVendorModel: plan vendor beats route beats master', () => {
  expect(resolveVendorModel({ vendor: 'claude', model: 'opus', role: 'r' }, [route], ctx)).toEqual({ vendor: 'claude', model: 'opus' });
  expect(resolveVendorModel({ vendor: 'claude', role: 'r' }, [route], ctx)).toEqual({ vendor: 'claude', model: 'sonnet' });
  expect(resolveVendorModel({ role: 'r' }, [route], ctx)).toEqual({ vendor: 'codex', model: 'gpt-r' });
  expect(resolveVendorModel({ role: 'other' }, [route], ctx)).toEqual({ vendor: 'claude', model: 'sonnet' });
  expect(resolveVendorModel({ role: 'r' }, [{ ...route, model: null }], ctx)).toEqual({ vendor: 'codex', model: 'gpt-x' });
});

test("the route's model applies only with the route's vendor", () => {
  expect(resolveVendorModel({ vendor: 'claude', role: 'r' }, [route], ctx).model).toBe('sonnet');
  expect(resolveVendorModel({ role: 'r' }, [], { ...ctx, models: {} })).toEqual({ vendor: 'claude', model: null });
});

test('a route to an unavailable vendor is ignored and reported', () => {
  const out = resolveVendorModel({ role: 'r' }, [route], { ...ctx, vendors: ['claude'] });
  expect(out).toEqual({ vendor: 'claude', model: 'sonnet', ignoredRoute: route });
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

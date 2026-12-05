import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { handleRolesRoute } from '../../src/server/rolesRoutes.js';
import { openDb, type Db } from '../../src/store/db.js';
import { onStoreChange, type StoreChange } from '../../src/store/changes.js';
import { catalogWith, codexModel, sourceOf } from '../helpers/catalog.js';

let db: Db;
let dir: string;
let source: ReturnType<typeof sourceOf>;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis-rr-'));
  db = openDb(path.join(dir, 'x.db'));
  source = sourceOf(catalogWith(['m1', codexModel('gpt-a', ['low', 'high'])]));
});
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const call = async (method: string, url: string, body?: unknown) => {
  const u = new URL(url, 'http://x');
  return handleRolesRoute(db, { method, pathname: u.pathname, query: u.searchParams, body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)) }, source);
};
const role = { title: '网页', description: 'Web work.', writablePaths: [], maxAutonomy: 'full', doneCommands: [], review: { enabled: false, vendor: 'other', role: 'reviewer' } };

test('GET /api/roles lists roles and routes', async () => {
  const r = (await call('GET', '/api/roles'))!;
  expect(r.status).toBe(200);
  const b = r.body as { roles: { name: string; master: boolean }[]; routes: unknown[] };
  expect(b.roles.map((x) => x.name)).toEqual(['orchestrator', 'general-engineer', 'reviewer']);
  expect(b.roles.map((x) => x.master)).toEqual([true, false, false]);
  expect(b.routes).toEqual([]);
  expect(await call('GET', '/api/tasks')).toBeNull();
});

test('PUT then DELETE a custom role', async () => {
  const put = (await call('PUT', '/api/roles/web-dev', role))!;
  expect(put.status).toBe(200);
  expect(put.body).toMatchObject({ name: 'web-dev', builtin: false });
  expect((await call('PUT', '/api/routes/web-dev', { vendor: 'codex', model: 'm1' }))!.body).toEqual({ role: 'web-dev', vendor: 'codex', model: 'm1', effort: null });
  expect((await call('DELETE', '/api/roles/web-dev'))!.body).toEqual({ result: 'deleted' });
  expect((await call('DELETE', '/api/roles/web-dev'))!.status).toBe(404);
  expect((await call('DELETE', '/api/routes/web-dev'))!.status).toBe(404);
  expect((await call('DELETE', '/api/roles/reviewer'))!.body).toEqual({ result: 'reset' });
});

test('a bad role body is 400 with the field in the error', async () => {
  const r = (await call('PUT', '/api/roles/web-dev', { ...role, maxAutonomy: 'all' }))!;
  expect(r.status).toBe(400);
  expect((r.body as { error: string }).error).toContain('maxAutonomy');
  expect((await call('PUT', '/api/roles/Web%20Dev', role))!.status).toBe(400);
  expect((await call('PUT', '/api/roles/web-dev'))!.status).toBe(400);
});

test('PUT /api/routes for an unknown role is 400', async () => {
  const r = (await call('PUT', '/api/routes/nobody', { vendor: 'claude' }))!;
  expect(r.status).toBe(400);
  expect((r.body as { error: string }).error).toContain('role');
  expect((await call('PUT', '/api/routes/reviewer', { vendor: 'gpt' }))!.status).toBe(400);
  expect((await call('PUT', '/api/routes/reviewer', { vendor: 'claude', model: 'a b' }))!.status).toBe(400);
  expect((await call('PUT', '/api/routes/reviewer', { vendor: 'claude' }))!.status).toBe(200);
});

test('setRoute stores the effort and refuses one the catalog does not allow (400)', async () => {
  const ok = (await call('PUT', '/api/routes/reviewer', { vendor: 'codex', model: 'gpt-a', effort: 'high' }))!;
  expect(ok).toEqual({ status: 200, body: { role: 'reviewer', vendor: 'codex', model: 'gpt-a', effort: 'high' } });
  expect(((await call('GET', '/api/roles'))!.body as { routes: unknown[] }).routes)
    .toEqual([{ role: 'reviewer', vendor: 'codex', model: 'gpt-a', effort: 'high' }]);
  const bad = (await call('PUT', '/api/routes/reviewer', { vendor: 'codex', model: 'gpt-a', effort: 'medium' }))!;
  expect(bad).toEqual({ status: 400, body: { error: 'effort "medium" is not supported by codex model "gpt-a"; use one of: low, high, or leave it out.' } });
  const unknownModel = (await call('PUT', '/api/routes/reviewer', { vendor: 'claude', model: 'gpt-a' }))!;
  expect(unknownModel.status).toBe(400);
  expect((unknownModel.body as { error: string }).error).toBe('model "gpt-a" is not available on claude; use one of: fable, opus, sonnet, haiku, or leave it out.');
  // A Codex route is checked against Codex's fetched list; a Claude route needs no fetch (D3).
  const gets = source.gets;
  expect((await call('PUT', '/api/routes/reviewer', { vendor: 'claude', effort: 'max' }))!.status).toBe(200);
  expect(source.gets).toBe(gets);
});

test('PUT /api/routes keeps a stored hand-typed model sent back with a new effort (200) and refuses a new unknown model (400)', async () => {
  db.prepare('INSERT INTO routes (role, vendor, model, updated_at) VALUES (?, ?, ?, ?)').run('reviewer', 'codex', 'gpt-legacy', new Date().toISOString());
  expect(await call('PUT', '/api/routes/reviewer', { vendor: 'codex', model: 'gpt-legacy', effort: 'low' }))
    .toEqual({ status: 200, body: { role: 'reviewer', vendor: 'codex', model: 'gpt-legacy', effort: 'low' } });
  const other = (await call('PUT', '/api/routes/reviewer', { vendor: 'codex', model: 'gpt-legacy-2', effort: 'low' }))!;
  expect(other).toEqual({ status: 400, body: { error: 'model "gpt-legacy-2" is not available on codex; use one of: m1, gpt-a, or leave it out.' } });
  expect(((await call('GET', '/api/roles'))!.body as { routes: unknown[] }).routes)
    .toEqual([{ role: 'reviewer', vendor: 'codex', model: 'gpt-legacy', effort: 'low' }]);
});

test('changes are announced as kind roles', async () => {
  const seen: StoreChange[] = [];
  const off = onStoreChange((c) => seen.push(c));
  await call('PUT', '/api/roles/web-dev', role);
  await call('PUT', '/api/routes/web-dev', { vendor: 'claude' });
  await call('DELETE', '/api/routes/web-dev');
  await call('DELETE', '/api/roles/web-dev');
  off();
  expect(seen.length).toBeGreaterThanOrEqual(4);
  expect(seen.every((c) => c.taskId === '' && c.kind === 'roles')).toBe(true);
});

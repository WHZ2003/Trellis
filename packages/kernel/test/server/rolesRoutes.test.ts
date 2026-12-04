import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { handleRolesRoute } from '../../src/server/rolesRoutes.js';
import { openDb, type Db } from '../../src/store/db.js';
import { onStoreChange, type StoreChange } from '../../src/store/changes.js';

let db: Db;
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis-rr-')); db = openDb(path.join(dir, 'x.db')); });
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const call = (method: string, url: string, body?: unknown) => {
  const u = new URL(url, 'http://x');
  return handleRolesRoute(db, { method, pathname: u.pathname, query: u.searchParams, body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)) });
};
const role = { title: '网页', description: 'Web work.', writablePaths: [], maxAutonomy: 'full', doneCommands: [], review: { enabled: false, vendor: 'other', role: 'reviewer' } };

test('GET /api/roles lists roles and routes', () => {
  const r = call('GET', '/api/roles')!;
  expect(r.status).toBe(200);
  const b = r.body as { roles: { name: string }[]; routes: unknown[] };
  expect(b.roles.map((x) => x.name)).toEqual(['general-engineer', 'reviewer']);
  expect(b.routes).toEqual([]);
  expect(call('GET', '/api/tasks')).toBeNull();
});

test('PUT then DELETE a custom role', () => {
  const put = call('PUT', '/api/roles/web-dev', role)!;
  expect(put.status).toBe(200);
  expect(put.body).toMatchObject({ name: 'web-dev', builtin: false });
  expect(call('PUT', '/api/routes/web-dev', { vendor: 'codex', model: 'm1' })!.body).toEqual({ role: 'web-dev', vendor: 'codex', model: 'm1' });
  expect(call('DELETE', '/api/roles/web-dev')!.body).toEqual({ result: 'deleted' });
  expect(call('DELETE', '/api/roles/web-dev')!.status).toBe(404);
  expect(call('DELETE', '/api/routes/web-dev')!.status).toBe(404);
  expect(call('DELETE', '/api/roles/reviewer')!.body).toEqual({ result: 'reset' });
});

test('a bad role body is 400 with the field in the error', () => {
  const r = call('PUT', '/api/roles/web-dev', { ...role, maxAutonomy: 'all' })!;
  expect(r.status).toBe(400);
  expect((r.body as { error: string }).error).toContain('maxAutonomy');
  expect(call('PUT', '/api/roles/Web%20Dev', role)!.status).toBe(400);
  expect(call('PUT', '/api/roles/web-dev')!.status).toBe(400);
});

test('PUT /api/routes for an unknown role is 400', () => {
  const r = call('PUT', '/api/routes/nobody', { vendor: 'claude' })!;
  expect(r.status).toBe(400);
  expect((r.body as { error: string }).error).toContain('role');
  expect(call('PUT', '/api/routes/reviewer', { vendor: 'gpt' })!.status).toBe(400);
  expect(call('PUT', '/api/routes/reviewer', { vendor: 'claude', model: 'a b' })!.status).toBe(400);
  expect(call('PUT', '/api/routes/reviewer', { vendor: 'claude' })!.status).toBe(200);
});

test('changes are announced as kind roles', () => {
  const seen: StoreChange[] = [];
  const off = onStoreChange((c) => seen.push(c));
  call('PUT', '/api/roles/web-dev', role);
  call('PUT', '/api/routes/web-dev', { vendor: 'claude' });
  call('DELETE', '/api/routes/web-dev');
  call('DELETE', '/api/roles/web-dev');
  off();
  expect(seen.length).toBeGreaterThanOrEqual(4);
  expect(seen.every((c) => c.taskId === '' && c.kind === 'roles')).toBe(true);
});

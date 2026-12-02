import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { api, raw, startHarness, type Harness } from './harness.js';

let h: Harness;
beforeEach(async () => { h = await startHarness({ webRoot: true }); });
afterEach(async () => { await h.close(); });

test('token flow: ?t= sets the cookie; API without token is 401', async () => {
  expect((await raw(h, 'GET', '/api/session')).status).toBe(401);
  expect((await raw(h, 'GET', '/api/session', { 'X-Trellis-Token': 'wrong' })).status).toBe(401);
  expect((await raw(h, 'GET', '/api/session', { 'X-Trellis-Token': h.token.slice(0, 5) })).status).toBe(401);
  const bad = await raw(h, 'GET', '/?t=nope');
  expect(bad.status).toBe(401);
  expect(bad.headers['set-cookie']).toBeUndefined();

  const r = await raw(h, 'GET', `/?t=${h.token}`);
  expect(r.status).toBe(302);
  expect(r.headers.location).toBe('/');
  const cookie = String(r.headers['set-cookie']);
  // F4c: the cookie name carries the port, so two services on 127.0.0.1 in one browser keep their own sessions.
  expect(cookie).toMatch(new RegExp(`^trellis_token_${h.port}=${h.token};`));
  expect(cookie).toContain('HttpOnly');
  expect(cookie).toContain('SameSite=Strict');
  expect(cookie).toContain('Path=/');

  const viaCookie = await raw(h, 'GET', '/api/session', { Cookie: `a=b; trellis_token_${h.port}=${h.token}` });
  expect(viaCookie.status).toBe(200);
  // Another service's cookie (another port), or the old fixed name, is not this service's session.
  expect((await raw(h, 'GET', '/api/session', { Cookie: `trellis_token=${h.token}` })).status).toBe(401);
  expect((await raw(h, 'GET', '/api/session', { Cookie: `trellis_token_${h.port + 1}=${h.token}` })).status).toBe(401);
  expect((await api(h, '/api/session')).status).toBe(200);
});

test.each([['Host: evil.example:PORT'], ['Origin: http://evil.example']])('rejects %s with 403', async (line) => {
  const [name, value] = line.split(': ') as [string, string];
  const r = await raw(h, 'GET', '/api/session', { 'X-Trellis-Token': h.token, [name]: value.replace('PORT', String(h.port)) });
  expect(r.status).toBe(403);
  expect(JSON.parse(r.body)).toEqual({ error: expect.any(String) });
  expect(r.body).not.toContain(h.token);
});

test('Host must carry the right port; localhost and 127.0.0.1 are both accepted', async () => {
  const t = { 'X-Trellis-Token': h.token };
  expect((await raw(h, 'GET', '/api/session', { ...t, Host: `localhost:${h.port}` })).status).toBe(200);
  expect((await raw(h, 'GET', '/api/session', { ...t, Host: `127.0.0.1:${h.port}` })).status).toBe(200);
  expect((await raw(h, 'GET', '/api/session', { ...t, Host: 'localhost:1' })).status).toBe(403);
  expect((await raw(h, 'GET', '/api/session', { ...t, Host: '127.0.0.1' })).status).toBe(403);
  expect((await raw(h, 'GET', '/api/session', { ...t, Origin: `http://localhost:${h.port}` })).status).toBe(200);
  expect((await raw(h, 'GET', '/api/session', { ...t, Origin: `http://127.0.0.1:${h.port}` })).status).toBe(200);
  expect((await raw(h, 'GET', '/api/session', { ...t, Origin: `https://127.0.0.1:${h.port}` })).status).toBe(403);
  expect((await raw(h, 'GET', '/api/session', { ...t, Origin: 'null' })).status).toBe(403);
});

test('a request without a Host header is refused with 403', async () => {
  // HTTP/1.0 has no Host header.
  const net = await import('node:net');
  const text = await new Promise<string>((resolve, reject) => {
    const s = net.connect(h.port, '127.0.0.1', () => s.write(`GET /api/session HTTP/1.0\r\nX-Trellis-Token: ${h.token}\r\n\r\n`));
    let buf = '';
    s.on('data', (d) => { buf += d.toString(); });
    s.on('close', () => resolve(buf));
    s.on('error', reject);
  });
  expect(text.startsWith('HTTP/1.1 403')).toBe(true);
});

test('errors are { error } without the token or a stack; a body over 1 MiB is refused', async () => {
  const r = await raw(h, 'GET', '/api/nodes/missing/events', { 'X-Trellis-Token': h.token });
  expect(r.status).toBe(404);
  expect(Object.keys(JSON.parse(r.body) as object)).toEqual(['error']);
  expect(r.body).not.toContain(h.token);
  expect(r.body).not.toMatch(/\bat .*\(/);

  const big = Buffer.alloc(1024 * 1024 + 1, 97);
  const post = await raw(h, 'POST', '/api/tasks', { 'X-Trellis-Token': h.token, 'Content-Length': String(big.length) }, big);
  expect(post.status).toBe(413);
});

test('static files: served with type and nosniff, index.html fallback, traversal blocked, unknown /api is 404 json', async () => {
  const js = await raw(h, 'GET', '/assets/app.js');
  expect(js.status).toBe(200);
  expect(js.headers['content-type']).toContain('javascript');
  expect(js.headers['x-content-type-options']).toBe('nosniff');
  expect(js.body).toBe('console.log(1)');

  const idx = await raw(h, 'GET', '/some/client/route');
  expect(idx.status).toBe(200);
  expect(idx.headers['content-type']).toContain('text/html');
  expect(idx.body).toContain('INDEX');

  for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%5csecret.txt', '/assets/..%2f..%2fsecret.txt']) {
    const r = await raw(h, 'GET', p);
    expect(r.body).not.toContain('SECRET');
  }

  const unknown = await raw(h, 'GET', '/api/nope', { 'X-Trellis-Token': h.token });
  expect(unknown.status).toBe(404);
  expect(unknown.headers['content-type']).toContain('application/json');
  expect(JSON.parse(unknown.body)).toEqual({ error: expect.any(String) });
});

test('without a webRoot, non-API paths are 404', async () => {
  const h2 = await startHarness();
  try {
    expect((await raw(h2, 'GET', '/')).status).toBe(404);
  } finally { await h2.close(); }
});

test('the service uses the Db it is given and binds 127.0.0.1 only', async () => {
  expect(new URL(h.url).hostname).toBe('127.0.0.1');
  // The same Db object backs reads: a row written through it is visible at once.
  const { createTask } = await import('../../src/store/repo.js');
  const t = createTask(h.db, { title: 'same db', description: 'd', repoPath: h.tmp, mode: 'graph' });
  const list = (await api(h, '/api/tasks')).json as { id: string }[];
  expect(list.map((x) => x.id)).toContain(t.id);
  // The source never opens its own connection.
  const src = fs.readFileSync(path.join(import.meta.dirname, '../../src/server/http.ts'), 'utf8');
  expect(src).not.toMatch(/openDb|new Database/);
});

import { expect, test, vi } from 'vitest';
import { ApiError, createApi } from '../src/api/client';

const reply = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

test('client calls each route with the cookie only (no token header) and throws ApiError on 409', async () => {
  const f = vi.fn<typeof fetch>(async () => reply(200, []));
  const api = createApi(f);
  await api.listTasks();
  await api.getEvents('n 1', 5, 50);
  await api.getEvents('n1', undefined, 500, 2001);
  await api.getEvents('n1');
  await api.getDiff('n1');
  await api.getMetrics('t1');
  await api.cancelTask('t1');
  const urls = f.mock.calls.map((c) => String(c[0]));
  expect(urls).toEqual([
    '/api/tasks', '/api/nodes/n%201/events?after=5&limit=50', '/api/nodes/n1/events?before=2001&limit=500', '/api/nodes/n1/events', '/api/nodes/n1/diff', '/api/tasks/t1/metrics', '/api/tasks/t1/cancel',
  ]);
  for (const c of f.mock.calls) {
    const headers = new Headers(c[1]?.headers);
    expect(headers.has('x-trellis-token')).toBe(false);
    expect(c[1]?.credentials ?? 'same-origin').toBe('same-origin');
  }
  expect(f.mock.calls[6]?.[1]?.method).toBe('POST');

  f.mockResolvedValueOnce(reply(409, { error: 'a task is already running' }));
  const err = await api.createTask({ text: 'x', masterVendor: 'claude', vendors: ['claude'] }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect(err).toMatchObject({ status: 409, message: 'a task is already running' });
  const post = f.mock.calls.at(-1)?.[1];
  expect(post?.method).toBe('POST');
  expect(new Headers(post?.headers).get('content-type')).toBe('application/json');
  expect(JSON.parse(String(post?.body))).toEqual({ text: 'x', masterVendor: 'claude', vendors: ['claude'] });
});

test('archiveTask posts the archived flag to the task', async () => {
  const f = vi.fn<typeof fetch>(async () => reply(200, { ok: true }));
  await createApi(f).archiveTask('t 1', true);
  await createApi(f).archiveTask('t1', false);
  expect(f.mock.calls.map((c) => [String(c[0]), c[1]?.method, c[1]?.body])).toEqual([
    ['/api/tasks/t%201/archive', 'POST', JSON.stringify({ archived: true })],
    ['/api/tasks/t1/archive', 'POST', JSON.stringify({ archived: false })],
  ]);
});

test('client keeps a queued 202 reply and falls back to the status text for a non-JSON error', async () => {
  const f = vi.fn<typeof fetch>();
  const api = createApi(f);
  f.mockResolvedValueOnce(reply(202, { ok: true, queued: true, text: 'queued' }));
  expect(await api.nodeAction('n1', { action: 'pause' })).toEqual({ ok: true, queued: true, text: 'queued' });
  f.mockResolvedValueOnce(new Response('<html>', { status: 502, statusText: 'Bad Gateway' }));
  await expect(api.respond('r1', { approved: true })).rejects.toMatchObject({ status: 502, message: 'Bad Gateway' });
});

test('client.getModels calls /api/models; nodeAction can send retune', async () => {
  const f = vi.fn<typeof fetch>();
  const api = createApi(f);
  const catalog = { claude: { models: [], efforts: [], source: 'builtin' }, codex: { models: [], efforts: [], source: 'fallback' } };
  f.mockResolvedValueOnce(reply(200, catalog));
  expect(await api.getModels()).toEqual(catalog);
  f.mockResolvedValueOnce(reply(200, { ok: true, text: 'ok' }));
  await api.nodeAction('n1', { action: 'retune', model: null, effort: 'high' });
  expect(f.mock.calls.map((c) => [String(c[0]), c[1]?.method, c[1]?.body])).toEqual([
    ['/api/models', 'GET', undefined],
    ['/api/nodes/n1/actions', 'POST', JSON.stringify({ action: 'retune', model: null, effort: 'high' })],
  ]);
});

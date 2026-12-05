import { afterEach, beforeEach, expect, test } from 'vitest';
import type { TaskListEntry, TaskSnapshot } from '../../src/server/apiTypes.js';
import { onStoreChange, type StoreChange } from '../../src/store/changes.js';
import { createTask, getTask, setTaskStatus } from '../../src/store/repo.js';
import { api, startHarness, type Harness } from './harness.js';

let h: Harness;
let running: string[];
beforeEach(async () => { running = []; h = await startHarness({ running }); });
afterEach(async () => { await h.close(); });

async function post(p: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  const r = await fetch(`${h.url}${p}`, {
    method: 'POST',
    headers: { 'X-Trellis-Token': h.token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  return { status: r.status, json: await r.json() as unknown };
}
const mkTask = (status: 'running' | 'done' | 'failed' | 'canceled'): string => {
  const id = createTask(h.db, { title: '任务', description: 'd', repoPath: h.tmp, mode: 'graph' }).id;
  if (status !== 'running') setTaskStatus(h.db, id, status);
  return id;
};
const summary = async (id: string): Promise<TaskListEntry> =>
  ((await api(h, '/api/tasks')).json as TaskListEntry[]).find((t) => t.id === id)!;

test('an ended task is archived and restored; the list and the snapshot carry archivedAt', async () => {
  const id = mkTask('done');
  expect((await summary(id)).archivedAt).toBeNull();

  expect(await post(`/api/tasks/${id}/archive`, { archived: true })).toEqual({ status: 200, json: { ok: true } });
  const at = (await summary(id)).archivedAt;
  expect(typeof at).toBe('string');
  expect(Number.isNaN(Date.parse(at!))).toBe(false);
  expect(((await api(h, `/api/tasks/${id}`)).json as TaskSnapshot).task.archivedAt).toBe(at);
  // Archiving again keeps the first time; the task itself is untouched.
  expect((await post(`/api/tasks/${id}/archive`, { archived: true })).status).toBe(200);
  expect((await summary(id)).archivedAt).toBe(at);
  expect(getTask(h.db, id)).toMatchObject({ status: 'done', title: '任务' });

  expect(await post(`/api/tasks/${id}/archive`, { archived: false })).toEqual({ status: 200, json: { ok: true } });
  expect((await summary(id)).archivedAt).toBeNull();
});

test('every ended status can be archived; a task this service runs cannot, and restoring is always allowed', async () => {
  for (const s of ['failed', 'canceled'] as const) {
    expect((await post(`/api/tasks/${mkTask(s)}/archive`, { archived: true })).status).toBe(200);
  }
  const live = mkTask('running');
  running.push(live);
  expect((await summary(live)).live).toBe(true);
  expect(await post(`/api/tasks/${live}/archive`, { archived: true }))
    .toEqual({ status: 409, json: { error: 'a running task cannot be archived' } });
  expect((await summary(live)).archivedAt).toBeNull();
  expect((await post(`/api/tasks/${live}/archive`, { archived: false })).status).toBe(200);
});

test('an interrupted task (marked running, run by no service here) can be archived', async () => {
  const id = mkTask('running');
  expect(await summary(id)).toMatchObject({ status: 'running', live: false });
  expect((await post(`/api/tasks/${id}/archive`, { archived: true })).status).toBe(200);
  expect((await summary(id)).archivedAt).not.toBeNull();
});

test('archive requests: unknown task 404, wrong method 405, bad body 400', async () => {
  const id = mkTask('done');
  expect((await post('/api/tasks/nope/archive', { archived: true })).status).toBe(404);
  expect((await api(h, `/api/tasks/${id}/archive`)).status).toBe(405);
  expect((await post(`/api/tasks/${id}/archive`)).status).toBe(400);
  expect((await post(`/api/tasks/${id}/archive`, 'not json')).status).toBe(400);
  expect(await post(`/api/tasks/${id}/archive`, { archived: 'yes' }))
    .toEqual({ status: 400, json: { error: 'archived must be true or false' } });
  expect((await summary(id)).archivedAt).toBeNull();
});

test('archiving and restoring announce a task change (open task lists reload)', async () => {
  const id = mkTask('done');
  const seen: StoreChange[] = [];
  const off = onStoreChange((c) => seen.push(c));
  try {
    await post(`/api/tasks/${id}/archive`, { archived: true });
    await post(`/api/tasks/${id}/archive`, { archived: true }); // no change, no notice
    await post(`/api/tasks/${id}/archive`, { archived: false });
  } finally { off(); }
  expect(seen.filter((c) => c.taskId === id)).toEqual([{ taskId: id, kind: 'task' }, { taskId: id, kind: 'task' }]);
});

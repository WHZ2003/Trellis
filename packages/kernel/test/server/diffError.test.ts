import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('../../src/git/git.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/git/git.js')>();
  return { ...real, git: () => Promise.reject(new real.GitError('could not run git: spawn git ENOENT C:\\secret\\path')) };
});

const { createNode, createTask, updateNode } = await import('../../src/store/repo.js');
const { api, startHarness } = await import('./harness.js');

let h: Awaited<ReturnType<typeof startHarness>>;
beforeEach(async () => { h = await startHarness(); });
afterEach(async () => { await h.close(); });

test('a git failure while diffing is a generic 500 { error }, with no detail or token', async () => {
  const taskId = createTask(h.db, { title: 't', description: 'd', repoPath: h.tmp, mode: 'graph' }).id;
  const n = createNode(h.db, { taskId, parentId: null, role: 'worker', vendor: 'fake', model: null, brief: 'b', cwd: h.tmp });
  updateNode(h.db, n.id, { baseCommit: 'abc', branch: 'b' });
  const r = await api(h, `/api/nodes/${n.id}/diff`);
  expect(r.status).toBe(500);
  expect(r.json).toEqual({ error: 'internal error' });
});

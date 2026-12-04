import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { ReviewFinding } from '../../src/review/types.js';
import { insertReview } from '../../src/review/store.js';
import type { ReviewPairStats, ReviewRecord } from '../../src/server/apiTypes.js';
import { createApiRoutes } from '../../src/server/routes.js';
import { onStoreChange, type StoreChange } from '../../src/store/changes.js';
import { openDb, type Db } from '../../src/store/db.js';
import { createNode, createTask } from '../../src/store/repo.js';
import { fakeRunner } from './harness.js';

let db: Db;
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis 审查 ')); db = openDb(path.join(dir, 'x.db')); });
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const routes = () => createApiRoutes({ db, repoPath: dir, runner: fakeRunner(), serverId: 's' });
const call = async (method: string, url: string, body?: unknown) => {
  const u = new URL(url, 'http://x');
  return routes()({ method, pathname: u.pathname, query: u.searchParams, body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)) });
};

test('finding verdicts are saved, refused for comments, and appear in the stats', async () => {
  const taskId = createTask(db, { title: 'T', description: 'd', repoPath: dir, mode: 'graph' }).id;
  const w = createNode(db, { taskId, parentId: null, role: 'general-engineer', vendor: 'claude', model: 'opus', brief: 'b', cwd: dir, key: 'w', title: 'W' });
  const red: ReviewFinding = { title: 'add subtracts', detail: 'add(2, 2) is 0', severity: 'red', command: 'npm test', confirmed: true, output: 'FAIL' };
  const comment: ReviewFinding = { title: 'naming', detail: 'rename x', severity: 'comment' };
  const downgraded: ReviewFinding = { title: 'maybe', detail: 'unsure', severity: 'comment', command: 'rm -rf x', downgraded: 'the command is not one of the done checks' };
  const rec = insertReview(db, { taskId, reviewedNodeId: w.id, reviewNodeId: 'r1', round: 1, authorVendor: 'claude', authorModel: 'opus',
    reviewerVendor: 'codex', reviewerModel: 'gpt-5.5', commit: 'a'.repeat(40), outcome: 'flag', findings: [red, comment, downgraded],
    addedFiles: ['test/r1.test.js'], error: null });

  const listed = await call('GET', `/api/tasks/${taskId}/reviews`);
  expect(listed.status).toBe(200);
  expect(listed.body).toEqual({ reviews: [rec] });
  expect((await call('GET', '/api/tasks/nope/reviews')).status).toBe(404);
  expect((await call('POST', `/api/tasks/${taskId}/reviews`)).status).toBe(405);

  const seen: StoreChange[] = [];
  const off = onStoreChange((c) => seen.push(c));
  const marked = await call('PUT', `/api/reviews/${rec.id}/findings/0`, { verdict: 'true' });
  off();
  expect(marked.status).toBe(200);
  expect((marked.body as ReviewRecord).findings[0]).toEqual({ ...red, userVerdict: 'true' });
  expect((marked.body as ReviewRecord).findings.slice(1)).toEqual([comment, downgraded]);
  expect(seen).toContainEqual({ taskId, nodeId: w.id, kind: 'node' });

  // Only a confirmed red flag takes a verdict: comments (downgraded ones too) are refused with 400.
  for (const index of [1, 2]) {
    const r = await call('PUT', `/api/reviews/${rec.id}/findings/${index}`, { verdict: 'false' });
    expect(r.status).toBe(400);
    expect((r.body as { error: string }).error).toContain('confirmed red flag');
  }
  expect((await call('PUT', `/api/reviews/${rec.id}/findings/9`, { verdict: 'true' })).status).toBe(400);
  expect((await call('PUT', `/api/reviews/${rec.id}/findings/x`, { verdict: 'true' })).status).toBe(400);
  expect((await call('PUT', `/api/reviews/${rec.id}/findings/0`, { verdict: 'maybe' })).status).toBe(400);
  expect((await call('PUT', `/api/reviews/${rec.id}/findings/0`, {})).status).toBe(400);
  expect((await call('PUT', '/api/reviews/nope/findings/0', { verdict: 'true' })).status).toBe(404);
  expect((await call('GET', `/api/reviews/${rec.id}/findings/0`)).status).toBe(405);

  const stats = await call('GET', '/api/reviews/stats');
  expect(stats.status).toBe(200);
  const pair: ReviewPairStats = { author: 'claude:opus', reviewer: 'codex:gpt-5.5', firstRounds: 1, flagged: 1, disagreementRate: 1,
    reds: 1, userTrue: 1, userFalse: 0 };
  expect(stats.body).toEqual({ pairs: [pair] });
  expect((await call('POST', '/api/reviews/stats')).status).toBe(405);

  // Clearing the mark takes it out of the stats; the stats cover every task of the project.
  expect(((await call('PUT', `/api/reviews/${rec.id}/findings/0`, { verdict: null })).body as ReviewRecord).findings[0]!.userVerdict).toBeNull();
  const t2 = createTask(db, { title: 'T2', description: 'd', repoPath: dir, mode: 'graph' }).id;
  insertReview(db, { taskId: t2, reviewedNodeId: 'w2', reviewNodeId: 'r2', round: 1, authorVendor: 'claude', authorModel: 'opus',
    reviewerVendor: 'codex', reviewerModel: 'gpt-5.5', commit: 'b'.repeat(40), outcome: 'pass', findings: [], addedFiles: [], error: null });
  expect((await call('GET', '/api/reviews/stats')).body).toEqual({ pairs: [{ ...pair, firstRounds: 2, disagreementRate: 0.5, userTrue: 0 }] });
});

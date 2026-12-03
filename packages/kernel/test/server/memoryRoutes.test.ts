import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createCardService } from '../../src/memory/cards.js';
import { signatureHash } from '../../src/memory/match.js';
import { createCard, createProposal, getCard, insertEntry, listCards, recordRead, updateCard, type NewEntry } from '../../src/memory/store.js';
import type { CardDraft } from '../../src/memory/types.js';
import type { TaskSnapshot } from '../../src/server/apiTypes.js';
import { createApiRoutes, type RouteResponse } from '../../src/server/routes.js';
import { openDb, type Db } from '../../src/store/db.js';
import { createNode, createTask, setTaskStatus } from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo } from '../helpers/gitRepo.js';
import { fakeRunner } from './harness.js';

let db: Db;
let repo: string;
let taskId: string;
let nodeId: string;
let running: string[];
let call: (method: string, url: string, body?: unknown) => Promise<RouteResponse>;

const src = { nodeId: null, nodeKey: null, cli: null, sessionId: null, userWords: null };
const mk = (o: Partial<NewEntry> = {}): NewEntry => ({ type: 'correction', scope: 'project', taskId: null, title: 't', body: 'b', source: src, ...o });
const draft = (o: Partial<CardDraft> = {}): CardDraft =>
  ({ wrong: 'use oldApi', right: 'use newApi', paths: ['src/api.ts'], symbols: [], keywords: [], scope: 'project', ...o });

beforeEach(async () => {
  const r = await makeTempRepo();
  repo = r.dir;
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'api.ts'), 'export const x = 1;\n');
  db = openDb(path.join(path.dirname(repo), 'ga.db'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: repo, mode: 'graph' }).id;
  nodeId = createNode(db, { taskId, parentId: null, role: 'worker', vendor: 'claude', model: null, brief: 'b', cwd: repo, key: 'k', title: 'Node' }).id;
  running = [];
  const cards = createCardService({ db, repoPath: repo, drafter: async () => ({ text: '{"isCorrection":true,"wrong":"a","right":"b","paths":[],"symbols":[],"keywords":[]}', costUsd: null }) });
  const runner = { ...fakeRunner(), running: () => running };
  const routes = createApiRoutes({ db, repoPath: repo, runner, serverId: 's', cards });
  call = (method, url, body) => {
    const u = new URL(url, 'http://x');
    return routes({ method, pathname: u.pathname, query: u.searchParams, body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)) });
  };
});
afterEach(() => { try { db.close(); } catch { /* closed */ } cleanupTempRepos(); });

const ids = (r: RouteResponse): string[] => ((r.body as { entries: { id: string }[] }).entries).map((e) => e.id);

test('entries list filters by type, status, trust, scope and query and pages', async () => {
  const c1 = insertEntry(db, mk({ title: 'alpha rule' }), 'user');
  const d1 = insertEntry(db, mk({ type: 'decision', title: 'beta choice', decision: { topic: 't', signature: 's', rationale: 'r', owner: 'o' } }), 'agent');
  const n1 = insertEntry(db, mk({ type: 'note', scope: 'graph', taskId, title: 'gamma note' }), 'agent');
  const all = await call('GET', '/api/memory/entries');
  expect(all.status).toBe(200);
  expect((all.body as { total: number }).total).toBe(3);
  expect(ids(await call('GET', '/api/memory/entries?type=decision,note'))).toEqual([n1.id, d1.id]);
  expect(ids(await call('GET', '/api/memory/entries?trust=user_verified'))).toEqual([c1.id]);
  expect(ids(await call('GET', '/api/memory/entries?scope=graph'))).toEqual([n1.id]);
  expect(ids(await call('GET', '/api/memory/entries?status=archived'))).toEqual([]);
  expect(ids(await call('GET', '/api/memory/entries?q=beta'))).toEqual([d1.id]);
  expect(ids(await call('GET', `/api/memory/entries?task=${taskId}`)).length).toBe(3);
  expect(ids(await call('GET', '/api/memory/entries?task=other'))).toEqual([d1.id, c1.id]);
  const page = await call('GET', '/api/memory/entries?limit=1&offset=1');
  expect(ids(page)).toEqual([d1.id]);
  expect((page.body as { total: number }).total).toBe(3);
});

test('entry detail returns versions and reads', async () => {
  const e = insertEntry(db, mk(), 'user');
  recordRead(db, { taskId, nodeId, entryId: e.id, version: 1, via: 'brief', match: null });
  const edited = await call('POST', `/api/memory/entries/${e.id}/actions`, { action: 'edit', fields: { title: 'new title' } });
  expect(edited.status).toBe(200);
  expect((edited.body as { version: number }).version).toBe(2);
  const r = await call('GET', `/api/memory/entries/${e.id}`);
  const b = r.body as { entry: { version: number }; versions: unknown[]; reads: { entryId: string }[] };
  expect(b.entry.version).toBe(2);
  expect(b.versions).toHaveLength(2);
  expect(b.reads.map((x) => x.entryId)).toEqual([e.id]);
  const pinned = await call('POST', `/api/memory/entries/${e.id}/actions`, { action: 'pin' });
  expect((pinned.body as { pinned: boolean }).pinned).toBe(true);
});

test('C2: restore through the API re-pins the code refs in the repository', async () => {
  fs.writeFileSync(path.join(repo, 'src', 'api.ts'), 'export function newApi(x: number) { return x; }\n');
  const e = insertEntry(db, mk({ status: 'needs_recheck', codeRefs: [{ file: 'src/api.ts', symbol: 'newApi', sigHash: 'stale' }] }), 'user');
  const r = await call('POST', `/api/memory/entries/${e.id}/actions`, { action: 'restore' });
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ status: 'active', version: 2,
    codeRefs: [{ file: 'src/api.ts', symbol: 'newApi', sigHash: signatureHash('export function newApi(x: number) { return x; }\n', 'newApi') }] });
});

const proposed = (o: Partial<CardDraft> = {}): string => {
  const c = createCard(db, { taskId, nodeId, userText: 'u', anchorSeq: null, source: 'manual' });
  updateCard(db, c.id, { status: 'proposed', draft: draft(o) });
  return c.id;
};

test('card save returns the entry; a second save is 409; graph scope after the task ended is 409 with the reason', async () => {
  const id = proposed();
  const saved = await call('POST', `/api/memory/cards/${id}/save`, draft());
  expect(saved.status).toBe(200);
  expect((saved.body as { trust: string }).trust).toBe('user_verified');
  const again = await call('POST', `/api/memory/cards/${id}/save`, draft());
  expect(again.status).toBe(409);
  expect((again.body as { error: string }).error).toContain('saved');

  const g = proposed();
  const late = await call('POST', `/api/memory/cards/${g}/save`, draft({ scope: 'graph' }));
  expect(late.status).toBe(409);
  expect((late.body as { error: string }).error.length).toBeGreaterThan(5);
  running = [taskId];
  expect((await call('POST', `/api/memory/cards/${g}/save`, draft({ scope: 'graph' }))).status).toBe(200);

  const i = proposed();
  expect((await call('POST', `/api/memory/cards/${i}/ignore`)).status).toBe(200);
  expect(getCard(db, i)?.status).toBe('ignored');
  expect((await call('POST', `/api/memory/cards/${id}/ignore`)).status).toBe(409);
});

test('F5: a graph-scope save is 409 once the task record has ended, even while the runner still holds the task', async () => {
  running = [taskId];
  setTaskStatus(db, taskId, 'done');
  const g = proposed();
  const r = await call('POST', `/api/memory/cards/${g}/save`, draft({ scope: 'graph' }));
  expect(r.status).toBe(409);
  expect((r.body as { error: string }).error).toContain('no longer running');
  expect(getCard(db, g)?.status).toBe('proposed');
});

test('remember on a node creates a manual card', async () => {
  const r = await call('POST', `/api/nodes/${nodeId}/memory-cards`, { text: 'use newApi', anchorSeq: 3 });
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ nodeId, userText: 'use newApi', anchorSeq: 3, source: 'manual' });
  expect(listCards(db, { nodeId })).toHaveLength(1);
  const view = await call('GET', `/api/nodes/${nodeId}/memory`);
  expect((view.body as { cards: unknown[] }).cards).toHaveLength(1);
});

test('node memory view joins reads with title and trust and lists what the node wrote', async () => {
  const read = insertEntry(db, mk({ title: 'read me' }), 'user');
  const wrote = insertEntry(db, mk({ title: 'mine', source: { ...src, nodeId } }), 'agent');
  recordRead(db, { taskId, nodeId, entryId: read.id, version: 1, via: 'hook', match: 'path' });
  recordRead(db, { taskId, nodeId, entryId: 'gone9', version: 1, via: 'hook', match: 'path' });
  const v = (await call('GET', `/api/nodes/${nodeId}/memory`)).body as { reads: { title: string; trust: string }[]; written: { id: string }[] };
  expect(v.reads).toMatchObject([{ title: 'read me', trust: 'user_verified' }]);
  expect(v.written.map((e) => e.id)).toEqual([wrote.id]);
});

test('proposal accept and reject; a closed proposal is 409', async () => {
  const a = insertEntry(db, mk({ scope: 'graph', taskId }), 'agent');
  const p = createProposal(db, { kind: 'promote', taskId, entryIds: [a.id], detail: { checked: [a.id] } });
  const list = await call('GET', '/api/memory/proposals');
  const views = list.body as { id: string; entries: { id: string }[] }[];
  expect(views.map((x) => x.id)).toEqual([p.id]);
  expect(views[0]?.entries.map((e) => e.id)).toEqual([a.id]);
  const acc = await call('POST', `/api/memory/proposals/${p.id}`, { action: 'accept' });
  expect(acc.status).toBe(200);
  expect((acc.body as { status: string }).status).toBe('accepted');
  expect((await call('POST', `/api/memory/proposals/${p.id}`, { action: 'accept' })).status).toBe(409);
  expect((await call('GET', '/api/memory/proposals')).body).toEqual([]);
  expect(((await call('GET', '/api/memory/proposals?status=accepted')).body as unknown[]).length).toBe(1);
  const q = createProposal(db, { kind: 'invalidate', taskId, entryIds: [a.id], detail: {} });
  const rej = await call('POST', `/api/memory/proposals/${q.id}`, { action: 'reject' });
  expect((rej.body as { status: string }).status).toBe('rejected');
  const bad = createProposal(db, { kind: 'promote', taskId, entryIds: [a.id], detail: {} });
  const notIn = await call('POST', `/api/memory/proposals/${bad.id}`, { action: 'accept', entryIds: ['zzz'] });
  expect(notIn.status).toBe(400);
});

test('bad bodies are 400 and unknown ids are 404', async () => {
  const e = insertEntry(db, mk(), 'user');
  expect((await call('POST', `/api/memory/entries/${e.id}/actions`, { action: 'explode' })).status).toBe(400);
  expect((await call('POST', `/api/memory/entries/${e.id}/actions`, { action: 'edit' })).status).toBe(400);
  expect((await call('POST', `/api/memory/entries/${e.id}/actions`, { action: 'edit', fields: { title: '' } })).status).toBe(400);
  expect((await call('POST', '/api/memory/entries/nope/actions', { action: 'pin' })).status).toBe(404);
  expect((await call('GET', '/api/memory/entries/nope')).status).toBe(404);
  expect((await call('GET', '/api/memory/entries?type=bogus')).status).toBe(400);
  expect((await call('GET', '/api/memory/entries?limit=0')).status).toBe(400);
  expect((await call('GET', '/api/memory/entries?limit=1001')).status).toBe(400);
  expect((await call('GET', '/api/memory/entries?offset=-1')).status).toBe(400);
  expect((await call('GET', '/api/memory/proposals?status=weird')).status).toBe(400);
  expect((await call('POST', '/api/memory/proposals/nope', { action: 'reject' })).status).toBe(404);
  const live = createProposal(db, { kind: 'invalidate', taskId, entryIds: [e.id], detail: {} });
  expect((await call('POST', `/api/memory/proposals/${live.id}`, { action: 'maybe' })).status).toBe(400);
  expect((await call('GET', '/api/nodes/nope/memory')).status).toBe(404);
  expect((await call('POST', '/api/nodes/nope/memory-cards', { text: 'x' })).status).toBe(404);
  const noText = await call('POST', `/api/nodes/${nodeId}/memory-cards`, { text: '  ' });
  expect(noText.status).toBe(400);
  expect((noText.body as { error: string }).error).toContain('text');
  expect((await call('POST', `/api/nodes/${nodeId}/memory-cards`, { text: 'x'.repeat(20001) })).status).toBe(400);
  expect((await call('POST', `/api/nodes/${nodeId}/memory-cards`, { text: 'x', anchorSeq: -1 })).status).toBe(400);
  expect((await call('POST', '/api/memory/cards/nope/save', draft())).status).toBe(404);
  expect((await call('POST', '/api/memory/cards/nope/ignore')).status).toBe(404);
  const id = proposed();
  const badDraft = await call('POST', `/api/memory/cards/${id}/save`, { ...draft(), paths: 'src' });
  expect(badDraft.status).toBe(400);
  expect((badDraft.body as { error: string }).error).toContain('paths');
  expect((await call('POST', `/api/memory/cards/${id}/save`, draft({ scope: 'weird' as 'graph' }))).status).toBe(400);
  expect((await call('POST', `/api/memory/cards/${id}/save`, draft({ right: '' }))).status).toBe(400);
  expect((await call('DELETE', '/api/memory/entries')).status).toBe(405);
  expect((await call('PUT', `/api/memory/entries/${e.id}/actions`)).status).toBe(405);
});

test('memory cards are unavailable without a card service', async () => {
  const routes = createApiRoutes({ db, repoPath: repo, runner: fakeRunner(), serverId: 's' });
  const r = await routes({ method: 'POST', pathname: `/api/nodes/${nodeId}/memory-cards`, query: new URLSearchParams(), body: Buffer.from('{"text":"x"}') });
  expect(r.status).toBe(503);
  expect(r.body).toEqual({ error: 'memory cards are not available' });
});

test('the task snapshot carries memoryCount', async () => {
  insertEntry(db, mk(), 'user');
  insertEntry(db, mk({ scope: 'graph', taskId }), 'agent');
  insertEntry(db, mk({ scope: 'graph', taskId: 'other-task' }), 'agent');
  const archived = insertEntry(db, mk(), 'agent');
  await call('POST', `/api/memory/entries/${archived.id}/actions`, { action: 'archive' });
  const snap = (await call('GET', `/api/tasks/${taskId}`)).body as TaskSnapshot;
  expect(snap.task.memoryCount).toBe(2);
});

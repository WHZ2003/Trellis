import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb, type Db } from '../../src/store/db.js';
import { onStoreChange, type StoreChange } from '../../src/store/changes.js';
import {
  createCard, createProposal, countEntries, getCard, getEntry, getProposal, insertEntry, insertVersion, listCards,
  listEntries, listProposals, listReads, listVersions, MemoryTrustError, ProposalClosedError, recordRead,
  resolveProposal, setPinned, setStatus, updateCard, type NewEntry,
} from '../../src/memory/store.js';

let tmp: string;
let db: Db;
beforeEach(() => {
  tmp = path.join(os.tmpdir(), `mem ${crypto.randomUUID()}`);
  fs.mkdirSync(tmp, { recursive: true });
  db = openDb(path.join(tmp, 'ga.db'));
});
afterEach(() => {
  try { db.close(); } catch { /* closed */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const src = { nodeId: null, nodeKey: null, cli: null, sessionId: null, userWords: null };
const mk = (o: Partial<NewEntry> = {}): NewEntry => ({
  type: 'correction', scope: 'project', taskId: null, title: 't', body: 'b', source: src, ...o,
});

test('insertEntry gives per-type ids c1, c2, d1 and trust from the writer', () => {
  const a = insertEntry(db, mk(), 'user');
  const b = insertEntry(db, mk(), 'agent');
  const d = insertEntry(db, mk({ type: 'decision' }), 'agent');
  expect([a.id, b.id, d.id]).toEqual(['c1', 'c2', 'd1']);
  expect(a.trust).toBe('user_verified');
  expect(a.source.by).toBe('user');
  expect(b.trust).toBe('agent');
  expect(b.status).toBe('active');
  expect(a.version).toBe(1);
});

test('ids are never reused after a row is deleted', () => {
  insertEntry(db, mk(), 'user');
  db.prepare(`DELETE FROM memory_entries WHERE id = 'c1'`).run();
  expect(insertEntry(db, mk(), 'user').id).toBe('c2');
});

test('insertVersion keeps old versions and moves the latest flag', () => {
  const a = insertEntry(db, mk({ title: 'old' }), 'agent');
  const v2 = insertVersion(db, a.id, { title: 'new' }, 'agent');
  expect(v2.version).toBe(2);
  expect(listVersions(db, a.id).map((e) => [e.version, e.title])).toEqual([[1, 'old'], [2, 'new']]);
  expect(getEntry(db, a.id)?.version).toBe(2);
  expect(listEntries(db, {}).length).toBe(1);
});

test('an agent can never write a new version of a user-verified entry', () => {
  const a = insertEntry(db, mk(), 'user');
  expect(() => insertVersion(db, a.id, { title: 'x' }, 'agent')).toThrow(MemoryTrustError);
  expect(getEntry(db, a.id)?.version).toBe(1);
});

test('a user edit makes the new version user_verified; a kernel scope change keeps trust', () => {
  const a = insertEntry(db, mk({ scope: 'graph', taskId: 'T' }), 'agent');
  const u = insertVersion(db, a.id, { body: 'edited' }, 'user');
  expect(u.trust).toBe('user_verified');
  const k = insertVersion(db, a.id, { scope: 'project' }, 'kernel');
  expect(k.trust).toBe('user_verified');
  expect(k.scope).toBe('project');
  const b = insertEntry(db, mk(), 'agent');
  expect(insertVersion(db, b.id, { scope: 'graph' }, 'kernel').trust).toBe('agent');
});

test('listEntries visibleTo returns project entries and only that task graph entries', () => {
  insertEntry(db, mk({ title: 'P' }), 'user');
  insertEntry(db, mk({ scope: 'graph', taskId: 'A', title: 'GA' }), 'user');
  insertEntry(db, mk({ scope: 'graph', taskId: 'B', title: 'GB' }), 'user');
  expect(listEntries(db, { visibleTo: 'A' }).map((e) => e.title).sort()).toEqual(['GA', 'P']);
  expect(countEntries(db, { visibleTo: 'A' })).toBe(2);
  expect(listEntries(db, { scope: 'graph' }).length).toBe(2);
});

test('filters by type, status, trust and pinned round-trip', () => {
  const a = insertEntry(db, mk(), 'user');
  insertEntry(db, mk({ type: 'fact' }), 'agent');
  setStatus(db, [a.id], 'archived');
  setPinned(db, a.id, true);
  expect(getEntry(db, a.id)).toMatchObject({ status: 'archived', pinned: true });
  expect(listEntries(db, { statuses: ['active'] }).map((e) => e.id)).toEqual(['f1']);
  expect(listEntries(db, { types: ['correction'] }).length).toBe(1);
  expect(listEntries(db, { trusts: ['agent'] }).length).toBe(1);
  const v2 = insertVersion(db, a.id, { title: 'n' }, 'user');
  expect(v2).toMatchObject({ status: 'archived', pinned: true });
});

test('search finds substrings in Chinese and code identifiers', () => {
  insertEntry(db, mk({ title: '登录函数的返回值', body: '调用 signInWithToken 之前检查' }), 'user');
  insertEntry(db, mk({ title: '别的', body: '无关', correction: { wrong: '用 var', right: '用 const' } }), 'user');
  expect(listEntries(db, { query: '登录函' }).length).toBe(1);
  expect(listEntries(db, { query: 'signIn' }).length).toBe(1);
  expect(listEntries(db, { query: '登录' }).length).toBe(1);   // 2 chars: LIKE path
  expect(listEntries(db, { query: 'ab' }).length).toBe(0);
  expect(listEntries(db, { query: '用 c' }).length).toBe(1);   // correction fields
  expect(countEntries(db, { query: 'signIn' })).toBe(1);
});

test('search only sees the latest version', () => {
  const a = insertEntry(db, mk({ title: 'alphabet soup' }), 'agent');
  insertVersion(db, a.id, { title: 'zebra crossing' }, 'agent');
  expect(listEntries(db, { query: 'alphabet' }).length).toBe(0);
  expect(listEntries(db, { query: 'zebra' }).length).toBe(1);
});

test('search never throws on FTS syntax', () => {
  insertEntry(db, mk({ title: 'a"b and more' }), 'user');
  for (const q of ['" * - OR NEAR( a', '', 'a"b', '%', '_', 'AND', '"""']) {
    expect(Array.isArray(listEntries(db, { query: q }))).toBe(true);
  }
  expect(listEntries(db, { query: 'a"b' }).length).toBe(1);
  expect(listEntries(db, { query: '%' }).length).toBe(0);
});

test('listEntries caps limit at 1000 and is fast with 3000 entries', () => {
  for (let i = 0; i < 3000; i++) insertEntry(db, mk({ title: `entry number ${i}`, body: 'common text' }), 'agent');
  const t0 = Date.now();
  const hits = listEntries(db, { query: 'common', limit: 5000 });
  expect(hits.length).toBe(1000);
  expect(listEntries(db, {}).length).toBe(200);
  expect(countEntries(db, { query: 'number 2999' })).toBe(1);
  expect(Date.now() - t0).toBeLessThan(2000);
});

test('reads, cards and proposals round-trip', () => {
  recordRead(db, { taskId: 'T', nodeId: 'N', entryId: 'c1', version: 1, via: 'hook', match: 'path' });
  recordRead(db, { taskId: 'T', nodeId: 'M', entryId: 'c1', version: 1, via: 'brief', match: null });
  expect(listReads(db, { nodeId: 'N' })).toMatchObject([{ entryId: 'c1', via: 'hook', match: 'path' }]);
  expect(listReads(db, { taskId: 'T' }).length).toBe(2);

  const c = createCard(db, { taskId: 'T', nodeId: 'N', userText: '不对', anchorSeq: 3, source: 'auto' });
  expect(c).toMatchObject({ status: 'drafting', draft: null, resolvedAt: null, anchorSeq: 3 });
  const draft = { wrong: 'w', right: 'r', paths: ['a/**'], symbols: [], keywords: ['k'], scope: 'project' as const };
  expect(updateCard(db, c.id, { status: 'proposed', draft })).toMatchObject({ status: 'proposed', draft });
  const saved = updateCard(db, c.id, { status: 'saved', entryId: 'c1' });
  expect(saved.entryId).toBe('c1');
  expect(saved.resolvedAt).not.toBeNull();
  expect(getCard(db, c.id)?.draft).toEqual(draft);
  expect(listCards(db, { nodeId: 'N' }).length).toBe(1);
  expect(listCards(db, { taskId: 'X' }).length).toBe(0);

  const p = createProposal(db, { kind: 'merge', taskId: null, entryIds: ['c1', 'c2'], detail: { why: 'dup' } });
  expect(p).toMatchObject({ status: 'open', entryIds: ['c1', 'c2'], detail: { why: 'dup' } });
  expect(listProposals(db, { status: 'open' }).length).toBe(1);
  expect(resolveProposal(db, p.id, 'accepted').status).toBe('accepted');
  expect(getProposal(db, p.id)?.resolvedAt).not.toBeNull();
  expect(listProposals(db, { status: 'open' }).length).toBe(0);
});

test('resolveProposal twice throws ProposalClosedError', () => {
  const p = createProposal(db, { kind: 'promote', taskId: 'T', entryIds: ['f1'], detail: null });
  resolveProposal(db, p.id, 'rejected');
  expect(() => resolveProposal(db, p.id, 'accepted')).toThrow(ProposalClosedError);
});

test("every write emits a 'memory' store change", () => {
  const seen: StoreChange[] = [];
  const off = onStoreChange((c) => seen.push(c));
  try {
    const e = insertEntry(db, mk(), 'user');
    const g = insertEntry(db, mk({ scope: 'graph', taskId: 'T', source: { ...src, nodeId: 'N' } }), 'agent');
    expect(seen).toEqual([{ taskId: '', kind: 'memory' }, { taskId: 'T', nodeId: 'N', kind: 'memory' }]);
    seen.length = 0;
    insertVersion(db, e.id, { title: 'x' }, 'user');
    setStatus(db, [e.id, g.id], 'archived');
    setPinned(db, e.id, true);
    recordRead(db, { taskId: 'T', nodeId: 'N', entryId: e.id, version: 1, via: 'get', match: null });
    const c = createCard(db, { taskId: 'T', nodeId: 'N', userText: 'u', anchorSeq: null, source: 'manual' });
    updateCard(db, c.id, { status: 'ignored' });
    const p = createProposal(db, { kind: 'conflict', taskId: null, entryIds: [], detail: 1 });
    resolveProposal(db, p.id, 'accepted');
    expect(seen.length).toBe(9);
    expect(seen.every((c2) => c2.kind === 'memory')).toBe(true);
  } finally { off(); }
});

test('listReads filters by entryId and listEntries by sourceNodeId', () => {
  const a = insertEntry(db, mk({ source: { ...src, nodeId: 'n1' } }), 'agent');
  const b = insertEntry(db, mk({ source: { ...src, nodeId: 'n2' } }), 'agent');
  recordRead(db, { taskId: 't', nodeId: 'n1', entryId: a.id, version: 1, via: 'brief', match: null });
  recordRead(db, { taskId: 't', nodeId: 'n1', entryId: b.id, version: 1, via: 'brief', match: null });
  expect(listReads(db, { entryId: a.id }).map((r) => r.entryId)).toEqual([a.id]);
  expect(listEntries(db, { sourceNodeId: 'n2' }).map((e) => e.id)).toEqual([b.id]);
  expect(countEntries(db, { sourceNodeId: 'n1' })).toBe(1);
});

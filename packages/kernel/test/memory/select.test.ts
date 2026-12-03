import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as match from '../../src/memory/match.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb, type Db } from '../../src/store/db.js';
import { createProposal, getEntry, insertEntry, setPinned, setStatus, type NewEntry } from '../../src/memory/store.js';
import { selectCore, selectForBrief, selectForTouch, seenKey, type MemoryScope } from '../../src/memory/select.js';
import { signatureHash } from '../../src/memory/match.js';

vi.mock('../../src/memory/match.js', async (orig) => {
  const actual = await orig<typeof import('../../src/memory/match.js')>();
  return { ...actual, checkCodeRef: vi.fn(actual.checkCodeRef) };
});

let tmp: string;
let db: Db;
let s: MemoryScope;
beforeEach(() => {
  tmp = path.join(os.tmpdir(), `sel ${crypto.randomUUID()}`);
  fs.mkdirSync(path.join(tmp, 'wt'), { recursive: true });
  db = openDb(path.join(tmp, 'ga.db'));
  s = { db, taskId: 't1', repoPath: path.join(tmp, 'wt') };
});
afterEach(() => {
  try { db.close(); } catch { /* closed */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const src = { nodeId: null, nodeKey: 'n2', cli: null, sessionId: null, userWords: null };
const mk = (o: Partial<NewEntry> = {}): NewEntry => ({
  type: 'correction', scope: 'project', taskId: null, title: 't', body: 'b', source: src,
  correction: { wrong: 'use `oldApi()`', right: 'use `newApi()`' },
  triggers: { paths: ['src/auth/**'], symbols: [], keywords: [] }, ...o,
});
const touch = { paths: ['src/auth/login.ts'], text: 'edit login' };
const ids = (r: { entry: { id: string } }[]): string[] => r.map((x) => x.entry.id);

test('selectForTouch returns a user-verified correction for a matching read and skips entries already seen', async () => {
  const c = insertEntry(db, mk(), 'user');
  insertEntry(db, mk({ triggers: { paths: ['docs/**'], symbols: [], keywords: [] } }), 'user');
  const r = await selectForTouch(s, s.repoPath, touch, new Set());
  expect(ids(r)).toEqual([c.id]);
  expect(r[0]!.match).toBe('path');
  expect(await selectForTouch(s, s.repoPath, touch, new Set([seenKey(c)]))).toEqual([]);
});

test('selectForTouch orders user-verified, corrections, match kind, newer first and caps at 5', async () => {
  const kw = insertEntry(db, mk({ triggers: { paths: [], symbols: [], keywords: ['login'] } }), 'user');
  const path1 = insertEntry(db, mk(), 'user');
  const path2 = insertEntry(db, mk(), 'user');
  const dec = insertEntry(db, mk({ type: 'decision', correction: undefined,
    decision: { topic: 'a', signature: 'sig', rationale: 'r', owner: 'n1' } }), 'user');
  const ag = insertEntry(db, mk(), 'agent');
  const r = await selectForTouch(s, s.repoPath, touch, new Set());
  expect(ids(r)).toEqual([path2.id, path1.id, kw.id, dec.id, ag.id]);
  for (let i = 0; i < 4; i++) insertEntry(db, mk(), 'user');
  expect((await selectForTouch(s, s.repoPath, touch, new Set())).length).toBe(5);
});

test('selectForTouch never returns an agent entry that conflicts with a user-verified correction', async () => {
  insertEntry(db, mk(), 'user');
  const bad = insertEntry(db, mk({ type: 'fact', correction: undefined, title: 'API', body: 'call `oldApi()` for this' }), 'agent');
  const fine = insertEntry(db, mk({ type: 'decision', correction: undefined, title: 'ok',
    decision: { topic: 'a', signature: 'newApi()', rationale: 'r', owner: 'n1' } }), 'agent');
  const r = ids(await selectForTouch(s, s.repoPath, touch, new Set()));
  expect(r).not.toContain(bad.id);
  expect(r).toContain(fine.id);
});

test('R1: code refs are verified per node and selection never writes status; needs_recheck without refs is never selected', async () => {
  fs.mkdirSync(path.join(s.repoPath, 'src'), { recursive: true });
  const text = 'export function login(a: string) {}\n';
  fs.writeFileSync(path.join(s.repoPath, 'src', 'a.ts'), text);
  const good = insertEntry(db, mk({ status: 'needs_recheck', codeRefs: [{ file: 'src/a.ts', symbol: 'login', sigHash: signatureHash(text, 'login')! }] }), 'user');
  const broken = insertEntry(db, mk({ codeRefs: [{ file: 'src/missing.ts', symbol: 'login' }] }), 'user');
  const plain = insertEntry(db, mk({ status: 'needs_recheck' }), 'user');
  const r = ids(await selectForTouch(s, s.repoPath, touch, new Set()));
  expect(r).toContain(good.id);
  expect(r).not.toContain(plain.id);
  expect(r).not.toContain(broken.id);
  expect(getEntry(db, good.id)!.status).toBe('needs_recheck');
  expect(getEntry(db, broken.id)!.status).toBe('active');
  expect(getEntry(db, plain.id)!.status).toBe('needs_recheck');
  // another node's worktree where the ref does not hold gets nothing, and the first node is unaffected
  const other = path.join(tmp, 'other');
  fs.mkdirSync(other, { recursive: true });
  expect(ids(await selectForTouch(s, other, touch, new Set()))).not.toContain(good.id);
  expect(ids(await selectForTouch(s, s.repoPath, touch, new Set()))).toContain(good.id);
});

test('an entry held by an open conflict proposal is never selected, whatever its status or text fields', async () => {
  insertEntry(db, mk(), 'user');
  const held = insertEntry(db, mk({ type: 'decision', correction: undefined, title: 'ok', status: 'needs_recheck',
    decision: { topic: 'a', signature: 'sig', rationale: 'r', owner: 'n1' },
    triggers: { paths: ['src/auth/**'], symbols: [], keywords: ['oldApi()'] }, codeRefs: [] }), 'agent');
  createProposal(db, { kind: 'conflict', taskId: 't1', entryIds: ['c1', held.id], detail: { correctionId: 'c1', agentEntryId: held.id } });
  expect(ids(await selectForTouch(s, s.repoPath, touch, new Set()))).not.toContain(held.id);
  expect(ids(await selectForBrief(s, s.repoPath, touch, ['n1']))).not.toContain(held.id);
  const kw = insertEntry(db, mk({ type: 'decision', correction: undefined, title: 'ok',
    decision: { topic: 'a', signature: 'sig', rationale: 'r', owner: 'n1' },
    triggers: { paths: ['src/auth/**'], symbols: [], keywords: ['oldApi()'] } }), 'agent');
  expect(ids(await selectForTouch(s, s.repoPath, touch, new Set()))).not.toContain(kw.id);
});

test("quarantined, archived and superseded entries and other tasks' graph entries are never selected", async () => {
  const q = insertEntry(db, mk(), 'user');
  const a = insertEntry(db, mk(), 'user');
  const sup = insertEntry(db, mk(), 'user');
  setStatus(db, [q.id], 'quarantined');
  setStatus(db, [a.id], 'archived');
  setStatus(db, [sup.id], 'superseded');
  const other = insertEntry(db, mk({ scope: 'graph', taskId: 't2' }), 'user');
  const mine = insertEntry(db, mk({ scope: 'graph', taskId: 't1' }), 'user');
  expect(ids(await selectForTouch(s, s.repoPath, touch, new Set()))).toEqual([mine.id]);
  expect(ids(await selectForBrief(s, s.repoPath, touch, ['n1']))).not.toContain(other.id);
});

test('selectForBrief includes decisions owned by related keys even without a trigger match', async () => {
  const dec = (owner: string, scope: 'graph' | 'project', taskId: string | null): NewEntry => mk({
    type: 'decision', correction: undefined, scope, taskId, triggers: { paths: [], symbols: [], keywords: [] },
    decision: { topic: 'a', signature: 'sig', rationale: 'r', owner },
  });
  const yes = insertEntry(db, dec('n1', 'graph', 't1'), 'agent');
  insertEntry(db, dec('n9', 'graph', 't1'), 'agent');
  insertEntry(db, dec('n1', 'project', null), 'agent');
  insertEntry(db, dec('n1', 'graph', 't2'), 'agent');
  const r = await selectForBrief(s, s.repoPath, touch, ['n1']);
  expect(ids(r)).toEqual([yes.id]);
  expect(r[0]!.match).toBe('related');
});

test('selectCore returns pinned and active user-verified corrections ordered by id number', async () => {
  const c1 = insertEntry(db, mk(), 'user');
  const f = insertEntry(db, mk({ type: 'fact', correction: undefined }), 'agent');
  insertEntry(db, mk(), 'agent');
  const other = insertEntry(db, mk({ scope: 'graph', taskId: 't2' }), 'user');
  setPinned(db, f.id, true);
  const core = selectCore(s);
  expect(core.pinned.map((e) => e.id)).toEqual([f.id]);
  expect(core.corrections.map((e) => e.id)).toEqual([c1.id]);
  expect(core.corrections.map((e) => e.id)).not.toContain(other.id);
});

// The bound only guards against quadratic behaviour; it is loose so a loaded machine running the full suite passes (F15).
test('selection over 3000 entries stays under 3 s', async () => {
  db.exec('BEGIN');
  for (let i = 0; i < 3000; i++) {
    insertEntry(db, mk({ title: `e${i}`, triggers: { paths: [`pkg${i}/**`], symbols: [`sym${i}`], keywords: [`kw${i}`] } }), i % 2 ? 'user' : 'agent');
  }
  db.exec('COMMIT');
  const t0 = Date.now();
  await selectForTouch(s, s.repoPath, { paths: ['pkg7/x.ts'], text: 'hello sym9' }, new Set());
  await selectForBrief(s, s.repoPath, touch, ['n1']);
  expect(Date.now() - t0).toBeLessThan(3000);
});

test('arbitration scans every text field of an agent entry', async () => {
  insertEntry(db, mk(), 'user');
  const bad = insertEntry(db, mk({ type: 'decision', correction: undefined, title: 'ok', body: 'fine',
    decision: { topic: 'a', signature: 'sig', rationale: 'we call `oldApi()` here', owner: 'n1' } }), 'agent');
  expect(ids(await selectForTouch(s, s.repoPath, touch, new Set()))).not.toContain(bad.id);
});

test('verification never resurrects an entry quarantined while the code ref is being checked', async () => {
  fs.mkdirSync(path.join(s.repoPath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(s.repoPath, 'src', 'a.ts'), 'export function login() {}\n');
  const e = insertEntry(db, mk({ status: 'needs_recheck', codeRefs: [{ file: 'src/a.ts', symbol: 'login' }] }), 'user');
  const actual = await vi.importActual<typeof import('../../src/memory/match.js')>('../../src/memory/match.js');
  vi.mocked(match.checkCodeRef).mockImplementationOnce(async (root, ref) => {
    setStatus(db, [e.id], 'quarantined');
    return actual.checkCodeRef(root, ref);
  });
  expect(ids(await selectForTouch(s, s.repoPath, touch, new Set()))).toEqual([]);
  expect(getEntry(db, e.id)!.status).toBe('quarantined');
  const f = insertEntry(db, mk({ codeRefs: [{ file: 'src/gone.ts', symbol: 'login' }] }), 'user');
  vi.mocked(match.checkCodeRef).mockImplementationOnce(async (root, ref) => {
    setStatus(db, [f.id], 'archived');
    return actual.checkCodeRef(root, ref);
  });
  await selectForTouch(s, s.repoPath, touch, new Set());
  expect(getEntry(db, f.id)!.status).toBe('archived');
});

test('I1: a user correction demoted to needs_recheck still arbitrates; a node never receives both it and a contradicting agent entry', async () => {
  // The reviewer's scenario 3: after a merge changes the right side's signature, a node whose worktree still has the old
  // code sees the stale correction (its refs hold there) and must not also get the agent entry that contradicts it.
  fs.mkdirSync(path.join(s.repoPath, 'src', 'auth'), { recursive: true });
  const before = 'export function newApi(email, pw) { return 1; }\n';
  fs.writeFileSync(path.join(s.repoPath, 'src', 'auth', 'login.ts'), 'export async function newApi(email, pw) { return 1; }\n');
  const c = insertEntry(db, mk({ status: 'needs_recheck', codeRefs: [{ file: 'src/auth/login.ts', symbol: 'newApi', sigHash: signatureHash(before, 'newApi')! }] }), 'user');
  const agent = insertEntry(db, mk({ type: 'decision', correction: undefined, scope: 'graph', taskId: 't1', title: 'login API', body: 'call `oldApi()` to log in',
    decision: { topic: 'login', signature: 'oldApi()', rationale: '', owner: 'other' } }), 'agent');
  const old = path.join(tmp, 'oldwt');
  fs.mkdirSync(path.join(old, 'src', 'auth'), { recursive: true });
  fs.writeFileSync(path.join(old, 'src', 'auth', 'login.ts'), before);

  expect(ids(await selectForTouch(s, old, touch, new Set()))).toEqual([c.id]);
  // in the merged worktree the correction does not hold, and the agent entry is still left out
  expect(ids(await selectForTouch(s, s.repoPath, touch, new Set()))).not.toContain(agent.id);
  expect(ids(await selectForBrief(s, old, touch, ['other']))).toEqual([c.id]);
});

// Generous bound: the full suite runs under heavy load on Windows; the intent is "no quadratic arbitration" (1000 × 1000).
test('selection with 1000 matching agent entries and 1000 corrections stays under 3 s', async () => {
  db.exec('BEGIN');
  for (let i = 0; i < 1000; i++) {
    insertEntry(db, mk({ correction: { wrong: `use \`old${i}()\``, right: `use \`new${i}()\`` },
      triggers: { paths: [`zzz${i}/**`], symbols: [], keywords: [] } }), 'user');
    insertEntry(db, mk({ type: 'decision', correction: undefined, title: `a${i}`, body: `uses new${i}()`, decision: { topic: 't', signature: 's', rationale: 'r', owner: 'n1' } }), 'agent');
  }
  db.exec('COMMIT');
  const t0 = Date.now();
  const r = await selectForTouch(s, s.repoPath, touch, new Set());
  await selectForBrief(s, s.repoPath, touch, []);
  expect(r.length).toBe(5);
  expect(Date.now() - t0).toBeLessThan(3000);
});

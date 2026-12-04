import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb, type Db } from '../../src/store/db.js';
import { createNode, createTask } from '../../src/store/repo.js';
import { getEntry, insertEntry, listProposals, listVersions } from '../../src/memory/store.js';
import { entryAction } from '../../src/memory/lifecycle.js';
import { startMemoryRun, type MemoryRun } from '../../src/memory/service.js';
import { renderEntry } from '../../src/memory/render.js';
import type { NodeRecord } from '../../src/core/types.js';

let tmp: string;
let repo: string;
let wt: string;
let db: Db;
let taskId: string;
let run: MemoryRun;
let master: NodeRecord;
let owner: NodeRecord;
let other: NodeRecord;

beforeEach(() => {
  tmp = path.join(os.tmpdir(), `prov ${crypto.randomUUID()}`);
  repo = path.join(tmp, 'repo');
  wt = path.join(tmp, 'master-wt');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  db = openDb(path.join(tmp, 'ga.db'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: repo, mode: 'graph' }).id;
  master = createNode(db, { taskId, parentId: null, role: 'orchestrator', vendor: 'claude', model: null, brief: 'b', cwd: wt, key: 'master' });
  owner = createNode(db, { taskId, parentId: master.id, role: 'worker', vendor: 'claude', model: null, brief: 'b', cwd: repo, key: 'auth' });
  other = createNode(db, { taskId, parentId: master.id, role: 'worker', vendor: 'codex', model: null, brief: 'b', cwd: repo, key: 'ui' });
  run = startMemoryRun({ db, taskId, repoPath: repo, dataDir: path.join(tmp, 'data'), notice: () => {} });
});
afterEach(() => {
  try { db.close(); } catch { /* closed */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const d = { topic: 'login api', signature: 'export function login(email, pw)', body: '', rationale: 'asked by ui' };
const write = (o: Partial<typeof d> = {}) => {
  const r = run.writeProvisional(owner.id, { ...d, ...o });
  if ('error' in r) throw new Error(r.error);
  return r;
};
const src = { nodeId: null, nodeKey: null, cli: null, sessionId: null, userWords: null };

test('writeProvisional stores a provisional decision owned by the owner and refuses secrets', () => {
  const { entry } = write();
  expect(entry).toMatchObject({ type: 'decision', trust: 'provisional', scope: 'graph', taskId, status: 'active' });
  expect(entry.decision).toEqual({ topic: 'login api', signature: d.signature, rationale: 'asked by ui', owner: 'auth' });
  expect(entry.source).toMatchObject({ nodeKey: 'auth', nodeId: owner.id, by: 'agent' });
  const s = run.writeProvisional(owner.id, { ...d, rationale: 'key sk-abcdefghijklmnopqrstuvwxyz0123' });
  expect('error' in s && s.error).toMatch(/secret/);
  expect('error' in run.writeProvisional(owner.id, { ...d, topic: '' })).toBe(true);
  expect('error' in run.writeProvisional(owner.id, { ...d, signature: 'x'.repeat(1001) })).toBe(true);
  expect(getEntry(db, 'd2')).toBeUndefined();
});

test('a provisional decision that conflicts with a user correction is held like any agent entry', () => {
  insertEntry(db, {
    type: 'correction', scope: 'project', taskId: null, title: 'No login', body: '', source: src,
    correction: { wrong: 'use `login()`', right: 'use `signIn()`' },
  }, 'user');
  const r = write();
  expect(r.heldBy).toBe('c1');
  expect(r.entry.status).toBe('needs_recheck');
  expect(listProposals(db, { kind: 'conflict' })).toHaveLength(1);
});

test("only the owner's parent can confirm, only provisional decisions, and only with evidence", async () => {
  const { entry } = write();
  const args = { id: entry.id, evidence: 'checked the code' };
  expect((await run.tools.confirm(other.id, args)).ok).toBe(false);
  expect((await run.tools.confirm(owner.id, args)).ok).toBe(false);
  expect((await run.tools.confirm(master.id, { id: entry.id, evidence: '' })).ok).toBe(false);
  expect((await run.tools.confirm(master.id, { id: entry.id, evidence: 'x'.repeat(2001) })).ok).toBe(false);
  expect((await run.tools.confirm(master.id, { id: 'd99', evidence: 'e' })).ok).toBe(false);
  const agentDecision = insertEntry(db, {
    type: 'decision', scope: 'graph', taskId, title: 't', body: '', source: src,
    decision: { topic: 'a', signature: 'f()', rationale: '', owner: 'auth' },
  }, 'agent');
  expect((await run.tools.confirm(master.id, { id: agentDecision.id, evidence: 'e' })).ok).toBe(false);
  expect(getEntry(db, entry.id)!.trust).toBe('provisional');
});

test('confirming makes it an agent decision and keeps the evidence', async () => {
  const { entry } = write();
  const r = await run.tools.confirm(master.id, { id: entry.id, evidence: 'login exists in src/auth.ts' });
  expect(r.ok).toBe(true);
  const e = getEntry(db, entry.id)!;
  expect(e.trust).toBe('agent');
  expect(e.version).toBe(2);
  expect(e.decision!.rationale).toBe('asked by ui\n\nConfirmed by master: login exists in src/auth.ts');
  expect(e.decision!.owner).toBe('auth');
});

test('confirming validates code refs like memory_write', async () => {
  const { entry } = write();
  fs.writeFileSync(path.join(wt, 'src', 'auth.ts'), 'export function login(email, pw) {}\n');
  expect((await run.tools.confirm(master.id, { id: entry.id, evidence: 'e', codeRefs: [{ file: path.join(tmp, 'x.ts'), symbol: 's' }] })).ok).toBe(false);
  const r = await run.tools.confirm(master.id, { id: entry.id, evidence: 'e', codeRefs: [{ file: 'src/auth.ts', symbol: 'login' }] });
  expect(r.ok).toBe(true);
  const ref = getEntry(db, entry.id)!.codeRefs[0]!;
  expect(ref).toMatchObject({ file: 'src/auth.ts', symbol: 'login' });
  expect(ref.sigHash).toBeTruthy();
});

test("when the owner merges and defines the signature's function, the decision becomes an agent decision with a code ref; otherwise it stays provisional", () => {
  const a = write().entry;
  const b = write({ topic: 'logout api', signature: 'export function logout(token)' }).entry;
  fs.writeFileSync(path.join(wt, 'src', 'auth.ts'), 'export function login(email, pw) {\n  return 1;\n}\n');
  run.childMerged(owner.id, ['src/auth.ts'], ['npm test']);
  const pa = getEntry(db, a.id)!;
  expect(pa.trust).toBe('agent');
  expect(pa.codeRefs[0]).toMatchObject({ file: 'src/auth.ts', symbol: 'login' });
  expect(pa.codeRefs[0]!.sigHash).toBeTruthy();
  expect(pa.decision!.rationale).toContain('Evidence: owner auth passed its done checks (npm test) and defines login in src/auth.ts.');
  expect(getEntry(db, b.id)!.trust).toBe('provisional');
});

test('a merge by another node does not promote', () => {
  const a = write().entry;
  fs.writeFileSync(path.join(wt, 'src', 'auth.ts'), 'export function login(email, pw) {}\n');
  run.childMerged(other.id, ['src/auth.ts'], []);
  expect(getEntry(db, a.id)!.trust).toBe('provisional');
});

test('the user confirms (verified) or rejects (archived) a provisional decision', () => {
  const a = write().entry;
  const b = write({ topic: 'other' }).entry;
  const c = insertEntry(db, { type: 'fact', scope: 'graph', taskId, title: 'f', body: '', source: src }, 'agent');
  const ok = entryAction(db, a.id, { action: 'confirm' }, { repoPath: repo });
  expect(ok.trust).toBe('user_verified');
  const rej = entryAction(db, b.id, { action: 'reject' }, { repoPath: repo });
  expect(rej.status).toBe('archived');
  expect(() => entryAction(db, c.id, { action: 'confirm' }, { repoPath: repo })).toThrow(/provisional/);
  expect(() => entryAction(db, a.id, { action: 'reject' }, { repoPath: repo })).toThrow(/provisional/);
});

test("the owner's own new version is no longer provisional", async () => {
  const { entry } = write();
  const r = await run.tools.write(owner.id, {
    type: 'decision', title: 'login api', body: '', topic: 'login api', signature: 'login(email)', rationale: 'mine', supersedes: entry.id,
  });
  expect(r.ok).toBe(true);
  expect(getEntry(db, entry.id)!.trust).toBe('agent');
  expect(listVersions(db, entry.id)).toHaveLength(2);
});

test('provisional entries say they came from a question between nodes', () => {
  const { entry } = write();
  expect(renderEntry(entry)).toContain('(provisional: from a question between nodes, not confirmed)');
});

const heldCorrection = () => insertEntry(db, {
  type: 'correction', scope: 'project', taskId: null, title: 'No login', body: '', source: src,
  correction: { wrong: 'use `login()`', right: 'use `signIn()`' },
}, 'user');

test('the user cannot confirm a provisional decision held by a conflict; rejecting archives it and closes the proposal', () => {
  heldCorrection();
  const a = write().entry;
  expect(a.status).toBe('needs_recheck');
  expect(() => entryAction(db, a.id, { action: 'confirm' }, { repoPath: repo })).toThrow(/conflicts with user-verified correction c1; resolve the conflict first/);
  expect(getEntry(db, a.id)).toMatchObject({ trust: 'provisional', status: 'needs_recheck' });
  expect(listProposals(db, { kind: 'conflict', status: 'open' })).toHaveLength(1);
  expect(entryAction(db, a.id, { action: 'reject' }, { repoPath: repo }).status).toBe('archived');
  expect(listProposals(db, { kind: 'conflict', status: 'open' })).toHaveLength(0);
  expect(listProposals(db, { kind: 'conflict', status: 'rejected' })).toHaveLength(1);
});

test('a held provisional decision confirmed by the parent (with code refs) stays held and is not injected', async () => {
  heldCorrection();
  const held = write().entry;
  fs.writeFileSync(path.join(wt, 'src', 'auth.ts'), 'export function login(email, pw) {}\n');
  const r = await run.tools.confirm(master.id, { id: held.id, evidence: 'e', codeRefs: [{ file: 'src/auth.ts', symbol: 'login' }] });
  expect(r.ok).toBe(true);
  expect(getEntry(db, held.id)).toMatchObject({ trust: 'agent', status: 'needs_recheck' });
  expect(listProposals(db, { kind: 'conflict', status: 'open' })).toHaveLength(1);
  const ok = write({ topic: 'session helper', signature: 'export function sessionHelper(x)' }).entry; // a sibling that is injected
  const section = await run.startSection({ ...other, cwd: wt }, { text: 'work on sessionHelper in src/auth.ts', relatedKeys: ['auth'] });
  expect(section).toContain(`[${ok.id}]`);
  expect(section).not.toContain(`[${held.id}]`);
});

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createCardService } from '../../src/memory/cards.js';
import {
  applyProposal, endTaskMemory, entryAction, markStale, MemoryValidationError, quarantineNodes, recheckProjectEntries,
} from '../../src/memory/lifecycle.js';
import { signatureHash } from '../../src/memory/match.js';
import { selectForTouch, type MemoryScope } from '../../src/memory/select.js';
import { createProposal, getEntry, insertEntry, listProposals, ProposalClosedError, setStatus, type NewEntry } from '../../src/memory/store.js';
import { openDb, type Db } from '../../src/store/db.js';
import { createNode, createTask } from '../../src/store/repo.js';

let tmp: string;
let db: Db;
let s: MemoryScope;
beforeEach(() => {
  tmp = path.join(os.tmpdir(), `life ${crypto.randomUUID()}`);
  fs.mkdirSync(path.join(tmp, 'wt'), { recursive: true });
  db = openDb(path.join(tmp, 'ga.db'));
  s = { db, taskId: 't1', repoPath: path.join(tmp, 'wt') };
});
afterEach(() => {
  try { db.close(); } catch { /* closed */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const src = { nodeId: null, nodeKey: 'n2', cli: null, sessionId: null, userWords: null };
const graphEntry = (o: Partial<NewEntry> = {}): NewEntry => ({
  type: 'note', scope: 'graph', taskId: 't1', title: 'a note', body: 'b', source: src,
  triggers: { paths: ['src/auth/**'], symbols: [], keywords: [] }, ...o,
});
const graphCorrection = (o: Partial<NewEntry> = {}): NewEntry => graphEntry({
  type: 'correction', title: 'Use newApi', correction: { wrong: 'use `oldApi()`', right: 'use `newApi()`' }, ...o,
});
const touch = { paths: ['src/auth/login.ts'], text: 'edit login' };
const status = (id: string): string => getEntry(db, id)!.status;
const ids = (r: { entry: { id: string } }[]): string[] => r.map((x) => x.entry.id);

test('endTaskMemory archives graph entries and proposes promotion with corrections checked; headless proposes nothing', () => {
  const c = insertEntry(db, graphCorrection(), 'user');
  const n = insertEntry(db, graphEntry(), 'agent');
  const stale = insertEntry(db, graphEntry({ status: 'needs_recheck' }), 'agent');
  const quarantined = insertEntry(db, graphEntry(), 'agent');
  setStatus(db, [quarantined.id], 'quarantined');
  const project = insertEntry(db, graphEntry({ scope: 'project', taskId: null }), 'user');
  const other = insertEntry(db, graphEntry({ taskId: 't2' }), 'agent');

  const p = endTaskMemory(db, 't1', { interactive: true });

  expect(p).toMatchObject({ kind: 'promote', taskId: 't1', status: 'open', detail: { checked: [c.id] } });
  expect([...p!.entryIds].sort()).toEqual([c.id, n.id, stale.id].sort());
  expect([c.id, n.id, stale.id].map(status)).toEqual(['archived', 'archived', 'archived']);
  expect(status(quarantined.id)).toBe('quarantined');
  expect(status(project.id)).toBe('active');
  expect(status(other.id)).toBe('active');

  insertEntry(db, graphEntry({ taskId: 't3' }), 'agent');
  expect(endTaskMemory(db, 't3', { interactive: false })).toBeNull();
  expect(listProposals(db, { taskId: 't3' })).toEqual([]);
  expect(endTaskMemory(db, 't1', { interactive: true })).toBeNull(); // nothing left to promote
});

test('accepting a promotion writes project-scope versions with unchanged trust; unselected entries stay archived', () => {
  const c = insertEntry(db, graphCorrection(), 'user');
  const n = insertEntry(db, graphEntry(), 'agent');
  const m = insertEntry(db, graphEntry({ title: 'other' }), 'agent');
  const p = endTaskMemory(db, 't1', { interactive: true })!;

  expect(() => applyProposal(db, p.id, { action: 'accept', entryIds: ['zz9'] })).toThrow(/zz9/);
  expect(listProposals(db, { status: 'open' })).toHaveLength(1);

  const done = applyProposal(db, p.id, { action: 'accept', entryIds: [c.id, n.id] });

  expect(done.status).toBe('accepted');
  expect(getEntry(db, c.id)).toMatchObject({ scope: 'project', status: 'active', trust: 'user_verified', version: 2 });
  expect(getEntry(db, n.id)).toMatchObject({ scope: 'project', status: 'active', trust: 'agent' });
  expect(getEntry(db, m.id)).toMatchObject({ scope: 'graph', status: 'archived' });
  expect(() => applyProposal(db, p.id, { action: 'accept' })).toThrow(ProposalClosedError);
  expect(() => applyProposal(db, p.id, { action: 'reject' })).toThrow(ProposalClosedError);
});

test('accepting a promotion without entryIds promotes the checked corrections; reject changes no entry', () => {
  const c = insertEntry(db, graphCorrection(), 'user');
  const n = insertEntry(db, graphEntry(), 'agent');
  const p = endTaskMemory(db, 't1', { interactive: true })!;
  applyProposal(db, p.id, { action: 'accept' });
  expect(getEntry(db, c.id)!.scope).toBe('project');
  expect(getEntry(db, n.id)).toMatchObject({ scope: 'graph', status: 'archived' });

  const m = insertEntry(db, graphEntry({ taskId: 't2' }), 'agent');
  const q = endTaskMemory(db, 't2', { interactive: true })!;
  expect(applyProposal(db, q.id, { action: 'reject' }).status).toBe('rejected');
  expect(getEntry(db, m.id)).toMatchObject({ scope: 'graph', status: 'archived' });
});

test("quarantineNodes hides a reverted node's entries from selection and restore brings them back", async () => {
  const a = insertEntry(db, graphCorrection({ source: { ...src, nodeId: 'node-a' } }), 'agent');
  const b = insertEntry(db, graphCorrection({ source: { ...src, nodeId: 'node-b' } }), 'agent');
  expect((await selectForTouch(s, s.repoPath, touch, new Set())).map((x) => x.entry.id).sort()).toEqual([a.id, b.id]);

  expect(quarantineNodes(db, 't1', ['node-a', 'node-x'])).toBe(1);

  expect(status(a.id)).toBe('quarantined');
  expect((await selectForTouch(s, s.repoPath, touch, new Set())).map((x) => x.entry.id)).toEqual([b.id]);
  entryAction(db, a.id, { action: 'restore' }, { repoPath: s.repoPath });
  expect(status(a.id)).toBe('active');
  expect((await selectForTouch(s, s.repoPath, touch, new Set())).map((x) => x.entry.id).sort()).toEqual([a.id, b.id]);
  expect(() => entryAction(db, a.id, { action: 'restore' }, { repoPath: s.repoPath })).toThrow(/cannot be restored/);
});

test('markStale flags only entries whose code refs are in the changed files', () => {
  fs.mkdirSync(path.join(s.repoPath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(s.repoPath, 'src', 'a.ts'), 'export function foo() {}\n');
  fs.writeFileSync(path.join(s.repoPath, 'src', 'b.ts'), 'export function bar() {}\n');
  const hit = insertEntry(db, graphEntry({ codeRefs: [{ file: 'src/a.ts', symbol: 'foo' }] }), 'agent');
  const gone = insertEntry(db, graphEntry({ codeRefs: [{ file: 'src/a.ts', symbol: 'missing' }] }), 'agent');
  const untouched = insertEntry(db, graphEntry({ codeRefs: [{ file: 'src/b.ts', symbol: 'nope' }] }), 'agent');
  const plain = insertEntry(db, graphEntry(), 'agent');
  const quarantined = insertEntry(db, graphEntry({ codeRefs: [{ file: 'src/a.ts', symbol: 'missing' }] }), 'agent');
  setStatus(db, [quarantined.id], 'quarantined');
  const otherTask = insertEntry(db, graphEntry({ taskId: 't2', codeRefs: [{ file: 'src/a.ts', symbol: 'missing' }] }), 'agent');

  const r = markStale(db, 't1', ['src/a.ts'], s.repoPath);

  expect(r).toEqual({ stale: [gone.id], restored: [] });
  expect(status(gone.id)).toBe('needs_recheck');
  for (const e of [hit, untouched, plain, otherTask]) expect(status(e.id)).toBe('active');
  expect(status(quarantined.id)).toBe('quarantined');
});

test('markStale restores a needs_recheck entry whose refs pass in the given worktree', () => {
  fs.mkdirSync(path.join(s.repoPath, 'src'), { recursive: true });
  const e = insertEntry(db, graphEntry({ codeRefs: [{ file: 'src/a.ts', symbol: 'foo' }] }), 'agent');
  expect(markStale(db, 't1', ['src/a.ts'], s.repoPath)).toEqual({ stale: [e.id], restored: [] });
  fs.writeFileSync(path.join(s.repoPath, 'src', 'a.ts'), 'export function foo() {}\n');
  expect(markStale(db, 't1', ['src/other.ts'], s.repoPath)).toEqual({ stale: [], restored: [] });
  expect(status(e.id)).toBe('needs_recheck');
  expect(markStale(db, 't1', ['src/a.ts'], s.repoPath)).toEqual({ stale: [], restored: [e.id] });
  expect(status(e.id)).toBe('active');
});

test('conflict resolutions keep_correction and use_agent; invalidate accept archives the entry', () => {
  const mkConflict = (): { c: string; a: string; id: string } => {
    const c = insertEntry(db, graphCorrection({ scope: 'project', taskId: null }), 'user');
    const a = insertEntry(db, graphEntry({ title: 'uses oldApi' }), 'agent');
    const p = createProposal(db, { kind: 'conflict', taskId: 't1', entryIds: [c.id, a.id], detail: { correctionId: c.id, agentEntryId: a.id } });
    return { c: c.id, a: a.id, id: p.id };
  };
  const one = mkConflict();
  expect(() => applyProposal(db, one.id, { action: 'accept' })).toThrow(/resolution/);
  applyProposal(db, one.id, { action: 'accept', resolution: 'keep_correction' });
  expect([status(one.c), status(one.a)]).toEqual(['active', 'archived']);

  const two = mkConflict();
  applyProposal(db, two.id, { action: 'accept', resolution: 'use_agent' });
  expect([status(two.c), status(two.a)]).toEqual(['archived', 'active']);

  const target = insertEntry(db, graphEntry(), 'agent');
  const inv = createProposal(db, { kind: 'invalidate', taskId: 't1', entryIds: [target.id], detail: { reason: 'wrong' } });
  expect(applyProposal(db, inv.id, { action: 'accept' }).status).toBe('accepted');
  expect(status(target.id)).toBe('archived');

  const merge = createProposal(db, { kind: 'merge', taskId: null, entryIds: [target.id], detail: {} });
  expect(() => applyProposal(db, merge.id, { action: 'accept' })).toThrow(MemoryValidationError); // no merged content
  expect(listProposals(db, { kind: 'merge' })[0]!.status).toBe('open');
});

test('a user edit of an agent entry makes a user_verified version', () => {
  const n = insertEntry(db, graphEntry({ triggers: { paths: ['src/**'], symbols: ['x'], keywords: [] } }), 'agent');
  const e = entryAction(db, n.id, { action: 'edit', fields: { title: 'Better title', keywords: ['login'] } }, { repoPath: s.repoPath });
  expect(e).toMatchObject({ version: 2, trust: 'user_verified', title: 'Better title', triggers: { paths: ['src/**'], symbols: ['x'], keywords: ['login'] } });

  const c = insertEntry(db, graphCorrection(), 'agent');
  expect(entryAction(db, c.id, { action: 'edit', fields: { right: 'use `v2Api()`' } }, { repoPath: s.repoPath }).correction).toEqual({ wrong: 'use `oldApi()`', right: 'use `v2Api()`' });
  expect(() => entryAction(db, n.id, { action: 'edit', fields: { wrong: 'x' } }, { repoPath: s.repoPath })).toThrow(MemoryValidationError);
});

test('entry edits are validated; pin, unpin and archive work', () => {
  const n = insertEntry(db, graphEntry(), 'agent');
  const bad = (fields: object): void => { expect(() => entryAction(db, n.id, { action: 'edit', fields }, { repoPath: s.repoPath })).toThrow(MemoryValidationError); };
  bad({ title: ' ' });
  bad({ title: 'x'.repeat(201) });
  bad({ body: 'x'.repeat(8001) });
  bad({ keywords: Array.from({ length: 21 }, (_, i) => `k${i}`) });
  bad({ paths: ['x'.repeat(301)] });
  bad({ body: 'key sk-abcdefghijklmnopqrstuvwxyz0123' });
  expect(getEntry(db, n.id)!.version).toBe(1);

  entryAction(db, n.id, { action: 'pin' }, { repoPath: s.repoPath });
  expect(getEntry(db, n.id)!.pinned).toBe(true);
  entryAction(db, n.id, { action: 'unpin' }, { repoPath: s.repoPath });
  expect(getEntry(db, n.id)!.pinned).toBe(false);
  entryAction(db, n.id, { action: 'archive' }, { repoPath: s.repoPath });
  expect(status(n.id)).toBe('archived');
});

test('after use_agent, a markStale whose refs pass leaves the correction archived', () => {
  fs.mkdirSync(path.join(s.repoPath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(s.repoPath, 'src', 'a.ts'), 'export function foo() {}\n');
  const c = insertEntry(db, graphCorrection({ scope: 'project', taskId: null, codeRefs: [{ file: 'src/a.ts', symbol: 'foo' }] }), 'user');
  const a = insertEntry(db, graphEntry({ title: 'uses oldApi' }), 'agent');
  const p = createProposal(db, { kind: 'conflict', taskId: 't1', entryIds: [c.id, a.id], detail: { correctionId: c.id, agentEntryId: a.id } });
  applyProposal(db, p.id, { action: 'accept', resolution: 'use_agent' });
  expect(markStale(db, 't1', ['src/a.ts'], s.repoPath)).toEqual({ stale: [], restored: [] });
  expect(status(c.id)).toBe('archived');
});
test("C1: a revert quarantines the node's agent entries but never the user's card-saved correction or a user-edited entry", async () => {
  const taskId = createTask(db, { title: 't', description: 'd', repoPath: s.repoPath, mode: 'graph' }).id;
  const node = createNode(db, { taskId, parentId: null, role: 'worker', vendor: 'claude', model: null, brief: 'b', cwd: s.repoPath, key: 'api', title: 'API' });
  const drafter = async (): Promise<{ text: string; costUsd: number }> =>
    ({ text: JSON.stringify({ isCorrection: true, wrong: 'x', right: 'y', paths: [], symbols: [], keywords: [] }), costUsd: 0 });
  const cards = createCardService({ db, repoPath: s.repoPath, drafter });
  const card = cards.remember({ nodeId: node.id, text: '不是 oldApi()，要用 newApi()', anchorSeq: null });
  await cards.idle();
  const saved = await cards.save(card.id, {
    wrong: 'use `oldApi()`', right: 'use `newApi()`', paths: ['src/auth/**'], symbols: [], keywords: [], scope: 'project',
  }, { taskRunning: true });
  const fromNode = { ...src, nodeId: node.id, nodeKey: 'api' };
  const edited = insertEntry(db, graphEntry({ taskId, source: fromNode }), 'agent');
  entryAction(db, edited.id, { action: 'edit', fields: { title: 'checked by the user' } }, { repoPath: s.repoPath });
  const agentNote = insertEntry(db, graphEntry({ taskId, source: fromNode }), 'agent');
  expect(saved).toMatchObject({ trust: 'user_verified', scope: 'project', taskId, source: { nodeId: node.id } });

  expect(quarantineNodes(db, taskId, [node.id])).toBe(1);

  expect([status(saved.id), status(edited.id), status(agentNote.id)]).toEqual(['active', 'active', 'quarantined']);
});

test('C2: restoring a stale correction re-pins its code refs in the repository and makes it injectable again', async () => {
  // The reviewer's scenario 2: the right side's signature line changes and the correction is demoted; the user restores it.
  fs.mkdirSync(path.join(s.repoPath, 'src', 'auth'), { recursive: true });
  const file = path.join(s.repoPath, 'src', 'auth', 'login.ts');
  const before = 'export function login(email, pw) { return 1; }\n';
  fs.writeFileSync(file, before);
  const c = insertEntry(db, graphCorrection({
    scope: 'project', taskId: null,
    codeRefs: [{ file: 'src/auth/login.ts', symbol: 'login', sigHash: signatureHash(before, 'login')! }, { file: 'src/auth/gone.ts', symbol: 'old', sigHash: 'abc' }],
  }), 'user');
  const after = 'export async function login(email, pw) { return 1; }\n';
  fs.writeFileSync(file, after);
  expect(recheckProjectEntries(db, s.repoPath)).toEqual({ stale: [c.id], restored: [] });
  expect(ids(await selectForTouch(s, s.repoPath, touch, new Set()))).toEqual([]);

  const r = entryAction(db, c.id, { action: 'restore' }, { repoPath: s.repoPath });

  expect(r).toMatchObject({ status: 'active', trust: 'user_verified', version: 2 });
  expect(r.codeRefs).toEqual([{ file: 'src/auth/login.ts', symbol: 'login', sigHash: signatureHash(after, 'login') }]);
  expect(ids(await selectForTouch(s, s.repoPath, touch, new Set()))).toEqual([c.id]);
  expect(recheckProjectEntries(db, s.repoPath)).toEqual({ stale: [], restored: [] });
});

test('C2: a user edit of a stale entry writes a user_verified version with re-pinned refs that is injectable again', async () => {
  fs.mkdirSync(path.join(s.repoPath, 'src', 'auth'), { recursive: true });
  const file = path.join(s.repoPath, 'src', 'auth', 'login.ts');
  fs.writeFileSync(file, 'export function login(email, pw) { return 1; }\n');
  const e = insertEntry(db, graphEntry({
    type: 'decision', title: 'login API', decision: { topic: 'login', signature: 'login(email, pw)', rationale: '', owner: 'n2' },
    codeRefs: [{ file: 'src/auth/login.ts', symbol: 'login', sigHash: signatureHash('export function login(email, pw) { return 1; }\n', 'login')! }],
  }), 'agent');
  fs.writeFileSync(file, 'export function login(email, pw, otp) { return 1; }\n');
  expect(markStale(db, 't1', ['src/auth/login.ts'], s.repoPath)).toEqual({ stale: [e.id], restored: [] });
  expect(ids(await selectForTouch(s, s.repoPath, touch, new Set()))).toEqual([]);

  const r = entryAction(db, e.id, { action: 'edit', fields: { title: 'login takes an otp' } }, { repoPath: s.repoPath });

  expect(r).toMatchObject({ status: 'active', trust: 'user_verified', title: 'login takes an otp' });
  expect(r.codeRefs).toEqual([{ file: 'src/auth/login.ts', symbol: 'login', sigHash: signatureHash('export function login(email, pw, otp) { return 1; }\n', 'login') }]);
  expect(ids(await selectForTouch(s, s.repoPath, touch, new Set()))).toEqual([e.id]);
  // an edit does not revive an archived entry; restore does that
  const archived = insertEntry(db, graphEntry(), 'agent');
  setStatus(db, [archived.id], 'archived');
  expect(entryAction(db, archived.id, { action: 'edit', fields: { title: 'x' } }, { repoPath: s.repoPath }).status).toBe('archived');
});

/** A running task whose master worktree holds `masterCode` in src/auth/login.ts while the repository holds `repoCode`. */
function taskWithWorktree(repoCode: string | null, masterCode: string | null, o: { worktreeGone?: boolean } = {}):
  { taskId: string; masterCwd: string; scope: MemoryScope } {
  const taskId = createTask(db, { title: 't', description: 'd', repoPath: s.repoPath, mode: 'graph' }).id;
  const masterCwd = path.join(tmp, 'master-wt');
  createNode(db, { taskId, parentId: null, role: 'orchestrator', vendor: 'claude', model: null, brief: 'b', cwd: masterCwd, key: 'master', title: 'M' });
  const write = (root: string, code: string | null): void => {
    if (code === null) return;
    fs.mkdirSync(path.join(root, 'src', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'auth', 'login.ts'), code);
  };
  write(s.repoPath, repoCode);
  if (!o.worktreeGone) {
    fs.mkdirSync(masterCwd, { recursive: true });
    write(masterCwd, masterCode);
  }
  return { taskId, masterCwd, scope: { db, taskId, repoPath: s.repoPath } };
}
const oldLogin = 'export function login(email, pw) { return 1; }\n';
const newLogin = 'export function login(email, pw, otp) { return 1; }\n';

test("N1: restoring a stale graph entry of a running task re-pins it against the task's worktree, not the repository", async () => {
  const t = taskWithWorktree(oldLogin, newLogin);
  const e = insertEntry(db, graphCorrection({
    taskId: t.taskId, status: 'needs_recheck',
    codeRefs: [{ file: 'src/auth/login.ts', symbol: 'login', sigHash: 'stale-hash' }],
  }), 'user');

  const r = entryAction(db, e.id, { action: 'restore' }, { repoPath: s.repoPath });

  expect(r.codeRefs).toEqual([{ file: 'src/auth/login.ts', symbol: 'login', sigHash: signatureHash(newLogin, 'login') }]);
  expect(ids(await selectForTouch(t.scope, t.masterCwd, touch, new Set()))).toEqual([e.id]);
});

test("N1: editing a healthy graph entry keeps its code refs, so it keeps reaching the task's nodes", async () => {
  const t = taskWithWorktree(oldLogin, newLogin);
  const ref = { file: 'src/auth/login.ts', symbol: 'login', sigHash: signatureHash(newLogin, 'login')! };
  const e = insertEntry(db, graphEntry({
    type: 'decision', taskId: t.taskId, title: 'login API',
    decision: { topic: 'login', signature: 'login(email, pw, otp)', rationale: '', owner: 'n2' }, codeRefs: [ref],
  }), 'agent');
  expect(ids(await selectForTouch(t.scope, t.masterCwd, touch, new Set()))).toEqual([e.id]);

  const r = entryAction(db, e.id, { action: 'edit', fields: { title: 'login takes an otp' } }, { repoPath: s.repoPath });

  expect(r).toMatchObject({ status: 'active', trust: 'user_verified', version: 2 });
  expect(r.codeRefs).toEqual([ref]);
  expect(ids(await selectForTouch(t.scope, t.masterCwd, touch, new Set()))).toEqual([e.id]);
});

test('N1: a code ref of a file that exists only in the task keeps its pin when the stale entry is restored', () => {
  const t = taskWithWorktree(null, newLogin);
  const e = insertEntry(db, graphEntry({
    taskId: t.taskId, status: 'needs_recheck', codeRefs: [{ file: 'src/auth/login.ts', symbol: 'login', sigHash: 'stale-hash' }],
  }), 'agent');
  expect(entryAction(db, e.id, { action: 'restore' }, { repoPath: s.repoPath }).codeRefs)
    .toEqual([{ file: 'src/auth/login.ts', symbol: 'login', sigHash: signatureHash(newLogin, 'login') }]);
});

test("N1: a graph entry whose task worktree is gone is re-pinned against the repository", () => {
  const t = taskWithWorktree(oldLogin, newLogin, { worktreeGone: true });
  const e = insertEntry(db, graphEntry({
    taskId: t.taskId, status: 'needs_recheck', codeRefs: [{ file: 'src/auth/login.ts', symbol: 'login', sigHash: 'stale-hash' }],
  }), 'agent');
  expect(entryAction(db, e.id, { action: 'restore' }, { repoPath: s.repoPath }).codeRefs)
    .toEqual([{ file: 'src/auth/login.ts', symbol: 'login', sigHash: signatureHash(oldLogin, 'login') }]);
});

test("I2: markStale after an internal merge changes only this task's graph entries; project entries are left alone", () => {
  fs.mkdirSync(path.join(s.repoPath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(s.repoPath, 'src', 'a.ts'), 'export function foo() {}\n');
  const project = insertEntry(db, graphEntry({ scope: 'project', taskId: null, codeRefs: [{ file: 'src/a.ts', symbol: 'missing' }] }), 'user');
  const projectStale = insertEntry(db, graphEntry({ scope: 'project', taskId: null, status: 'needs_recheck', codeRefs: [{ file: 'src/a.ts', symbol: 'foo' }] }), 'agent');
  const mine = insertEntry(db, graphEntry({ codeRefs: [{ file: 'src/a.ts', symbol: 'missing' }] }), 'agent');
  expect(markStale(db, 't1', ['src/a.ts'], s.repoPath)).toEqual({ stale: [mine.id], restored: [] });
  expect([status(project.id), status(projectStale.id)]).toEqual(['active', 'needs_recheck']);
});

test('I2: recheckProjectEntries demotes and restores project entries against the repository and leaves graph entries alone', () => {
  fs.mkdirSync(path.join(s.repoPath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(s.repoPath, 'src', 'a.ts'), 'export function foo() {}\n');
  const ok = insertEntry(db, graphEntry({ scope: 'project', taskId: null, codeRefs: [{ file: 'src/a.ts', symbol: 'foo' }] }), 'user');
  const broken = insertEntry(db, graphEntry({ scope: 'project', taskId: null, codeRefs: [{ file: 'src/a.ts', symbol: 'bar' }] }), 'user');
  const back = insertEntry(db, graphEntry({ scope: 'project', taskId: null, status: 'needs_recheck', codeRefs: [{ file: 'src/a.ts', symbol: 'foo' }] }), 'agent');
  const plain = insertEntry(db, graphEntry({ scope: 'project', taskId: null }), 'agent');
  const archived = insertEntry(db, graphEntry({ scope: 'project', taskId: null, codeRefs: [{ file: 'src/a.ts', symbol: 'bar' }] }), 'agent');
  setStatus(db, [archived.id], 'archived');
  const graph = insertEntry(db, graphEntry({ codeRefs: [{ file: 'src/a.ts', symbol: 'bar' }] }), 'agent');

  expect(recheckProjectEntries(db, s.repoPath)).toEqual({ stale: [broken.id], restored: [back.id] });

  expect([ok, broken, back, plain, archived, graph].map((e) => status(e.id)))
    .toEqual(['active', 'needs_recheck', 'active', 'active', 'archived', 'active']);
});

test('promote accept skips members that were superseded or quarantined meanwhile and promotes the rest', () => {
  const a = insertEntry(db, graphEntry(), 'agent');
  const b = insertEntry(db, graphEntry(), 'agent');
  const c = insertEntry(db, graphEntry(), 'agent');
  const p = createProposal(db, { kind: 'promote', taskId: 't1', entryIds: [a.id, b.id, c.id], detail: { checked: [] } });
  setStatus(db, [a.id], 'superseded');
  setStatus(db, [b.id], 'quarantined');
  expect(applyProposal(db, p.id, { action: 'accept', entryIds: [a.id, b.id, c.id] }).status).toBe('accepted');
  expect([status(a.id), status(b.id), status(c.id)]).toEqual(['superseded', 'quarantined', 'active']);
  expect([getEntry(db, a.id)!.scope, getEntry(db, c.id)!.scope]).toEqual(['graph', 'project']);
});

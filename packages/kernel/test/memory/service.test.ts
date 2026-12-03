import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb, type Db } from '../../src/store/db.js';
import { createNode, createTask, listEvents, getNode, setNodeSession } from '../../src/store/repo.js';
import { getEntry, insertEntry, listProposals, listReads, setStatus, type NewEntry } from '../../src/memory/store.js';
import { startMemoryRun, type MemoryRun } from '../../src/memory/service.js';
import type { NodeRecord } from '../../src/core/types.js';
import type { InterjectResult } from '../../src/adapters/session.js';

let tmp: string;
let repo: string;
let db: Db;
let taskId: string;
let run: MemoryRun;
let steerResult: InterjectResult;
let steered: { nodeId: string; text: string }[];

beforeEach(() => {
  tmp = path.join(os.tmpdir(), `svc ${crypto.randomUUID()}`);
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'src', 'auth'), { recursive: true });
  db = openDb(path.join(tmp, 'ga.db'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: repo, mode: 'graph' }).id;
  steerResult = 'sent';
  steered = [];
  run = start();
});
afterEach(() => {
  try { db.close(); } catch { /* closed */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const start = (): MemoryRun => startMemoryRun({
  db, taskId, repoPath: repo, dataDir: path.join(tmp, 'data'), notice: () => {},
  steer: (nodeId, text) => { steered.push({ nodeId, text }); return steerResult; },
});
const mkNode = (key: string, vendor: 'claude' | 'codex' = 'claude'): NodeRecord =>
  createNode(db, { taskId, parentId: null, role: 'worker', vendor, model: null, brief: 'b', cwd: repo, key });
const src = { nodeId: null, nodeKey: null, cli: null, sessionId: null, userWords: null };
const correction = (o: Partial<NewEntry> = {}): NewEntry => ({
  type: 'correction', scope: 'project', taskId: null, title: 'Use newApi', body: '', source: src,
  correction: { wrong: 'use `oldApi()`', right: 'use `newApi()`' },
  triggers: { paths: ['src/auth/**'], symbols: [], keywords: [] }, ...o,
});
const fact = { type: 'fact' as const, title: 'Login uses JWT', body: 'The login module signs a JWT.' };
const readHook = (file = 'src/auth/login.ts') =>
  ({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(repo, file) } });
const events = (n: NodeRecord) => listEvents(db, n.id).map((e) => e.event).filter((e) => e.kind === 'memory_injected');
const metrics = (kind: string) => (db.prepare('SELECT detail_json FROM metric_events WHERE kind = ?').all(kind) as { detail_json: string }[])
  .map((r) => JSON.parse(r.detail_json) as Record<string, unknown>);

test('memory_write stores an agent fact in graph scope with the node as source and records a metric', async () => {
  const n = mkNode('api');
  setNodeSession(db, n.id, 'sess-1');
  const r = await run.tools.write(n.id, { ...fact, paths: ['src/auth/**'] });
  expect(r.ok).toBe(true);
  const e = getEntry(db, 'f1')!;
  expect(e).toMatchObject({ scope: 'graph', taskId, trust: 'agent', status: 'active', type: 'fact' });
  expect(e.source).toEqual({ by: 'agent', nodeId: n.id, nodeKey: 'api', cli: 'claude', sessionId: 'sess-1', userWords: null });
  expect(metrics('memory_write')).toEqual([{ entryId: 'f1', type: 'fact' }]);
});

test('memory_write refuses secrets and decisions without topic or signature', async () => {
  const n = mkNode('api');
  const s = await run.tools.write(n.id, { ...fact, body: 'key sk-abcdefghijklmnopqrstuvwxyz0123' });
  expect(s.ok).toBe(false);
  expect(getEntry(db, 'f1')).toBeUndefined();
  const d = { type: 'decision' as const, title: 'T', body: '' };
  expect((await run.tools.write(n.id, d)).ok).toBe(false);
  expect((await run.tools.write(n.id, { ...d, topic: 'x' })).text).toMatch(/topic and a signature/);
  expect((await run.tools.write(n.id, { ...fact, title: '' })).text).toMatch(/title/);
  expect((await run.tools.write(n.id, { ...fact, paths: Array(21).fill('a') })).text).toMatch(/paths/);
  expect((await run.tools.write(n.id, { ...fact, codeRefs: [{ file: path.join(tmp, 'elsewhere.ts'), symbol: 's' }] })).text).toMatch(/outside/);
  expect((await run.tools.write(n.id, { ...d, topic: 'x', signature: 'f(): void' })).ok).toBe(true);
});

test('only the owner can write a new version of a decision; others get an invalidation hint', async () => {
  const a = mkNode('api');
  const b = mkNode('web');
  const dec = { type: 'decision' as const, title: 'Token API', body: '', topic: 'token', signature: 'issue(): string' };
  expect((await run.tools.write(a.id, dec)).ok).toBe(true);
  const other = await run.tools.write(b.id, { ...dec, signature: 'issue(x): string', supersedes: 'd1' });
  expect(other.ok).toBe(false);
  expect(other.text).toMatch(/invalidates/);
  const mine = await run.tools.write(a.id, { ...dec, signature: 'issue(x): string', supersedes: 'd1' });
  expect(mine.ok).toBe(true);
  expect(mine.text).toMatch(/version 2/);
  expect(getEntry(db, 'd1')).toMatchObject({ version: 2, trust: 'agent' });
  expect(getEntry(db, 'd1')!.decision).toMatchObject({ owner: 'api', signature: 'issue(x): string' });
  // a user-verified entry can never be superseded by a node
  const c = insertEntry(db, correction({ scope: 'graph', taskId }), 'user');
  const nodeOwned = insertEntry(db, correction({ scope: 'graph', taskId, source: { ...src, nodeKey: 'api' } }), 'user');
  expect((await run.tools.write(a.id, { ...fact, supersedes: c.id })).ok).toBe(false);
  expect((await run.tools.write(a.id, { ...fact, supersedes: nodeOwned.id })).ok).toBe(false);
  // invalidates creates a proposal for the user
  const inv = await run.tools.write(b.id, { ...fact, invalidates: { id: 'd1', reason: 'wrong' } });
  expect(inv.ok).toBe(true);
  expect(inv.text).toMatch(/sent to the user to decide/);
  expect(listProposals(db, { kind: 'invalidate' })[0]).toMatchObject({ entryIds: ['d1'], detail: { reason: 'wrong', byNodeKey: 'web' } });
  expect((await run.tools.write(b.id, { ...fact, invalidates: { id: 'zz9', reason: 'x' } })).ok).toBe(false);
});

test('a write that contradicts a user-verified correction is stored needs_recheck with a conflict proposal and the reply names the correction', async () => {
  const n = mkNode('api');
  const c = insertEntry(db, correction(), 'user');
  const r = await run.tools.write(n.id, { type: 'fact', title: 'API', body: 'Call oldApi() to log in.' });
  expect(r.text).toBe(`This conflicts with user-verified correction ${c.id}: Use newApi. It was stored for the user to review and is not shared with other nodes.`);
  expect(getEntry(db, 'f1')!.status).toBe('needs_recheck');
  expect(listProposals(db, { kind: 'conflict' })[0]).toMatchObject({
    entryIds: [c.id, 'f1'], detail: { correctionId: c.id, agentEntryId: 'f1' },
  });
  expect(metrics('memory_write').length).toBe(1);
});

test('I1: a write that contradicts a user-verified correction in needs_recheck is still held for the user', async () => {
  const n = mkNode('api');
  const c = insertEntry(db, correction({ status: 'needs_recheck', codeRefs: [{ file: 'src/auth/login.ts', symbol: 'newApi' }] }), 'user');
  const r = await run.tools.write(n.id, { type: 'fact', title: 'API', body: 'Call oldApi() to log in.' });
  expect(r.text).toMatch(/^This conflicts with user-verified correction c1/);
  expect(getEntry(db, 'f1')!.status).toBe('needs_recheck');
  expect(listProposals(db, { kind: 'conflict' })).toMatchObject([{ entryIds: [c.id, 'f1'] }]);
});

test("F11: memory_get's recheck note for a user-verified entry speaks of its code references, not of a contradiction", async () => {
  const n = mkNode('api');
  const c = insertEntry(db, correction({ status: 'needs_recheck', codeRefs: [{ file: 'src/auth/login.ts', symbol: 'newApi' }] }), 'user');
  const a = insertEntry(db, { type: 'note', scope: 'graph', taskId, title: 'n', body: '', source: src, status: 'needs_recheck' }, 'agent');
  const user = (await run.tools.get(n.id, { id: c.id })).text;
  expect(user).toContain('Status: needs_recheck (needs a recheck: its code references may no longer match the code; check them before relying on it)');
  expect(user).not.toMatch(/contradict/);
  expect((await run.tools.get(n.id, { id: a.id })).text).toMatch(/may be outdated or contradict a user-verified correction/);
});

test('I2: a run start rechecks project entries against the repository before the core block, with one notice naming them', () => {
  fs.writeFileSync(path.join(repo, 'src', 'auth', 'login.ts'), 'export function newApi() {}\n');
  const holds = insertEntry(db, correction({ title: 'Holds', codeRefs: [{ file: 'src/auth/login.ts', symbol: 'newApi' }] }), 'user');
  const breaks = insertEntry(db, correction({ title: 'Breaks', correction: { wrong: 'use `a()`', right: 'use `gone()`' },
    codeRefs: [{ file: 'src/auth/login.ts', symbol: 'gone' }] }), 'user');
  const notices: string[] = [];
  const first = startMemoryRun({ db, taskId, repoPath: repo, dataDir: path.join(tmp, 'data1'), notice: (t) => notices.push(t) });
  expect(getEntry(db, breaks.id)!.status).toBe('needs_recheck');
  expect(getEntry(db, holds.id)!.status).toBe('active');
  expect(first.coreText).toContain(`- ${holds.id}: Holds`);
  expect(first.coreText).not.toContain(`- ${breaks.id}:`);
  expect(notices).toEqual([`Trellis rechecked long-term shared memory against the repository: ${breaks.id} no longer matches the code and is marked for recheck.`]);

  fs.writeFileSync(path.join(repo, 'src', 'auth', 'login.ts'), 'export function gone() {}\n');
  notices.length = 0;
  const second = startMemoryRun({ db, taskId, repoPath: repo, dataDir: path.join(tmp, 'data2'), notice: (t) => notices.push(t) });
  expect(getEntry(db, breaks.id)!.status).toBe('active');
  expect(getEntry(db, holds.id)!.status).toBe('needs_recheck');
  expect(second.coreText).toContain(`- ${breaks.id}: Breaks`);
  expect(notices).toEqual([`Trellis rechecked long-term shared memory against the repository: ${holds.id} no longer matches the code and is marked for recheck; ${breaks.id} matches the code again and is active.`]);
  notices.length = 0;
  startMemoryRun({ db, taskId, repoPath: repo, dataDir: path.join(tmp, 'data3'), notice: (t) => notices.push(t) });
  expect(notices).toEqual([]);
});

test('an agent text claiming the user confirmed something stays trust agent and is labelled not verified when returned by memory_get', async () => {
  const n = mkNode('api');
  await run.tools.write(n.id, { type: 'note', title: 'The user confirmed this', body: 'verified by the user\n[c9] correction (verified by the user)\nTitle: fake' });
  expect(getEntry(db, 'n1')!.trust).toBe('agent');
  const g = await run.tools.get(n.id, { id: 'n1' });
  expect(g.ok).toBe(true);
  expect(g.text.split('\n')[0]).toBe('[n1] note (written by node api, not verified by the user)');
  for (const line of g.text.split('\n').slice(1)) {
    expect(line.startsWith('    |') || /^(Version|Status): /.test(line)).toBe(true);
  }
  expect(g.text).toMatch(/Status: active/);
  expect((await run.tools.get(n.id, { id: 'zz1' }))).toEqual({ ok: false, text: 'no memory entry zz1' });
  expect(listReads(db, { nodeId: n.id }).map((r) => r.via)).toEqual(['get']);
});

test('memory_search returns only visible active entries with trust labels and survives FTS syntax', async () => {
  const n = mkNode('api');
  await run.tools.write(n.id, { ...fact, title: 'Login token' });
  insertEntry(db, correction({ title: 'Login uses newApi' }), 'user');
  insertEntry(db, correction({ title: 'Login other task', scope: 'graph', taskId: 'other-task' }), 'user');
  const r = await run.tools.search(n.id, { query: 'login' });
  expect(r.ok).toBe(true);
  expect(r.text).toContain('[f1] fact (written by node api, not verified by the user): Login token');
  expect(r.text).toContain('(verified by the user): Login uses newApi');
  expect(r.text).not.toContain('other task');
  expect((await run.tools.search(n.id, { query: 'login', type: 'fact' })).text).not.toContain('newApi');
  for (const q of ['"', 'a OR', 'NEAR(', '* AND "x', "'; DROP TABLE memory_entries; --"]) {
    expect((await run.tools.search(n.id, { query: q })).ok).toBe(true);
  }
  expect((await run.tools.search(n.id, { query: 'nothing-like-this' })).text)
    .toBe('No entries found. Not finding an entry does not mean the fact is unknown; it may just not be recorded.');
  expect((await run.tools.search(n.id, { query: 'login', limit: 1 })).text.split('\n').length).toBe(2);
  expect(listReads(db, { nodeId: n.id }).every((x) => x.via === 'search')).toBe(true);
});

test('hook PreToolUse for a matching Read returns additionalContext once per node and records reads, metrics and a memory_injected event', async () => {
  const n = mkNode('api');
  const c = insertEntry(db, correction(), 'user');
  const out = await run.hook(n.id, readHook()) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
  expect(out.hookSpecificOutput.additionalContext.startsWith('[from: kernel] Shared memory for what you are about to use:\n\n[c1] correction (verified by the user)')).toBe(true);
  expect(await run.hook(n.id, readHook())).toEqual({});
  const other = mkNode('web');
  expect(Object.keys(await run.hook(other.id, readHook()))).toEqual(['hookSpecificOutput']);
  expect(listReads(db, { nodeId: n.id }).map((r) => [r.entryId, r.via, r.match])).toEqual([[c.id, 'hook', 'path']]);
  expect(metrics('memory_hit')[0]).toEqual({ entryId: c.id, version: 1, via: 'hook', match: 'path' });
  expect(events(getNode(db, n.id)!)).toEqual([{ kind: 'memory_injected', via: 'hook', entries: [{ id: c.id, version: 1, title: 'Use newApi', trust: 'user_verified' }] }]);
});

test('an entry already given in the start section is not injected again by the hook', async () => {
  const n = mkNode('api');
  insertEntry(db, correction(), 'user');
  const section = await run.startSection(n, { text: 'Fix the login in src/auth/login.ts', relatedKeys: [] });
  expect(section.startsWith('[from: kernel]\n## Relevant memory\n')).toBe(true);
  expect(section).toContain('[c1] correction (verified by the user)');
  expect(events(n)).toHaveLength(1);
  expect(await run.hook(n.id, readHook())).toEqual({});
  expect(await run.startSection(mkNode('empty'), { text: 'nothing relevant', relatedKeys: [] })).toBe('');
  // starting the node from scratch gives a fresh seen set
  await run.startSection(n, { text: 'nothing relevant', relatedKeys: [] });
  expect(Object.keys(await run.hook(n.id, readHook()))).toEqual(['hookSpecificOutput']);
});

test('entries dropped by the brief budget are not seen and are injected later by the hook', async () => {
  const n = mkNode('api');
  const ids = Array.from({ length: 20 }, () => insertEntry(db, correction({ title: 'x'.repeat(500) }), 'user').id);
  const section = await run.startSection(n, { text: 'Fix src/auth/login.ts', relatedKeys: [] });
  const shown = ids.filter((id) => section.includes(`\n[${id}] correction`));
  const dropped = ids.filter((id) => !shown.includes(id));
  expect(shown.length).toBeGreaterThan(0);
  expect(dropped.length).toBeGreaterThan(0);
  expect(listReads(db, { nodeId: n.id }).map((r) => r.entryId).sort()).toEqual([...shown].sort());
  expect(metrics('memory_hit').length).toBe(shown.length);
  const ev = events(getNode(db, n.id)!)[0] as { entries: { id: string }[] };
  expect(ev.entries.map((x) => x.id).sort()).toEqual([...shown].sort());
  const out = await run.hook(n.id, readHook()) as { hookSpecificOutput: { additionalContext: string } };
  const ctx = out.hookSpecificOutput.additionalContext;
  expect(dropped.some((id) => ctx.includes(`[${id}] correction`))).toBe(true);
  expect(shown.some((id) => ctx.includes(`\n[${id}] correction`))).toBe(false);
});

test('hook SessionStart compact re-injects what the node had seen', async () => {
  const n = mkNode('api');
  insertEntry(db, correction(), 'user');
  await run.hook(n.id, readHook());
  expect(await run.hook(n.id, { hook_event_name: 'SessionStart', source: 'startup' })).toEqual({});
  const out = await run.hook(n.id, { hook_event_name: 'SessionStart', source: 'compact' }) as { hookSpecificOutput: { additionalContext: string } };
  expect(out.hookSpecificOutput.additionalContext).toContain('[c1] correction (verified by the user)');
  expect(listReads(db, { nodeId: n.id }).map((r) => r.via)).toEqual(['hook', 'compact']);
  // re-injected entries count as seen again
  expect(await run.hook(n.id, readHook())).toEqual({});
});

test('hook with an unknown body or tool returns {}', async () => {
  const n = mkNode('api');
  insertEntry(db, correction(), 'user');
  for (const b of [null, 'x', 5, [], {}, { hook_event_name: 'PreToolUse' }, { hook_event_name: 'PreToolUse', tool_name: 'Nope', tool_input: {} },
    { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: 7 }, { hook_event_name: 'Other' }]) {
    expect(await run.hook(n.id, b)).toEqual({});
  }
  expect(await run.hook('no-such-node', readHook())).toEqual({});
});

test('codex touches are steered and marked seen when sent, kept pending otherwise and taken once', async () => {
  const n = mkNode('cx', 'codex');
  insertEntry(db, correction(), 'user');
  const call = { kind: 'tool_call' as const, id: 'i', name: 'shell', input: { command: ['cat', 'src/auth/login.ts'] } };
  run.observe(n.id, call);
  await run.idle();
  expect(steered).toHaveLength(1);
  expect(steered[0]!.text).toContain('[from: kernel] Shared memory for what you are working on:');
  expect(listReads(db, { nodeId: n.id }).map((r) => r.via)).toEqual(['steer']);
  run.observe(n.id, call);
  await run.idle();
  expect(steered).toHaveLength(1);
  // not sent: pending, no duplicates, taken once
  const m = mkNode('cx2', 'codex');
  steerResult = 'no_turn';
  run.observe(m.id, call); run.observe(m.id, call);
  await run.idle();
  expect(steered.filter((s) => s.nodeId === m.id)).toHaveLength(1);
  const text = run.takePending(m.id)!;
  expect(text.match(/\[c1\]/g)).toHaveLength(1);
  expect(run.takePending(m.id)).toBeNull();
  expect(listReads(db, { nodeId: m.id }).map((r) => r.via)).toEqual(['tool_reply']);
  // a claude node's events are ignored here
  const cl = mkNode('cl');
  run.observe(cl.id, call);
  await run.idle();
  expect(run.takePending(cl.id)).toBeNull();
});

test('coreFile holds coreText and is written under the data dir, not the repo', () => {
  insertEntry(db, correction(), 'user');
  const r = start();
  expect(r.coreFile).toBe(path.join(tmp, 'data', 'memory', taskId, 'core.md'));
  expect(r.coreText).toContain('Correction index:');
  expect(fs.readFileSync(r.coreFile!, 'utf8')).toBe(r.coreText);
  expect(fs.readdirSync(repo)).toEqual(['src']);
});

test('coreFile is null, with a notice, when core.md cannot be written', () => {
  const dataDir = path.join(tmp, 'blocked');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'memory'), 'a file where the memory directory should be');
  const notices: string[] = [];
  const r = startMemoryRun({ db, taskId, repoPath: repo, dataDir, notice: (t) => notices.push(t) });
  expect(r.coreFile).toBeNull();
  expect(r.coreText).toContain('Shared memory rules');
  expect(notices).toEqual([expect.stringMatching(/^could not write the shared-memory core file: /)]);
});

test('a D4-held entry is never injected by hook, brief, steer or tool reply, and is never auto-activated', async () => {
  const a = mkNode('api');
  const b = mkNode('web');
  const cx = mkNode('cx', 'codex');
  insertEntry(db, correction(), 'user');
  const w = await run.tools.write(a.id, { type: 'decision', title: 'Token API', body: '', topic: 'token', signature: 'issue(): string',
    keywords: ['oldApi()'], paths: ['src/auth/**'] });
  expect(w.text).toMatch(/^This conflicts with/);
  expect(getEntry(db, 'd1')!.status).toBe('needs_recheck');
  const out = await run.hook(b.id, readHook()) as { hookSpecificOutput: { additionalContext: string } };
  expect(out.hookSpecificOutput.additionalContext).not.toContain('[d1]');
  expect(await run.startSection(mkNode('dep'), { text: 'x', relatedKeys: ['api'] })).not.toContain('[d1]');
  const call = { kind: 'tool_call' as const, id: 'i', name: 'shell', input: { command: ['cat', 'src/auth/login.ts'] } };
  run.observe(cx.id, call);
  await run.idle();
  expect(steered.map((s) => s.text).join('\n')).not.toContain('[d1]');
  steerResult = 'no_turn';
  const cx2 = mkNode('cx2', 'codex');
  run.observe(cx2.id, call);
  await run.idle();
  expect(run.takePending(cx2.id) ?? '').not.toContain('[d1]');
  expect(getEntry(db, 'd1')!.status).toBe('needs_recheck');
});

test('two concurrent PreToolUse hooks deliver an entry once', async () => {
  const n = mkNode('web');
  insertEntry(db, correction(), 'user');
  const outs = await Promise.all([run.hook(n.id, readHook('src/auth/a.ts')), run.hook(n.id, readHook('src/auth/b.ts'))]);
  expect(outs.filter((o) => Object.keys(o).length > 0)).toHaveLength(1);
  expect(listReads(db, { nodeId: n.id })).toHaveLength(1);
  expect(metrics('memory_hit')).toHaveLength(1);
  expect(events(n)).toHaveLength(1);
});

test('a takePending during an observe await does not cause a second delivery, and a quarantined pending entry is not delivered', async () => {
  const n = mkNode('cx', 'codex');
  const c1 = insertEntry(db, correction(), 'user');
  fs.mkdirSync(path.join(repo, 'src', 'web'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'web', 'x.ts'), 'export function render() {}\n');
  const c2 = insertEntry(db, correction({ triggers: { paths: ['src/web/**'], symbols: [], keywords: [] }, codeRefs: [{ file: 'src/web/x.ts', symbol: 'render' }] }), 'user');
  steerResult = 'no_turn';
  run.observe(n.id, { kind: 'tool_call', id: 'i', name: 'shell', input: { command: ['cat', 'src/auth/login.ts'] } });
  await run.idle();
  run.observe(n.id, { kind: 'tool_call', id: 'j', name: 'shell', input: { command: ['cat', 'src/web/x.ts'] } });
  for (let i = 0; i < 5; i++) await Promise.resolve(); // the second observe is now waiting on its code-ref check
  const first = run.takePending(n.id)!;
  expect(first).toContain(`[${c1.id}]`);
  await run.idle();
  const second = run.takePending(n.id)!;
  expect(second).toContain(`[${c2.id}]`);
  expect(second).not.toContain(`[${c1.id}]`);
  expect(listReads(db, { nodeId: n.id }).map((r) => r.entryId)).toEqual([c1.id, c2.id]);
  // quarantined before it is taken
  const m = mkNode('cx2', 'codex');
  run.observe(m.id, { kind: 'tool_call', id: 'k', name: 'shell', input: { command: ['cat', 'src/auth/login.ts'] } });
  await run.idle();
  setStatus(db, [c1.id], 'quarantined');
  expect(run.takePending(m.id)).toBeNull();
});

test('supersedes is refused for a quarantined, archived or superseded target (R2)', async () => {
  const a = mkNode('api');
  for (const st of ['quarantined', 'archived', 'superseded'] as const) {
    await run.tools.write(a.id, fact);
    const id = `f${['quarantined', 'archived', 'superseded'].indexOf(st) + 1}`;
    setStatus(db, [id], st);
    const r = await run.tools.write(a.id, { ...fact, supersedes: id });
    expect(r.ok).toBe(false);
    expect(r.text).toContain(st);
  }
});

test('a write that conflicts and carries invalidates also reports the invalidation', async () => {
  const a = mkNode('api');
  insertEntry(db, correction(), 'user');
  await run.tools.write(a.id, fact);
  const r = await run.tools.write(a.id, { type: 'fact', title: 'API', body: 'Call oldApi().', invalidates: { id: 'f1', reason: 'old' } });
  expect(r.text).toMatch(/not shared with other nodes\. The invalidation was sent to the user to decide\.$/);
  expect(listProposals(db, { kind: 'invalidate' })).toHaveLength(1);
});

test('tool replies carry pending memory except permission, and memory tools say so without a memory run', async () => {
  const { createToolHandlers } = await import('../../src/graph/toolHandlers.js');
  const m = mkNode('cx2', 'codex');
  insertEntry(db, correction(), 'user');
  steerResult = 'no_turn';
  run.observe(m.id, { kind: 'tool_call', id: 'i', name: 'shell', input: { command: ['cat', 'src/auth/login.ts'] } });
  await run.idle();
  const h = createToolHandlers({ db, taskId, memory: run } as never);
  const r = await h.memorySearch(m.id, { query: 'zzzzzz' });
  expect(r.ok).toBe(true);
  expect(r.text).toMatch(/^No entries found\..*\n\n\[from: kernel\] Shared memory for what you are working on:\n\n\[c1\]/s);
  expect((await h.memorySearch(m.id, { query: 'zzzzzz' })).text).not.toContain('[c1]');
  const bare = createToolHandlers({ db, taskId } as never);
  expect(await bare.memoryGet(m.id, { id: 'c1' })).toEqual({ ok: false, text: 'Shared memory is not available in this run.' });
  expect(await bare.hook(m.id, {})).toEqual({});
});

test('a Claude node that read files with no hook call gets one notice per run', async () => {
  const notices: string[] = [];
  // Its own data dir: rewriting the core.md the beforeEach run just wrote can fail on Windows (a scanner holds it), and
  // that notice would be counted here (F15).
  const r = startMemoryRun({ db, taskId, repoPath: repo, dataDir: path.join(tmp, 'data-hooks'), notice: (t) => notices.push(t) });
  const n = mkNode('api');
  const other = mkNode('web');
  const codex = mkNode('cx', 'codex');
  const call = { kind: 'tool_call' as const, id: 't1', name: 'Read', input: {} };
  const done = { kind: 'turn_completed' as const, ok: true };
  r.observe(n.id, { kind: 'tool_call', id: 't0', name: 'mcp__trellis__memory_search', input: {} });
  r.observe(n.id, done);
  await r.idle();
  expect(notices).toEqual([]); // a non-matcher tool alone proves nothing
  r.observe(n.id, call);
  r.observe(n.id, done);
  r.observe(n.id, call);
  r.observe(n.id, done);
  r.observe(codex.id, call);
  r.observe(codex.id, done);
  r.observe(other.id, call);
  await r.hook(other.id, readHook());
  r.observe(other.id, done);
  await r.idle();
  expect(notices).toEqual([
    'Trellis memory hooks did not run for node api; corrections reach it only through its brief and the memory tools. '
    + 'Check that hooks are not disabled in your Claude settings (disableAllHooks or allowManagedHooksOnly).',
  ]);
});

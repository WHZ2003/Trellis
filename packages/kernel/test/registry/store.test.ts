import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { NODE_STATUSES, type NodeRecord, type NodeStatus } from '../../src/core/types.js';
import { createNode, createTask } from '../../src/store/repo.js';
import { openDb, type Db } from '../../src/store/db.js';
import {
  LEASE_MS, a2aState, beat, buildCard, getCard, grantLeases, liveLeases, lineage, listOverlaps, lookup, putCard, releaseLeases,
  statusRecord,
} from '../../src/registry/store.js';
import type { Owns } from '../../src/registry/types.js';

let db: Db;
let dir: string;
let taskId: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis-reg-'));
  db = openDb(path.join(dir, 'x.db'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: dir, mode: 'graph' }).id;
});
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const T0 = Date.parse('2026-12-03T10:00:00.000Z');
const role = { name: 'general-engineer', title: '通用工程师', description: 'Implements work.' };

function mk(key: string, owns: Owns | undefined, extra: Record<string, unknown> = {}): NodeRecord {
  const n = createNode(db, { taskId, parentId: null, role: 'general-engineer', vendor: 'claude', model: 'opus', brief: 'b',
    cwd: dir, key, title: `Title ${key}`, ...(owns ? { owns } : {}), ...extra } as never);
  return n;
}
const run = (n: NodeRecord): NodeRecord => { db.prepare("UPDATE nodes SET status = 'running' WHERE id = ?").run(n.id); return { ...n, status: 'running' }; };

test('createNode without owns defaults to empty ownership and round-trips owns', () => {
  expect(mk('a', undefined).owns).toEqual({ paths: [], interfaces: [] });
  expect(mk('b', { paths: ['src/**'], interfaces: ['x-api'] }).owns).toEqual({ paths: ['src/**'], interfaces: ['x-api'] });
});

test('a2aState maps every node status', () => {
  const want: Record<NodeStatus, string> = {
    pending: 'submitted', approved: 'submitted', queued: 'submitted', running: 'working', verifying: 'working',
    stalled: 'working', paused: 'input-required', waiting_input: 'input-required', needs_attention: 'input-required',
    done: 'completed', failed: 'failed', canceled: 'canceled',
  };
  for (const s of NODE_STATUSES) expect(a2aState(s)).toBe(want[s]);
});

test('a working node is lost when its lease has expired; beat renews it; a waiting node is never lost', () => {
  const n = run(mk('a', undefined));
  expect(statusRecord(db, n, T0)).toMatchObject({ state: 'working', lost: true, heartbeatAt: null, leaseUntil: null });
  beat(db, [n], T0);
  const r = statusRecord(db, n, T0 + 1000);
  expect(r).toMatchObject({ state: 'working', lost: false, heartbeatAt: new Date(T0).toISOString(),
    leaseUntil: new Date(T0 + LEASE_MS).toISOString() });
  expect(statusRecord(db, n, T0 + LEASE_MS + 1).lost).toBe(true);
  beat(db, [n], T0 + LEASE_MS + 5);
  expect(statusRecord(db, n, T0 + LEASE_MS + 10).lost).toBe(false);
  const w: NodeRecord = { ...n, status: 'waiting_input' };
  expect(statusRecord(db, w, T0 + 10 * LEASE_MS)).toMatchObject({ state: 'input-required', lost: false });
});

test('buildCard uses A2A field names and lists owned paths, interfaces and the role, but no vendor', () => {
  const n = mk('auth', { paths: ['src/auth/**'], interfaces: ['auth-api'] }, { version: 2 });
  const card = buildCard(n, 'G'.repeat(600), n.owns, role);
  expect(card.name).toBe('auth');
  expect(card.version).toBe('2');
  expect(card.description.length).toBeLessThanOrEqual(500);
  expect(card.description.startsWith('Title auth')).toBe(true);
  expect(card.skills.map((s) => s.id)).toEqual(['interface:auth-api', 'path:src/auth/**', 'role:general-engineer']);
  expect(card.skills.find((s) => s.id === 'role:general-engineer')).toMatchObject({ name: '通用工程师' });
  const json = JSON.stringify(card);
  expect(json).not.toMatch(/claude|opus|vendor|model/i);
  putCard(db, n, card);
  expect(getCard(db, n.id)).toEqual(card);
  expect(getCard(db, 'nope')).toBeUndefined();
});

test("grantLeases reports overlaps with other nodes' live leases only", () => {
  const a = run(mk('a', { paths: ['src/**'], interfaces: ['api'] }));
  expect(grantLeases(db, a, T0, false)).toEqual([]);
  beat(db, [a], T0);
  expect(liveLeases(db, taskId, T0).map((l) => l.pattern).sort()).toEqual(['api', 'src/**']);
  // granting again does not self-overlap or duplicate
  expect(grantLeases(db, a, T0, false)).toEqual([]);
  expect(liveLeases(db, taskId, T0)).toHaveLength(2);
  const b = run(mk('b', { paths: ['src/x.ts'], interfaces: ['API'] }));
  const ov = grantLeases(db, b, T0 + 1, false);
  expect(ov.map((o) => [o.nodeA, o.nodeB, o.kind]).sort()).toEqual([[a.id, b.id, 'interface'], [a.id, b.id, 'path']].sort());
  expect(ov.find((o) => o.kind === 'path')).toMatchObject({ patternA: 'src/**', patternB: 'src/x.ts' });
  // each pair recorded once
  expect(grantLeases(db, b, T0 + 2, false)).toEqual([]);
  beat(db, [b], T0 + 2);
  expect(listOverlaps(db, taskId, T0 + 2)).toHaveLength(2);
});

test('overlap checks skip released leases, lost holders and superseded versions', () => {
  const a = run(mk('a', { paths: ['src/**'], interfaces: [] }));
  grantLeases(db, a, T0, false);
  beat(db, [a], T0);
  releaseLeases(db, a.id, T0 + 1);
  const b = run(mk('b', { paths: ['src/x.ts'], interfaces: [] }));
  expect(grantLeases(db, b, T0 + 2, false)).toEqual([]);

  // lost holder: a2 working with an expired lease
  const a2 = run(mk('a2', { paths: ['lib/**'], interfaces: [] }));
  grantLeases(db, a2, T0, false);
  beat(db, [a2], T0);
  const c = run(mk('c', { paths: ['lib/y.ts'], interfaces: [] }));
  expect(grantLeases(db, c, T0 + LEASE_MS + 10, false)).toEqual([]);

  // superseded: d replaced by d2
  const d = run(mk('d', { paths: ['docs/**'], interfaces: [] }));
  grantLeases(db, d, T0, false);
  beat(db, [d], T0);
  mk('d', { paths: ['other/**'], interfaces: [] }, { version: 2, supersedes: d.id });
  const e = run(mk('e', { paths: ['docs/r.md'], interfaces: [] }));
  expect(grantLeases(db, e, T0 + 5, false)).toEqual([]);
  expect(liveLeases(db, taskId, T0 + 5).some((l) => l.nodeId === d.id)).toBe(false);
});

test('releasing a lease ends the overlap', () => {
  const a = run(mk('a', { paths: ['src/**'], interfaces: [] }));
  grantLeases(db, a, T0, false); beat(db, [a], T0);
  const b = run(mk('b', { paths: ['src/x.ts'], interfaces: [] }));
  grantLeases(db, b, T0 + 1, false); beat(db, [b], T0 + 1);
  expect(listOverlaps(db, taskId, T0 + 2)).toHaveLength(1);
  releaseLeases(db, a.id, T0 + 3);
  expect(listOverlaps(db, taskId, T0 + 4)).toEqual([]);
  expect(liveLeases(db, taskId, T0 + 4).map((l) => l.nodeId)).toEqual([b.id]);
});

function withCard(key: string, owns: Owns, desc: string, skillNames: string[] = [], extra: Record<string, unknown> = {}): NodeRecord {
  const n = mk(key, owns, extra);
  const card = buildCard(n, desc, owns, role);
  card.description = desc;
  card.skills = card.skills.filter((s) => s.id.startsWith('role:')).concat(
    skillNames.map((s, i) => ({ id: `x${i}`, name: s, description: '', tags: [] })));
  putCard(db, n, card);
  return n;
}

test('lookup tries key, interface, path, then words', () => {
  const a = run(withCard('auth', { paths: ['src/auth/**'], interfaces: ['auth-api'] }, 'handles login sessions'));
  grantLeases(db, a, T0, false); beat(db, [a], T0);
  const k = lookup(db, taskId, 'auth', T0, false);
  expect(k.hits).toHaveLength(1);
  expect(k.hits[0]).toMatchObject({ nodeId: a.id, key: 'auth', match: 'key' });
  expect(k.hits[0]!.status.state).toBe('working');
  expect(lookup(db, taskId, 'AUTH-API', T0, false).hits[0]).toMatchObject({ nodeId: a.id, match: 'interface' });
  expect(lookup(db, taskId, 'src\\auth\\login.ts', T0, false).hits[0]).toMatchObject({ nodeId: a.id, match: 'path' });
  expect(lookup(db, taskId, 'src/billing/x.ts', T0, false).hits).toEqual([]);
  const w = lookup(db, taskId, 'where do login sessions live', T0, false);
  expect(w.hits[0]).toMatchObject({ nodeId: a.id, match: 'words', score: 2 });
  expect(w.ambiguous).toBe(false);
  expect(lookup(db, taskId, 'nothing relevant', T0, false)).toEqual({ hits: [], ambiguous: false });
});

test('lookup interface falls back to the most recently released lease', () => {
  const a = run(withCard('auth', { paths: [], interfaces: ['auth-api'] }, 'x'));
  grantLeases(db, a, T0, false); releaseLeases(db, a.id, T0 + 5);
  expect(lookup(db, taskId, 'auth-api', T0 + 10, false).hits[0]).toMatchObject({ nodeId: a.id, match: 'interface' });
});

test('two equally good word matches are ambiguous', () => {
  const a = withCard('a', { paths: [], interfaces: [] }, 'billing invoices ledger');
  const b = withCard('b', { paths: [], interfaces: [] }, 'billing invoices reports');
  const r = lookup(db, taskId, 'billing invoices', T0, false);
  expect(r.ambiguous).toBe(true);
  expect(r.hits.map((h) => h.nodeId).sort()).toEqual([a.id, b.id].sort());
  const c = withCard('c', { paths: [], interfaces: [] }, 'billing invoices ledger exports');
  const r2 = lookup(db, taskId, 'billing invoices ledger exports', T0, false);
  expect(r2.ambiguous).toBe(false);
  expect(r2.hits).toHaveLength(1);
  expect(r2.hits[0]!.nodeId).toBe(c.id);
  // single-word overlap (score 1) is never decisive
  expect(lookup(db, taskId, 'reports', T0, false).ambiguous).toBe(true);
});

test('lookup returns the latest version of a node and never a superseded one', () => {
  const v1 = withCard('auth', { paths: [], interfaces: ['auth-api'] }, 'old auth thing');
  const v2 = withCard('auth', { paths: [], interfaces: ['auth-api'] }, 'new auth thing', [], { version: 2, supersedes: v1.id });
  expect(lookup(db, taskId, 'auth', T0, false).hits.map((h) => h.nodeId)).toEqual([v2.id]);
  run(v2); grantLeases(db, v2, T0, false);
  expect(lookup(db, taskId, 'auth-api', T0, false).hits.map((h) => h.nodeId)).toEqual([v2.id]);
  expect(lookup(db, taskId, 'old auth thing', T0, false).hits.every((h) => h.nodeId !== v1.id)).toBe(true);
});

test('lookup never finds a review node: it owns nothing and answers no questions', () => {
  const a = run(withCard('auth', { paths: ['src/auth/**'], interfaces: ['auth-api'] }, 'handles login sessions'));
  grantLeases(db, a, T0, false); beat(db, [a], T0);
  // A review node of auth, even with a card of its own that would match by its words.
  const r = run(withCard('auth-review', { paths: [], interfaces: [] }, 'reviews login sessions code', [], { kind: 'review', parentId: a.id }));
  beat(db, [r], T0);
  expect(lookup(db, taskId, 'auth-review', T0, false)).toEqual({ hits: [], ambiguous: false });
  expect(lookup(db, taskId, 'reviews login sessions code', T0, false).hits.map((h) => h.nodeId)).toEqual([a.id]);
  expect(lookup(db, taskId, 'auth', T0, false).hits.map((h) => h.nodeId)).toEqual([a.id]);
});

test("a sub-node's leases inside its delegating parent's area are no overlap", () => {
  const parent = run(mk('parent', { paths: ['src/**'], interfaces: ['api'] }));
  const kid = run(mk('kid', { paths: ['src/x/**'], interfaces: ['api'] }, { parentId: parent.id }));
  const grand = run(mk('grand', { paths: ['src/x/y/**'], interfaces: [] }, { parentId: kid.id }));
  const cousin = run(mk('cousin', { paths: ['src/x/z/**'], interfaces: [] }));
  expect(lineage(db, kid.id)).toEqual({ ancestors: new Set([parent.id]), descendants: new Set([grand.id]) });
  for (const n of [parent, kid, grand]) { expect(grantLeases(db, n, T0, false)).toEqual([]); beat(db, [n], T0); }
  // an unrelated node inside the same area is still an overlap (with the parent and with the sub-node)
  const ov = grantLeases(db, cousin, T0, false);
  expect(ov.map((o) => o.nodeA).sort()).toEqual([kid.id, parent.id].sort());
});

test('lookup by interface returns the deepest holder when an ancestor holds it too', () => {
  const parent = run(mk('parent', { paths: ['src/**'], interfaces: ['api'] }));
  const kid = run(mk('kid', { paths: ['src/x/**'], interfaces: ['api'] }, { parentId: parent.id }));
  for (const n of [parent, kid]) { grantLeases(db, n, T0, false); beat(db, [n], T0); }
  const i = lookup(db, taskId, 'api', T0, false);
  expect(i.hits.map((h) => h.nodeId)).toEqual([kid.id]);
  expect(i.ambiguous).toBe(false);
  const p = lookup(db, taskId, 'src/x/a.ts', T0, false);
  expect(p.hits.map((h) => h.nodeId)).toEqual([kid.id]);
  expect(p.ambiguous).toBe(false);
  // a file only the parent's area covers still finds the parent
  expect(lookup(db, taskId, 'src/other.ts', T0, false).hits.map((h) => h.nodeId)).toEqual([parent.id]);
});

test('lookup stays ambiguous between unrelated holders', () => {
  const a = run(mk('a', { paths: ['src/**'], interfaces: ['api'] }));
  const b = run(mk('b', { paths: ['src/**'], interfaces: ['api'] }));
  for (const n of [a, b]) { grantLeases(db, n, T0, false); beat(db, [n], T0); }
  expect(lookup(db, taskId, 'api', T0, false)).toMatchObject({ ambiguous: true });
  expect(lookup(db, taskId, 'src/a.ts', T0, false)).toMatchObject({ ambiguous: true });
});

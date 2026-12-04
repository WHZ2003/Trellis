import type { Db } from '../store/db.js';
import type { NodeRecord, NodeStatus } from '../core/types.js';
import type { Role } from '../roles/types.js';
import { listNodes } from '../store/repo.js';
import { normalizeGlob } from '../memory/match.js';
import { globsOverlap, pathMatches } from './globs.js';
import type { A2AState, AgentCard, AgentSkill, Lease, LookupHit, Overlap, Owns, StatusRecord } from './types.js';

export const LEASE_MS = 300_000;
const DESC_MAX = 500;
const MAX_CANDIDATES = 5;

export function a2aState(s: NodeStatus): A2AState {
  switch (s) {
    case 'pending': case 'approved': case 'queued': return 'submitted';
    case 'running': case 'verifying': case 'stalled': return 'working';
    case 'paused': case 'waiting_input': case 'needs_attention': return 'input-required';
    case 'done': return 'completed';
    case 'failed': return 'failed';
    case 'canceled': return 'canceled';
  }
}

export function buildCard(node: Pick<NodeRecord, 'id' | 'key' | 'title' | 'version'>, goal: string, owns: Owns,
  role: Pick<Role, 'name' | 'title' | 'description'>): AgentCard {
  const head = node.title.trim();
  const g = goal.trim();
  const desc = (head && g ? `${head}: ${g}` : head || g).slice(0, DESC_MAX);
  const skills: AgentSkill[] = [
    ...owns.interfaces.map((i) => ({ id: `interface:${i}`, name: i, description: `Owns the interface ${i}.`, tags: ['interface'] })),
    ...owns.paths.map((p) => ({ id: `path:${p}`, name: p, description: `Owns the files matching ${p}.`, tags: ['path'] })),
    { id: `role:${role.name}`, name: role.title, description: role.description, tags: ['role'] },
  ];
  return { name: node.key ?? node.id, description: desc, version: String(node.version), skills };
}

const iso = (ms: number): string => new Date(ms).toISOString();

export function putCard(db: Db, node: NodeRecord, card: AgentCard): void {
  db.prepare(`INSERT INTO registry_cards (node_id, task_id, card_json, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(node_id) DO UPDATE SET card_json = excluded.card_json, updated_at = excluded.updated_at`)
    .run(node.id, node.taskId, JSON.stringify(card), new Date().toISOString());
}

export function getCard(db: Db, nodeId: string): AgentCard | undefined {
  const r = db.prepare('SELECT card_json FROM registry_cards WHERE node_id = ?').get(nodeId) as { card_json: string } | undefined;
  return r ? (JSON.parse(r.card_json) as AgentCard) : undefined;
}

/** Records a heartbeat for each node and renews its lease to now + LEASE_MS. */
export function beat(db: Db, nodes: NodeRecord[], nowMs: number): void {
  const st = db.prepare(`INSERT INTO registry_status (node_id, task_id, heartbeat_at, lease_until) VALUES (?, ?, ?, ?)
    ON CONFLICT(node_id) DO UPDATE SET heartbeat_at = excluded.heartbeat_at, lease_until = excluded.lease_until`);
  for (const n of nodes) st.run(n.id, n.taskId, iso(nowMs), iso(nowMs + LEASE_MS));
}

export function statusRecord(db: Db, node: NodeRecord, nowMs: number): StatusRecord {
  const r = db.prepare('SELECT heartbeat_at, lease_until FROM registry_status WHERE node_id = ?').get(node.id) as
    { heartbeat_at: string; lease_until: string } | undefined;
  const state = a2aState(node.status);
  const expired = !r || Date.parse(r.lease_until) <= nowMs;
  return { nodeId: node.id, state, heartbeatAt: r?.heartbeat_at ?? null, leaseUntil: r?.lease_until ?? null,
    lost: state === 'working' && expired };
}

interface LeaseRow { id: number; task_id: string; node_id: string; kind: 'path' | 'interface'; pattern: string;
  granted_at: string; released_at: string | null }
const toLease = (r: LeaseRow): Lease => ({ id: r.id, taskId: r.task_id, nodeId: r.node_id, kind: r.kind, pattern: r.pattern,
  grantedAt: r.granted_at, releasedAt: r.released_at });

const supersededOf = (nodes: NodeRecord[]): Set<string> =>
  new Set(nodes.flatMap((n) => (n.supersedes ? [n.supersedes] : [])));

/** A node's ancestors and descendants (never the node itself), from the parent links of the task's nodes. */
export function lineage(db: Db, nodeId: string): { ancestors: Set<string>; descendants: Set<string> } {
  const row = db.prepare('SELECT task_id FROM nodes WHERE id = ?').get(nodeId) as { task_id: string } | undefined;
  const ancestors = new Set<string>();
  const descendants = new Set<string>();
  if (!row) return { ancestors, descendants };
  const parentOf = new Map(listNodes(db, row.task_id).map((n) => [n.id, n.parentId]));
  for (let p = parentOf.get(nodeId) ?? null; p !== null && !ancestors.has(p); p = parentOf.get(p) ?? null) ancestors.add(p);
  for (const id of parentOf.keys()) {
    if (id === nodeId) continue;
    const seen = new Set<string>();
    for (let p = parentOf.get(id) ?? null; p !== null && !seen.has(p); p = parentOf.get(p) ?? null) {
      if (p === nodeId) { descendants.add(id); break; }
      seen.add(p);
    }
  }
  return { ancestors, descendants };
}

/** Unreleased leases whose holder is not lost and not superseded. */
function liveFrom(db: Db, taskId: string, nodes: NodeRecord[], nowMs: number): Lease[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const superseded = supersededOf(nodes);
  const rows = db.prepare('SELECT * FROM ownership_leases WHERE task_id = ? AND released_at IS NULL ORDER BY id').all(taskId) as LeaseRow[];
  return rows.map(toLease).filter((l) => {
    const holder = byId.get(l.nodeId);
    return holder !== undefined && !superseded.has(holder.id) && !statusRecord(db, holder, nowMs).lost;
  });
}

export function liveLeases(db: Db, taskId: string, nowMs: number): Lease[] {
  return liveFrom(db, taskId, listNodes(db, taskId), nowMs);
}

const patternsOverlap = (kind: 'path' | 'interface', a: string, b: string, ci: boolean): boolean =>
  kind === 'interface' ? a.toLowerCase() === b.toLowerCase() : globsOverlap(a, b, ci);

/** Grants the node's declared ownership (idempotent) and records overlaps with other nodes' live leases. */
export function grantLeases(db: Db, node: NodeRecord, nowMs: number, caseInsensitive: boolean): Overlap[] {
  const nodes = listNodes(db, node.taskId);
  const at = iso(nowMs);
  const mine = db.prepare('SELECT * FROM ownership_leases WHERE node_id = ? AND released_at IS NULL').all(node.id) as LeaseRow[];
  const have = new Set(mine.map((l) => `${l.kind}\n${l.pattern}`));
  const ins = db.prepare('INSERT INTO ownership_leases (task_id, node_id, kind, pattern, granted_at) VALUES (?, ?, ?, ?, ?)');
  const wanted: Array<['path' | 'interface', string]> = [
    ...node.owns.interfaces.map((i): ['interface', string] => ['interface', i]),
    ...node.owns.paths.flatMap((p): Array<['path', string]> => { const n = normalizeGlob(p); return n === null ? [] : [['path', n]]; }),
  ];
  for (const [kind, pattern] of wanted) {
    if (have.has(`${kind}\n${pattern}`)) continue;
    have.add(`${kind}\n${pattern}`);
    ins.run(node.taskId, node.id, kind, pattern, at);
  }
  const own = (db.prepare('SELECT * FROM ownership_leases WHERE node_id = ? AND released_at IS NULL ORDER BY id').all(node.id) as LeaseRow[]).map(toLease);
  // A delegating node and its sub-nodes share an area on purpose: only unrelated nodes can overlap.
  const { ancestors, descendants } = lineage(db, node.id);
  const others = liveFrom(db, node.taskId, nodes, nowMs)
    .filter((l) => l.nodeId !== node.id && !ancestors.has(l.nodeId) && !descendants.has(l.nodeId));
  const seen = db.prepare('SELECT 1 FROM ownership_overlaps WHERE (lease_a = ? AND lease_b = ?) OR (lease_a = ? AND lease_b = ?)');
  const insO = db.prepare('INSERT INTO ownership_overlaps (task_id, lease_a, lease_b, created_at) VALUES (?, ?, ?, ?)');
  const found: Overlap[] = [];
  for (const m of own) {
    for (const o of others) {
      if (o.kind !== m.kind || !patternsOverlap(m.kind, o.pattern, m.pattern, caseInsensitive)) continue;
      if (seen.get(o.id, m.id, m.id, o.id)) continue;
      insO.run(node.taskId, o.id, m.id, at);
      found.push({ nodeA: o.nodeId, nodeB: m.nodeId, kind: m.kind, patternA: o.pattern, patternB: m.pattern, createdAt: at });
    }
  }
  return found;
}

export function releaseLeases(db: Db, nodeId: string, nowMs: number): void {
  db.prepare('UPDATE ownership_leases SET released_at = ? WHERE node_id = ? AND released_at IS NULL').run(iso(nowMs), nodeId);
}

/** Recorded overlaps where both leases are still live. */
export function listOverlaps(db: Db, taskId: string, nowMs: number): Overlap[] {
  const live = new Map(liveLeases(db, taskId, nowMs).map((l) => [l.id, l]));
  const rows = db.prepare('SELECT lease_a, lease_b, created_at FROM ownership_overlaps WHERE task_id = ? ORDER BY id').all(taskId) as
    Array<{ lease_a: number; lease_b: number; created_at: string }>;
  const out: Overlap[] = [];
  for (const r of rows) {
    const a = live.get(r.lease_a);
    const b = live.get(r.lease_b);
    if (a && b) out.push({ nodeA: a.nodeId, nodeB: b.nodeId, kind: a.kind, patternA: a.pattern, patternB: b.pattern, createdAt: r.created_at });
  }
  return out;
}

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3));
}

/** Finds the node that owns what the query names: key, interface tag, repo path, then word overlap with cards. */
export function lookup(db: Db, taskId: string, query: string, nowMs: number, caseInsensitive: boolean):
  { hits: LookupHit[]; ambiguous: boolean } {
  const q = query.trim();
  const nodes = listNodes(db, taskId);
  const superseded = supersededOf(nodes);
  // A review node (§10) owns nothing and answers no questions: no lookup finds it, so no channel_ask reaches it.
  const current = nodes.filter((n) => !superseded.has(n.id) && n.kind !== 'review');
  const byId = new Map(current.map((n) => [n.id, n]));
  const cards = new Map((db.prepare('SELECT node_id, card_json FROM registry_cards WHERE task_id = ?').all(taskId) as
    Array<{ node_id: string; card_json: string }>).map((r) => [r.node_id, JSON.parse(r.card_json) as AgentCard]));
  const hit = (n: NodeRecord, match: LookupHit['match'], score: number): LookupHit => ({
    nodeId: n.id, key: n.key ?? n.id,
    card: cards.get(n.id) ?? { name: n.key ?? n.id, description: n.title, version: String(n.version), skills: [] },
    status: statusRecord(db, n, nowMs), match, score });
  const result = (hs: LookupHit[]): { hits: LookupHit[]; ambiguous: boolean } => ({ hits: hs, ambiguous: hs.length > 1 });
  if (q === '') return { hits: [], ambiguous: false };

  const byKey = current.filter((n) => n.key === q).sort((a, b) => b.version - a.version);
  if (byKey.length > 0) return result([hit(byKey[0]!, 'key', 1)]);

  const live = liveFrom(db, taskId, nodes, nowMs);
  // When a holder's ancestor holds it too, the ancestor handed that area down: only the deepest holder answers.
  const deepest = (hs: LookupHit[]): LookupHit[] => {
    if (hs.length < 2) return hs;
    const strictAncestors = new Set<string>();
    for (const h of hs) for (const a of lineage(db, h.nodeId).ancestors) strictAncestors.add(a);
    return hs.filter((h) => !strictAncestors.has(h.nodeId));
  };
  const distinct = (ls: Lease[], match: 'interface' | 'path'): LookupHit[] => {
    const seen = new Set<string>();
    const out: LookupHit[] = [];
    for (const l of ls) {
      const n = byId.get(l.nodeId);
      if (n && !seen.has(n.id)) { seen.add(n.id); out.push(hit(n, match, 1)); }
    }
    return deepest(out);
  };
  const lq = q.toLowerCase();
  const ifaceLive = distinct(live.filter((l) => l.kind === 'interface' && l.pattern.toLowerCase() === lq), 'interface');
  if (ifaceLive.length > 0) return result(ifaceLive);
  const released = (db.prepare(`SELECT * FROM ownership_leases WHERE task_id = ? AND kind = 'interface' AND released_at IS NOT NULL
    ORDER BY released_at DESC, id DESC`).all(taskId) as LeaseRow[]).map(toLease)
    .filter((l) => l.pattern.toLowerCase() === lq && byId.has(l.nodeId));
  if (released.length > 0) return result(distinct([released[0]!], 'interface'));

  if (/[/.\\]/.test(q)) {
    const file = normalizeGlob(q);
    if (file !== null) {
      const hs = distinct(live.filter((l) => l.kind === 'path' && pathMatches(l.pattern, file, caseInsensitive)), 'path');
      if (hs.length > 0) return result(hs);
    }
  }

  const qw = words(q);
  const scored = current.flatMap((n) => {
    const c = cards.get(n.id);
    if (!c) return [];
    const cw = words(`${c.description} ${c.skills.map((s) => s.name).join(' ')}`);
    let score = 0;
    for (const w of qw) if (cw.has(w)) score++;
    return score > 0 ? [{ n, score }] : [];
  }).sort((a, b) => b.score - a.score);
  if (scored.length === 0) return { hits: [], ambiguous: false };
  const top = scored[0]!;
  if (top.score >= 2 && (scored[1] === undefined || top.score > scored[1].score)) {
    return { hits: [hit(top.n, 'words', top.score)], ambiguous: false };
  }
  return { hits: scored.slice(0, MAX_CANDIDATES).map((s) => hit(s.n, 'words', s.score)), ambiguous: true };
}

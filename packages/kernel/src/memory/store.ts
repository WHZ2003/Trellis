import crypto from 'node:crypto';
import type { Db } from '../store/db.js';
import { emitStoreChange, inTransaction } from '../store/changes.js';
import {
  ENTRY_PREFIX,
  type CardDraft, type CardStatus, type CodeRef, type EntrySource, type EntryStatus, type EntryType, type MatchKind,
  type MemoryCard, type MemoryEntry, type MemoryProposal, type MemoryRead, type ProposalKind, type ReadVia, type Scope,
  type Triggers, type Trust,
} from './types.js';

const now = (): string => new Date().toISOString();
const EMPTY_TRIGGERS: Triggers = { paths: [], symbols: [], keywords: [] };
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

export interface NewEntry {
  type: EntryType;
  scope: Scope;
  taskId: string | null;
  title: string;
  body: string;
  correction?: MemoryEntry['correction'];
  decision?: MemoryEntry['decision'];
  triggers?: Triggers;
  codeRefs?: CodeRef[];
  validFrom?: string | null;
  source: Omit<EntrySource, 'by'>;
  supersedes?: string[];
  status?: 'active' | 'needs_recheck';
  /** Kernel code paths only (a provisional decision from a forked answer); every other agent entry is 'agent'. */
  provisional?: boolean;
}
export type EntryPatch = Partial<Pick<NewEntry, 'title' | 'body' | 'correction' | 'decision' | 'triggers' | 'codeRefs' | 'scope' | 'validFrom'>>
  & { status?: EntryStatus; supersedes?: string[] };

/** An agent tried to overwrite a user-verified entry. */
export class MemoryTrustError extends Error {}
/** The proposal was already accepted or rejected. */
export class ProposalClosedError extends Error {}

interface EntryRow {
  id: string; version: number; type: EntryType; scope: Scope; task_id: string | null; trust: Trust; status: EntryStatus;
  title: string; body: string; correction_json: string | null; decision_json: string | null; triggers_json: string;
  code_refs_json: string; pinned: number; valid_from: string | null; source_json: string; supersedes_json: string; created_at: string;
}

function toEntry(r: EntryRow): MemoryEntry {
  const e: MemoryEntry = {
    id: r.id, version: r.version, type: r.type, scope: r.scope, taskId: r.task_id, trust: r.trust, status: r.status,
    title: r.title, body: r.body, triggers: JSON.parse(r.triggers_json) as Triggers,
    codeRefs: JSON.parse(r.code_refs_json) as CodeRef[], pinned: r.pinned === 1, validFrom: r.valid_from,
    source: JSON.parse(r.source_json) as EntrySource, supersedes: JSON.parse(r.supersedes_json) as string[], createdAt: r.created_at,
  };
  if (r.correction_json) e.correction = JSON.parse(r.correction_json) as NonNullable<MemoryEntry['correction']>;
  if (r.decision_json) e.decision = JSON.parse(r.decision_json) as NonNullable<MemoryEntry['decision']>;
  return e;
}

/** Project-scope changes are not tied to a task, so they carry the empty task id. */
function emitEntry(db: Db, e: MemoryEntry): void {
  const taskId = e.scope === 'project' ? '' : (e.taskId ?? '');
  emitStoreChange(db, e.source.nodeId ? { taskId, nodeId: e.source.nodeId, kind: 'memory' } : { taskId, kind: 'memory' });
}

function nextId(db: Db, type: EntryType): string {
  const prefix = ENTRY_PREFIX[type];
  db.prepare(`INSERT INTO memory_counters (prefix, next) VALUES (?, 1) ON CONFLICT(prefix) DO UPDATE SET next = next + 1`).run(prefix);
  const n = (db.prepare(`SELECT next FROM memory_counters WHERE prefix = ?`).get(prefix) as { next: number }).next;
  return `${prefix}${n}`;
}

function writeRow(db: Db, e: MemoryEntry): void {
  const info = db.prepare(`INSERT INTO memory_entries (id, version, is_latest, type, scope, task_id, trust, status, title, body,
      correction_json, decision_json, triggers_json, code_refs_json, pinned, valid_from, source_json, supersedes_json, created_at)
    VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(e.id, e.version, e.type, e.scope, e.taskId, e.trust, e.status, e.title, e.body,
      e.correction ? JSON.stringify(e.correction) : null, e.decision ? JSON.stringify(e.decision) : null,
      JSON.stringify(e.triggers), JSON.stringify(e.codeRefs), e.pinned ? 1 : 0, e.validFrom, JSON.stringify(e.source),
      JSON.stringify(e.supersedes), e.createdAt);
  db.prepare(`INSERT INTO memory_fts (rowid, title, body, wrong, right_text, signature) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(info.lastInsertRowid, e.title, e.body, e.correction?.wrong ?? '', e.correction?.right ?? '', e.decision?.signature ?? '');
}

/** Creates version 1. Trust follows the writer: 'user' gives user_verified, 'agent' gives agent; there is no way to pass it in. */
export function insertEntry(db: Db, e: NewEntry, by: 'user' | 'agent'): MemoryEntry {
  return inTransaction(db, () => {
    const entry: MemoryEntry = {
      id: nextId(db, e.type), version: 1, type: e.type, scope: e.scope, taskId: e.taskId,
      trust: by === 'user' ? 'user_verified' : e.provisional ? 'provisional' : 'agent', status: e.status ?? 'active', title: e.title, body: e.body,
      triggers: e.triggers ?? { ...EMPTY_TRIGGERS }, codeRefs: e.codeRefs ?? [], pinned: false, validFrom: e.validFrom ?? null,
      source: { ...e.source, by }, supersedes: e.supersedes ?? [], createdAt: now(),
    };
    if (e.correction) entry.correction = e.correction;
    if (e.decision) entry.decision = e.decision;
    writeRow(db, entry);
    emitEntry(db, entry);
    return entry;
  });
}

/**
 * Writes a new version of an entry; older versions stay readable. 'user' makes the version user_verified, 'kernel' keeps
 * the trust unchanged (scope promotion), and 'agent' throws MemoryTrustError if the entry is user_verified. An agent's
 * new version of a provisional entry is an agent entry (its owner has now said it themselves).
 */
export function insertVersion(db: Db, id: string, patch: EntryPatch, by: 'user' | 'agent' | 'kernel'): MemoryEntry {
  return writeVersion(db, id, patch, by, undefined);
}

/** A new version whose trust becomes `trust` (provisional to agent or user_verified); same refusals as insertVersion. */
export function promoteEntry(db: Db, id: string, trust: 'agent' | 'user_verified', patch: EntryPatch, by: 'user' | 'agent' | 'kernel'): MemoryEntry {
  return writeVersion(db, id, patch, by, trust);
}

function writeVersion(db: Db, id: string, patch: EntryPatch, by: 'user' | 'agent' | 'kernel', forced: Trust | undefined): MemoryEntry {
  return inTransaction(db, () => {
    const prev = getEntry(db, id);
    if (!prev) throw new Error(`memory entry not found: ${id}`);
    if (by === 'agent' && prev.trust === 'user_verified') throw new MemoryTrustError(`entry ${id} is user-verified; an agent cannot change it`);
    const trust: Trust = forced ?? (by === 'user' ? 'user_verified' : by === 'agent' && prev.trust === 'provisional' ? 'agent' : prev.trust);
    const next: MemoryEntry = {
      ...prev, ...patch, version: prev.version + 1, createdAt: now(), trust,
      triggers: patch.triggers ?? prev.triggers, codeRefs: patch.codeRefs ?? prev.codeRefs,
      validFrom: patch.validFrom === undefined ? prev.validFrom : patch.validFrom,
      supersedes: patch.supersedes ?? prev.supersedes, status: patch.status ?? prev.status,
    };
    const old = db.prepare(`SELECT rid FROM memory_entries WHERE id = ? AND is_latest = 1`).get(id) as { rid: number };
    db.prepare(`DELETE FROM memory_fts WHERE rowid = ?`).run(old.rid);
    db.prepare(`UPDATE memory_entries SET is_latest = 0 WHERE rid = ?`).run(old.rid);
    writeRow(db, next);
    emitEntry(db, next);
    return next;
  });
}

/** The latest version of an entry. */
export function getEntry(db: Db, id: string): MemoryEntry | undefined {
  const r = db.prepare(`SELECT * FROM memory_entries WHERE id = ? AND is_latest = 1`).get(id) as EntryRow | undefined;
  return r ? toEntry(r) : undefined;
}

/** All versions of an entry, oldest first. */
export function listVersions(db: Db, id: string): MemoryEntry[] {
  return (db.prepare(`SELECT * FROM memory_entries WHERE id = ? ORDER BY version`).all(id) as EntryRow[]).map(toEntry);
}

export interface EntryFilter {
  types?: EntryType[]; statuses?: EntryStatus[]; trusts?: Trust[]; scope?: Scope;
  /** Project entries plus the graph entries of this task. */
  visibleTo?: string;
  taskId?: string; query?: string; limit?: number; offset?: number;
  /** Entries written by this node. */
  sourceNodeId?: string;
}

const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

function where(f: EntryFilter): { sql: string; args: unknown[] } {
  const conds = ['is_latest = 1'];
  const args: unknown[] = [];
  const inList = (col: string, vals: readonly string[] | undefined): void => {
    if (!vals) return;
    if (vals.length === 0) { conds.push('0'); return; }
    conds.push(`${col} IN (${vals.map(() => '?').join(',')})`);
    args.push(...vals);
  };
  inList('type', f.types);
  inList('status', f.statuses);
  inList('trust', f.trusts);
  if (f.scope) { conds.push('scope = ?'); args.push(f.scope); }
  if (f.visibleTo !== undefined) { conds.push(`(scope = 'project' OR (scope = 'graph' AND task_id = ?))`); args.push(f.visibleTo); }
  if (f.taskId !== undefined) { conds.push('task_id = ?'); args.push(f.taskId); }
  if (f.sourceNodeId !== undefined) { conds.push(`json_extract(source_json, '$.nodeId') = ?`); args.push(f.sourceNodeId); }
  const q = f.query?.trim();
  if (q) {
    if ([...q].length >= 3) {
      // The whole input is one quoted phrase (inner quotes doubled), so no user text is ever FTS syntax or SQL.
      conds.push('rid IN (SELECT rowid FROM memory_fts WHERE memory_fts MATCH ?)');
      args.push(`"${q.replace(/"/g, '""')}"`);
    } else {
      // The trigram index needs 3 characters; shorter queries scan the same fields with LIKE.
      const like = `%${escapeLike(q)}%`;
      conds.push(`(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\'
        OR json_extract(correction_json, '$.wrong') LIKE ? ESCAPE '\\' OR json_extract(correction_json, '$.right') LIKE ? ESCAPE '\\'
        OR json_extract(decision_json, '$.signature') LIKE ? ESCAPE '\\')`);
      args.push(like, like, like, like, like);
    }
  }
  return { sql: conds.join(' AND '), args };
}

/** Latest versions only, newest first. Default limit 200, at most 1000. */
export function listEntries(db: Db, f: EntryFilter): MemoryEntry[] {
  const { sql, args } = where(f);
  const limit = Math.max(0, Math.min(Math.floor(f.limit ?? DEFAULT_LIMIT), MAX_LIMIT));
  const offset = Math.max(0, Math.floor(f.offset ?? 0));
  const rows = db.prepare(`SELECT * FROM memory_entries WHERE ${sql} ORDER BY rid DESC LIMIT ? OFFSET ?`)
    .all(...args, limit, offset) as EntryRow[];
  return rows.map(toEntry);
}

export function countEntries(db: Db, f: EntryFilter): number {
  const { sql, args } = where(f);
  return (db.prepare(`SELECT COUNT(*) AS n FROM memory_entries WHERE ${sql}`).get(...args) as { n: number }).n;
}

/** Sets the status of the latest version of each entry. */
export function setStatus(db: Db, ids: string[], status: EntryStatus): void {
  inTransaction(db, () => {
    for (const id of ids) {
      db.prepare(`UPDATE memory_entries SET status = ? WHERE id = ? AND is_latest = 1`).run(status, id);
      const e = getEntry(db, id);
      if (e) emitEntry(db, e);
    }
  });
}

export function setPinned(db: Db, id: string, pinned: boolean): void {
  inTransaction(db, () => {
    db.prepare(`UPDATE memory_entries SET pinned = ? WHERE id = ? AND is_latest = 1`).run(pinned ? 1 : 0, id);
    const e = getEntry(db, id);
    if (e) emitEntry(db, e);
  });
}

interface ReadRow { task_id: string; node_id: string; entry_id: string; version: number; via: ReadVia; match_kind: MatchKind | null; at: string }

/** Records that a node was shown (or fetched) an entry version. */
export function recordRead(db: Db, r: Omit<MemoryRead, 'at'>): void {
  db.prepare(`INSERT INTO memory_reads (task_id, node_id, entry_id, version, via, match_kind, at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(r.taskId, r.nodeId, r.entryId, r.version, r.via, r.match, now());
  emitStoreChange(db, { taskId: r.taskId, nodeId: r.nodeId, kind: 'memory' });
}

export function listReads(db: Db, f: { nodeId?: string; taskId?: string; entryId?: string }): MemoryRead[] {
  const conds: string[] = [];
  const args: string[] = [];
  if (f.nodeId !== undefined) { conds.push('node_id = ?'); args.push(f.nodeId); }
  if (f.taskId !== undefined) { conds.push('task_id = ?'); args.push(f.taskId); }
  if (f.entryId !== undefined) { conds.push('entry_id = ?'); args.push(f.entryId); }
  const rows = db.prepare(`SELECT * FROM memory_reads ${conds.length ? `WHERE ${conds.join(' AND ')}` : ''} ORDER BY seq`).all(...args) as ReadRow[];
  return rows.map((r) => ({ taskId: r.task_id, nodeId: r.node_id, entryId: r.entry_id, version: r.version, via: r.via, match: r.match_kind, at: r.at }));
}

interface CardRow {
  id: string; task_id: string; node_id: string; user_text: string; anchor_seq: number | null; source: 'auto' | 'manual';
  status: CardStatus; draft_json: string | null; entry_id: string | null; error: string | null; created_at: string; resolved_at: string | null;
}
const toCard = (r: CardRow): MemoryCard => ({
  id: r.id, taskId: r.task_id, nodeId: r.node_id, userText: r.user_text, anchorSeq: r.anchor_seq, source: r.source, status: r.status,
  draft: r.draft_json ? JSON.parse(r.draft_json) as CardDraft : null, entryId: r.entry_id, error: r.error,
  createdAt: r.created_at, resolvedAt: r.resolved_at,
});

/** A new card in status 'drafting'. */
export function createCard(db: Db, c: Pick<MemoryCard, 'taskId' | 'nodeId' | 'userText' | 'anchorSeq' | 'source'>): MemoryCard {
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO memory_cards (id, task_id, node_id, user_text, anchor_seq, source, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'drafting', ?)`).run(id, c.taskId, c.nodeId, c.userText, c.anchorSeq, c.source, now());
  emitStoreChange(db, { taskId: c.taskId, nodeId: c.nodeId, kind: 'memory' });
  return getCard(db, id)!;
}

/** Updates the given fields; moving to saved, ignored or not_correction stamps resolvedAt. */
export function updateCard(db: Db, id: string, p: Partial<Pick<MemoryCard, 'status' | 'draft' | 'entryId' | 'error'>>): MemoryCard {
  return inTransaction(db, () => {
    const cur = getCard(db, id);
    if (!cur) throw new Error(`memory card not found: ${id}`);
    const status = p.status ?? cur.status;
    const resolved = status === 'saved' || status === 'ignored' || status === 'not_correction';
    const draft = 'draft' in p ? p.draft ?? null : cur.draft;
    db.prepare(`UPDATE memory_cards SET status = ?, draft_json = ?, entry_id = ?, error = ?, resolved_at = ? WHERE id = ?`)
      .run(status, draft ? JSON.stringify(draft) : null, 'entryId' in p ? p.entryId ?? null : cur.entryId,
        'error' in p ? p.error ?? null : cur.error, resolved ? (cur.resolvedAt ?? now()) : null, id);
    emitStoreChange(db, { taskId: cur.taskId, nodeId: cur.nodeId, kind: 'memory' });
    return getCard(db, id)!;
  });
}

export function getCard(db: Db, id: string): MemoryCard | undefined {
  const r = db.prepare(`SELECT * FROM memory_cards WHERE id = ?`).get(id) as CardRow | undefined;
  return r ? toCard(r) : undefined;
}

export function listCards(db: Db, f: { nodeId?: string; taskId?: string; status?: CardStatus }): MemoryCard[] {
  const conds: string[] = [];
  const args: string[] = [];
  if (f.nodeId !== undefined) { conds.push('node_id = ?'); args.push(f.nodeId); }
  if (f.taskId !== undefined) { conds.push('task_id = ?'); args.push(f.taskId); }
  if (f.status !== undefined) { conds.push('status = ?'); args.push(f.status); }
  return (db.prepare(`SELECT * FROM memory_cards ${conds.length ? `WHERE ${conds.join(' AND ')}` : ''} ORDER BY seq`).all(...args) as CardRow[]).map(toCard);
}

interface ProposalRow {
  id: string; kind: ProposalKind; task_id: string | null; entry_ids_json: string; detail_json: string;
  status: MemoryProposal['status']; created_at: string; resolved_at: string | null;
}
const toProposal = (r: ProposalRow): MemoryProposal => ({
  id: r.id, kind: r.kind, taskId: r.task_id, entryIds: JSON.parse(r.entry_ids_json) as string[], detail: JSON.parse(r.detail_json) as unknown,
  status: r.status, createdAt: r.created_at, resolvedAt: r.resolved_at,
});

export function createProposal(db: Db, p: Pick<MemoryProposal, 'kind' | 'taskId' | 'entryIds' | 'detail'>): MemoryProposal {
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO memory_proposals (id, kind, task_id, entry_ids_json, detail_json, status, created_at)
    VALUES (?, ?, ?, ?, ?, 'open', ?)`).run(id, p.kind, p.taskId, JSON.stringify(p.entryIds), JSON.stringify(p.detail ?? null), now());
  emitStoreChange(db, { taskId: p.taskId ?? '', kind: 'memory' });
  return getProposal(db, id)!;
}

/** Closes an open proposal. Throws ProposalClosedError if it was already resolved. */
export function resolveProposal(db: Db, id: string, status: 'accepted' | 'rejected'): MemoryProposal {
  return inTransaction(db, () => {
    const cur = getProposal(db, id);
    if (!cur) throw new Error(`memory proposal not found: ${id}`);
    if (cur.status !== 'open') throw new ProposalClosedError(`proposal ${id} is already ${cur.status}`);
    db.prepare(`UPDATE memory_proposals SET status = ?, resolved_at = ? WHERE id = ?`).run(status, now(), id);
    emitStoreChange(db, { taskId: cur.taskId ?? '', kind: 'memory' });
    return getProposal(db, id)!;
  });
}

export function getProposal(db: Db, id: string): MemoryProposal | undefined {
  const r = db.prepare(`SELECT * FROM memory_proposals WHERE id = ?`).get(id) as ProposalRow | undefined;
  return r ? toProposal(r) : undefined;
}

export function listProposals(db: Db, f: { status?: MemoryProposal['status']; kind?: ProposalKind; taskId?: string }): MemoryProposal[] {
  const conds: string[] = [];
  const args: string[] = [];
  if (f.status) { conds.push('status = ?'); args.push(f.status); }
  if (f.kind) { conds.push('kind = ?'); args.push(f.kind); }
  if (f.taskId !== undefined) { conds.push('task_id = ?'); args.push(f.taskId); }
  return (db.prepare(`SELECT * FROM memory_proposals ${conds.length ? `WHERE ${conds.join(' AND ')}` : ''} ORDER BY seq`).all(...args) as ProposalRow[]).map(toProposal);
}

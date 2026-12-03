import type { Db } from '../store/db.js';
import { checkCodeRef, checkCodeRefSync, correctionKey, correctionMatcher, matchTriggers, type Touch } from './match.js';
import { getEntry, listEntries, listProposals, type EntryFilter } from './store.js';
import { INJECT_MAX_ENTRIES } from './render.js';
import type { MatchKind, MemoryEntry } from './types.js';

export interface MemoryScope { db: Db; taskId: string; repoPath: string }
export interface Selected { entry: MemoryEntry; match: MatchKind }

export const seenKey = (e: MemoryEntry): string => `${e.id}@${e.version}`;

const PAGE = 1000;
const idNum = (id: string): number => Number(id.slice(1)) || 0;

/** Every latest entry matching the filter, paged through listEntries (newest first). */
function listAll(s: MemoryScope, f: EntryFilter): MemoryEntry[] {
  const out: MemoryEntry[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = listEntries(s.db, { ...f, limit: PAGE, offset });
    out.push(...page);
    if (page.length < PAGE) return out;
  }
}

/** Ids of entries held for the user by an open conflict proposal (D4); they are never shared. */
function heldIds(s: MemoryScope): Set<string> {
  const out = new Set<string>();
  for (const p of listProposals(s.db, { status: 'open', kind: 'conflict' })) {
    const d = p.detail as { agentEntryId?: unknown } | null;
    if (d && typeof d.agentEntryId === 'string') out.add(d.agentEntryId);
  }
  return out;
}

/** An entry in needs_recheck can be injected only when it has code refs that can be checked per node. */
const eligible = (e: MemoryEntry, held: Set<string>): boolean =>
  !held.has(e.id) && (e.status === 'active' || (e.status === 'needs_recheck' && e.codeRefs.length > 0));

function candidates(s: MemoryScope): MemoryEntry[] {
  const held = heldIds(s);
  return listAll(s, { visibleTo: s.taskId, types: ['correction', 'decision'], statuses: ['active', 'needs_recheck'] })
    .filter((e) => eligible(e, held));
}

/** The text of an entry (or a pending write) that is checked against user-verified corrections; one definition for writes and selection. */
export function conflictText(f: { title: string; body: string; topic?: string; signature?: string; rationale?: string; keywords?: string[]; symbols?: string[]; wrong?: string; right?: string }): string {
  return [f.title, f.body, f.wrong, f.right, f.topic, f.signature, f.rationale, ...(f.keywords ?? []), ...(f.symbols ?? [])]
    .filter((x): x is string => !!x).join('\n');
}

const MATCH_RANK: Record<MatchKind, number> = { related: 0, path: 0, symbol: 1, keyword: 2 };

/** user-verified first, corrections before decisions, then match kind; newer first. */
function compare(a: Selected, b: Selected): number {
  const t = Number(a.entry.trust !== 'user_verified') - Number(b.entry.trust !== 'user_verified');
  if (t) return t;
  const ty = Number(a.entry.type !== 'correction') - Number(b.entry.type !== 'correction');
  if (ty) return ty;
  const m = MATCH_RANK[a.match] - MATCH_RANK[b.match];
  if (m) return m;
  if (a.entry.createdAt !== b.entry.createdAt) return a.entry.createdAt < b.entry.createdAt ? 1 : -1;
  return idNum(b.entry.id) - idNum(a.entry.id);
}

function entryText(e: MemoryEntry): string {
  return conflictText({
    title: e.title, body: e.body, wrong: e.correction?.wrong, right: e.correction?.right, topic: e.decision?.topic,
    signature: e.decision?.signature, rationale: e.decision?.rationale, keywords: e.triggers.keywords, symbols: e.triggers.symbols,
  });
}

/**
 * Drops non-user entries whose text conflicts with a visible user-verified correction, active or needs_recheck: a
 * correction whose code changed still speaks for the user until the user decides, so a node never gets both.
 */
function arbitrate(s: MemoryScope, picked: Selected[]): Selected[] {
  if (picked.every(({ entry }) => entry.trust === 'user_verified')) return picked;
  const byKey = new Map<string, MemoryEntry['correction']>();
  for (const e of listAll(s, { visibleTo: s.taskId, types: ['correction'], trusts: ['user_verified'], statuses: ['active', 'needs_recheck'] })) {
    if (e.correction) {
      const k = correctionKey(e.correction.wrong);
      if (!byKey.has(k)) byKey.set(k, e.correction);
    }
  }
  if (byKey.size === 0) return picked;
  const matchers = [...byKey.values()].map((c) => correctionMatcher(c!));
  return picked.filter(({ entry }) => {
    if (entry.trust === 'user_verified') return true;
    const text = entryText(entry);
    return !matchers.some((m) => m(text));
  });
}

/**
 * Whether the entry's code refs hold in this node's worktree (R1: per node; selection never changes an entry's status).
 * The entry is re-read, and nothing passes unless it is still the version, and still in a status, the decision was based on.
 */
async function verify(s: MemoryScope, cwd: string, e: MemoryEntry): Promise<boolean> {
  const ok = e.codeRefs.length === 0 || (await Promise.all(e.codeRefs.map((r) => checkCodeRef(cwd, r)))).every(Boolean);
  if (!ok) return false;
  const cur = getEntry(s.db, e.id);
  return !!cur && cur.version === e.version && eligible(cur, heldIds(s));
}

/**
 * The latest version of an entry when it may still be injected into a node working in cwd (visible, active or
 * rechecking with refs that hold there, not held for the user, no conflict with a user-verified correction); else null.
 */
export function stillInjectable(s: MemoryScope, cwd: string, id: string): MemoryEntry | null {
  const cur = getEntry(s.db, id);
  if (!cur || (cur.scope !== 'project' && cur.taskId !== s.taskId)) return null;
  if (!eligible(cur, heldIds(s))) return null;
  if (!cur.codeRefs.every((r) => checkCodeRefSync(cwd, r))) return null;
  return arbitrate(s, [{ entry: cur, match: 'path' }]).length > 0 ? cur : null;
}

async function finish(s: MemoryScope, cwd: string, picked: Selected[], limit: number): Promise<Selected[]> {
  const out: Selected[] = [];
  for (const sel of picked.sort(compare)) {
    if (out.length >= limit) break;
    if (await verify(s, cwd, sel.entry)) out.push(sel);
  }
  return out;
}

/**
 * Visible corrections and decisions whose triggers hit the touch, minus entries already seen. An agent entry that
 * conflicts with a user-verified correction is left out; code refs are re-verified in cwd (D10). At most INJECT_MAX_ENTRIES.
 */
export async function selectForTouch(s: MemoryScope, cwd: string, touch: Touch, seen: ReadonlySet<string>): Promise<Selected[]> {
  const all = candidates(s);
  const hits: Selected[] = [];
  for (const entry of all) {
    if (seen.has(seenKey(entry))) continue;
    const match = matchTriggers(entry.triggers, touch);
    if (match) hits.push({ entry, match });
  }
  return finish(s, cwd, arbitrate(s, hits), INJECT_MAX_ENTRIES);
}

/**
 * Entries for a node's first prompt: trigger-matched corrections, decisions owned by related keys in this task
 * (match 'related') and trigger-matched project decisions. No entry cap.
 */
export async function selectForBrief(s: MemoryScope, cwd: string, touch: Touch, relatedKeys: string[]): Promise<Selected[]> {
  const all = candidates(s);
  const related = new Set(relatedKeys);
  const hits: Selected[] = [];
  for (const entry of all) {
    if (entry.type === 'decision' && entry.scope === 'graph' && entry.taskId === s.taskId && entry.decision
      && related.has(entry.decision.owner)) {
      hits.push({ entry, match: 'related' });
      continue;
    }
    const match = matchTriggers(entry.triggers, touch);
    if (match) hits.push({ entry, match });
  }
  return finish(s, cwd, arbitrate(s, hits), Infinity);
}

/** Pinned active entries and all active user-verified corrections (project plus this task), ordered by id number. */
export function selectCore(s: MemoryScope): { pinned: MemoryEntry[]; corrections: MemoryEntry[] } {
  const active = listAll(s, { visibleTo: s.taskId, statuses: ['active'] });
  const byId = (a: MemoryEntry, b: MemoryEntry): number => idNum(a.id) - idNum(b.id) || (a.id < b.id ? -1 : 1);
  return {
    pinned: active.filter((e) => e.pinned).sort(byId),
    corrections: active.filter((e) => e.type === 'correction' && e.trust === 'user_verified').sort(byId),
  };
}

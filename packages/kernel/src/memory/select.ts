import type { Db } from '../store/db.js';
import { checkCodeRef, correctionKey, correctionMatcher, matchTriggers, type Touch } from './match.js';
import { getEntry, listEntries, setStatus, type EntryFilter } from './store.js';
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

function candidates(s: MemoryScope): MemoryEntry[] {
  return listAll(s, { visibleTo: s.taskId, types: ['correction', 'decision'], statuses: ['active', 'needs_recheck'] });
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
  return [e.title, e.body, e.correction?.wrong, e.correction?.right, e.decision?.topic, e.decision?.signature, e.decision?.rationale]
    .filter((x): x is string => !!x).join('\n');
}

/** Drops non-user entries whose text conflicts with a visible active user-verified correction. */
function arbitrate(all: MemoryEntry[], picked: Selected[]): Selected[] {
  const byKey = new Map<string, MemoryEntry['correction']>();
  for (const e of all) {
    if (e.type === 'correction' && e.trust === 'user_verified' && e.status === 'active' && e.correction) {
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
 * Checks code refs against cwd and updates status; true when the entry may be used. After the file checks the entry is
 * re-read, and nothing is written (or returned) unless its status is still the one the decision was based on.
 */
async function verify(s: MemoryScope, cwd: string, e: MemoryEntry): Promise<boolean> {
  if (e.codeRefs.length === 0) return true;
  const ok = (await Promise.all(e.codeRefs.map((r) => checkCodeRef(cwd, r)))).every(Boolean);
  const cur = getEntry(s.db, e.id);
  if (!cur || cur.version !== e.version) return false;
  if (cur.status !== e.status) return ok && cur.status === 'active';
  if (ok) {
    if (cur.status === 'needs_recheck') setStatus(s.db, [e.id], 'active');
    return true;
  }
  if (cur.status === 'active') setStatus(s.db, [e.id], 'needs_recheck');
  return false;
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
  return finish(s, cwd, arbitrate(all, hits), INJECT_MAX_ENTRIES);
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
  return finish(s, cwd, arbitrate(all, hits), Infinity);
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

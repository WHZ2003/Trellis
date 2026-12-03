import { inTransaction } from '../store/changes.js';
import type { Db } from '../store/db.js';
import { checkCodeRefSync, looksSecret, pathKey } from './match.js';
import {
  createProposal, getEntry, getProposal, insertVersion, listEntries, resolveProposal, setPinned, setStatus,
  type EntryPatch,
} from './store.js';
import type { MemoryEntry, MemoryProposal } from './types.js';

/** Edits or proposal fields the user sent were not acceptable (the HTTP layer answers 400). */
export class MemoryValidationError extends Error {}

const LIMITS = { title: 200, body: 8000, items: 20, item: 300, pair: 2000 };
const LIVE = ['active', 'needs_recheck'] as const;
const PAGE = 1000;

/**
 * Archives this task's live graph-scope entries. When `interactive` and there were any, opens one promote proposal
 * (entryIds = those entries, detail.checked = the corrections among them) and returns it; otherwise null.
 */
export function endTaskMemory(db: Db, taskId: string, o: { interactive: boolean }): MemoryProposal | null {
  return inTransaction(db, () => {
    const live = listEntries(db, { scope: 'graph', taskId, statuses: [...LIVE], limit: PAGE });
    if (live.length === 0) return null;
    const ids = live.map((e) => e.id);
    setStatus(db, ids, 'archived');
    if (!o.interactive) return null;
    return createProposal(db, {
      kind: 'promote', taskId, entryIds: ids,
      detail: { checked: live.filter((e) => e.type === 'correction').map((e) => e.id) },
    });
  });
}

/** The live entries of this task written by these nodes become quarantined (hidden from selection); returns how many. */
export function quarantineNodes(db: Db, taskId: string, nodeIds: string[]): number {
  const from = new Set(nodeIds);
  return inTransaction(db, () => {
    const ids = listEntries(db, { taskId, statuses: [...LIVE], limit: PAGE })
      .filter((e) => e.source.nodeId !== null && from.has(e.source.nodeId)).map((e) => e.id);
    if (ids.length > 0) setStatus(db, ids, 'quarantined');
    return ids.length;
  });
}

/**
 * Re-checks, in `root`, the code refs of the entries visible to the task whose refs name a changed file. An active entry
 * with a failing ref becomes needs_recheck (`stale`); a needs_recheck entry whose refs all pass is active again
 * (`restored`). Other statuses are untouched.
 */
export function markStale(db: Db, taskId: string, changedFiles: string[], root: string): { stale: string[]; restored: string[] } {
  const changed = new Set(changedFiles.map(pathKey));
  const stale: string[] = [];
  const restored: string[] = [];
  inTransaction(db, () => {
    for (const e of listEntries(db, { visibleTo: taskId, statuses: [...LIVE], limit: PAGE })) {
      if (!e.codeRefs.some((r) => changed.has(pathKey(r.file)))) continue;
      const ok = e.codeRefs.every((r) => checkCodeRefSync(root, r));
      if (e.status === 'active' && !ok) { setStatus(db, [e.id], 'needs_recheck'); stale.push(e.id); }
      else if (e.status === 'needs_recheck' && ok) { setStatus(db, [e.id], 'active'); restored.push(e.id); }
    }
  });
  return { stale, restored };
}

export interface EntryEdit { title?: string; body?: string; wrong?: string; right?: string; paths?: string[]; symbols?: string[]; keywords?: string[] }
export type ProposalAction =
  | { action: 'reject' }
  | { action: 'accept'; entryIds?: string[]; resolution?: 'keep_correction' | 'use_agent'; fields?: EntryEdit };
export type EntryAction = { action: 'archive' | 'restore' | 'pin' | 'unpin' } | { action: 'edit'; fields: EntryEdit };

function checkText(label: string, text: unknown, max: number, nonEmpty: boolean): void {
  if (typeof text !== 'string') throw new MemoryValidationError(`${label} must be text`);
  if (nonEmpty && text.trim() === '') throw new MemoryValidationError(`${label} must not be empty`);
  if (text.length > max) throw new MemoryValidationError(`${label} is longer than ${max} characters`);
  if (looksSecret(text)) throw new MemoryValidationError(`${label} looks like it contains a secret; it was not saved`);
}

function checkList(label: string, list: unknown): string[] {
  if (!Array.isArray(list)) throw new MemoryValidationError(`${label} must be a list`);
  if (list.length > LIMITS.items) throw new MemoryValidationError(`${label} has more than ${LIMITS.items} items`);
  for (const x of list) checkText(`an item of ${label}`, x, LIMITS.item, false);
  return list as string[];
}

/** Validates a user edit and turns it into a patch of the entry (trigger lists left out keep their value). */
function editPatch(e: MemoryEntry, f: EntryEdit): EntryPatch {
  const patch: EntryPatch = {};
  if (f.title !== undefined) { checkText('title', f.title, LIMITS.title, true); patch.title = f.title; }
  if (f.body !== undefined) { checkText('body', f.body, LIMITS.body, false); patch.body = f.body; }
  if (f.wrong !== undefined || f.right !== undefined) {
    if (e.type !== 'correction' || !e.correction) throw new MemoryValidationError('only a correction has wrong and right');
    const wrong = f.wrong ?? e.correction.wrong;
    const right = f.right ?? e.correction.right;
    checkText('wrong', wrong, LIMITS.pair, true);
    checkText('right', right, LIMITS.pair, true);
    patch.correction = { wrong, right };
  }
  if (f.paths !== undefined || f.symbols !== undefined || f.keywords !== undefined) {
    patch.triggers = {
      paths: f.paths !== undefined ? checkList('paths', f.paths) : e.triggers.paths,
      symbols: f.symbols !== undefined ? checkList('symbols', f.symbols) : e.triggers.symbols,
      keywords: f.keywords !== undefined ? checkList('keywords', f.keywords) : e.triggers.keywords,
    };
  }
  return patch;
}

/**
 * Applies the user's decision on a proposal, in one transaction; throws ProposalClosedError if it is not open.
 * promote: the chosen entries (default: those the proposal lists as checked) get a project-scope version, trust unchanged.
 * conflict: keep_correction archives the agent entry; use_agent activates it and archives the correction (the user chose the node's statement; a recheck must not revive it).
 * invalidate: accepting archives the entry. merge: applied by the curator, not here yet.
 */
export function applyProposal(db: Db, id: string, a: ProposalAction): MemoryProposal {
  return inTransaction(db, () => {
    const p = getProposal(db, id);
    if (!p) throw new Error(`memory proposal not found: ${id}`);
    if (a.action === 'reject') return resolveProposal(db, id, 'rejected');
    if (p.status !== 'open') return resolveProposal(db, id, 'accepted'); // throws ProposalClosedError
    const detail = (p.detail ?? {}) as Record<string, unknown>;
    if (p.kind === 'promote') {
      const checked = Array.isArray(detail.checked) ? detail.checked as string[] : [];
      const chosen = a.entryIds ?? checked;
      const bad = chosen.filter((x) => !p.entryIds.includes(x));
      if (bad.length > 0) throw new Error(`entries not in this proposal: ${bad.join(', ')}`);
      for (const eid of new Set(chosen)) insertVersion(db, eid, { scope: 'project', status: 'active' }, 'kernel');
    } else if (p.kind === 'conflict') {
      if (a.resolution !== 'keep_correction' && a.resolution !== 'use_agent') throw new Error('a conflict needs a resolution: keep_correction or use_agent');
      const correctionId = String(detail.correctionId ?? '');
      const agentId = String(detail.agentEntryId ?? '');
      if (a.resolution === 'keep_correction') setStatus(db, [agentId], 'archived');
      else { setStatus(db, [agentId], 'active'); setStatus(db, [correctionId], 'archived'); }
    } else if (p.kind === 'invalidate') {
      setStatus(db, p.entryIds, 'archived');
    } else {
      throw new Error('merge proposals are applied by the curator (not yet available)');
    }
    return resolveProposal(db, id, 'accepted');
  });
}

/**
 * The user's action on an entry. restore: quarantined, archived or needs_recheck becomes active (else it throws).
 * edit: writes a new user_verified version.
 */
export function entryAction(db: Db, id: string, a: EntryAction): MemoryEntry {
  return inTransaction(db, () => {
    const e = getEntry(db, id);
    if (!e) throw new Error(`memory entry not found: ${id}`);
    switch (a.action) {
      case 'archive': setStatus(db, [id], 'archived'); break;
      case 'restore':
        if (e.status !== 'quarantined' && e.status !== 'archived' && e.status !== 'needs_recheck') throw new Error(`entry ${id} is ${e.status}; it cannot be restored`);
        setStatus(db, [id], 'active');
        break;
      case 'pin': setPinned(db, id, true); break;
      case 'unpin': setPinned(db, id, false); break;
      case 'edit': return insertVersion(db, id, editPatch(e, a.fields), 'user');
    }
    return getEntry(db, id)!;
  });
}

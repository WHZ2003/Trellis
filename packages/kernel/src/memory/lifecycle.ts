import fs from 'node:fs';
import { inTransaction } from '../store/changes.js';
import type { Db } from '../store/db.js';
import { listNodes } from '../store/repo.js';
import { checkCodeRefSync, looksSecret, pathKey, repinCodeRefs } from './match.js';
import {
  createProposal, getEntry, getProposal, insertEntry, insertVersion, listEntries, listProposals, promoteEntry, resolveProposal, setPinned, setStatus,
  type EntryFilter, type EntryPatch,
} from './store.js';
import type { CodeRef, MemoryEntry, MemoryProposal } from './types.js';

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

/**
 * The live entries of this task written by these nodes become quarantined (hidden from selection); returns how many.
 * User-verified entries (the user's own corrections saved on such a node, and entries the user edited) are never
 * quarantined: reverting a node's work does not take back what the user said.
 */
export function quarantineNodes(db: Db, taskId: string, nodeIds: string[]): number {
  const from = new Set(nodeIds);
  return inTransaction(db, () => {
    const ids = listAll(db, { taskId, statuses: [...LIVE] })
      .filter((e) => e.trust !== 'user_verified' && e.source.nodeId !== null && from.has(e.source.nodeId)).map((e) => e.id);
    if (ids.length > 0) setStatus(db, ids, 'quarantined');
    return ids.length;
  });
}

/** Every latest entry matching the filter, paged through listEntries (newest first). */
function listAll(db: Db, f: EntryFilter): MemoryEntry[] {
  const out: MemoryEntry[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = listEntries(db, { ...f, limit: PAGE, offset });
    out.push(...page);
    if (page.length < PAGE) return out;
  }
}

/** Moves each entry between active and needs_recheck by whether its code refs hold in root; other entries are untouched. */
function recheck(db: Db, entries: MemoryEntry[], root: string): { stale: string[]; restored: string[] } {
  const stale: string[] = [];
  const restored: string[] = [];
  inTransaction(db, () => {
    for (const e of entries) {
      if (e.codeRefs.length === 0) continue;
      const ok = e.codeRefs.every((r) => checkCodeRefSync(root, r));
      if (e.status === 'active' && !ok) { setStatus(db, [e.id], 'needs_recheck'); stale.push(e.id); }
      else if (e.status === 'needs_recheck' && ok) { setStatus(db, [e.id], 'active'); restored.push(e.id); }
    }
  });
  return { stale, restored };
}

/**
 * After a merge inside the task: re-checks, in `root` (the parent's worktree), the code refs of this task's live
 * graph-scope entries whose refs name a changed file. An active entry with a failing ref becomes needs_recheck (`stale`);
 * a needs_recheck entry whose refs all pass is active again (`restored`). Project entries are not touched: a merge
 * inside one task says nothing about the repository (they are re-checked at the start of a run).
 */
export function markStale(db: Db, taskId: string, changedFiles: string[], root: string): { stale: string[]; restored: string[] } {
  const changed = new Set(changedFiles.map(pathKey));
  const hit = listAll(db, { scope: 'graph', taskId, statuses: [...LIVE] })
    .filter((e) => e.codeRefs.some((r) => changed.has(pathKey(r.file))));
  return recheck(db, hit, root);
}

/**
 * At the start of a run: re-checks the code refs of every live project-scope entry in the repository's working tree.
 * Active entries whose refs fail there become needs_recheck (`stale`); needs_recheck entries whose refs all pass there
 * are active again (`restored`). Entries without code refs are untouched.
 */
export function recheckProjectEntries(db: Db, repoPath: string): { stale: string[]; restored: string[] } {
  return recheck(db, listAll(db, { scope: 'project', statuses: [...LIVE] }), repoPath);
}

export interface EntryEdit { title?: string; body?: string; wrong?: string; right?: string; paths?: string[]; symbols?: string[]; keywords?: string[] }
export type ProposalAction =
  | { action: 'reject' }
  | { action: 'accept'; entryIds?: string[]; resolution?: 'keep_correction' | 'use_agent'; fields?: EntryEdit };
/** confirm and reject apply to a provisional decision only. */
export type EntryAction = { action: 'archive' | 'restore' | 'pin' | 'unpin' | 'confirm' | 'reject' } | { action: 'edit'; fields: EntryEdit };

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

function applyMerge(db: Db, p: MemoryProposal, detail: Record<string, unknown>, fields: EntryEdit | undefined): void {
  const members = p.entryIds.map((id) => {
    const e = getEntry(db, id);
    if (!e) throw new MemoryValidationError(`entry ${id} no longer exists`);
    return e;
  });
  const first = members[0];
  if (!first) throw new MemoryValidationError('the merge proposal has no entries');
  for (const e of members) {
    if (e.type !== first.type) throw new MemoryValidationError(`entry ${e.id} is a ${e.type}, not a ${first.type}`);
    if (e.status === 'quarantined' || e.status === 'superseded') throw new MemoryValidationError(`entry ${e.id} is ${e.status}; it cannot be merged`);
  }
  const merged = (typeof detail.merged === 'object' && detail.merged !== null ? detail.merged : {}) as Record<string, unknown>;
  const f = { ...merged, ...(fields ?? {}) } as EntryEdit;
  checkText('title', f.title, LIMITS.title, true);
  checkText('body', f.body, LIMITS.body, false);
  let correction: { wrong: string; right: string } | undefined;
  if (first.type === 'correction') {
    checkText('wrong', f.wrong, LIMITS.pair, true);
    checkText('right', f.right, LIMITS.pair, true);
    correction = { wrong: f.wrong as string, right: f.right as string };
  }
  const triggers = {
    paths: checkList('paths', f.paths ?? []), symbols: checkList('symbols', f.symbols ?? []), keywords: checkList('keywords', f.keywords ?? []),
  };
  const refs = new Map<string, CodeRef>();
  for (const e of members) for (const r of e.codeRefs) refs.set(`${r.file}\0${r.symbol}`, r);
  const entry = insertEntry(db, {
    type: first.type, scope: members.some((e) => e.scope === 'project') ? 'project' : 'graph', taskId: p.taskId,
    title: f.title as string, body: f.body as string, ...(correction ? { correction } : {}), triggers, codeRefs: [...refs.values()],
    supersedes: members.map((e) => e.id), source: { nodeId: null, nodeKey: null, cli: null, sessionId: null, userWords: null },
  }, 'user');
  const anyActive = members.some((e) => e.status === 'active');
  setStatus(db, members.map((e) => e.id), 'superseded');
  if (!anyActive) setStatus(db, [entry.id], 'archived');
}

/**
 * Applies the user's decision on a proposal, in one transaction; throws ProposalClosedError if it is not open.
 * promote: the chosen entries (default: those the proposal lists as checked) get a project-scope version, trust unchanged;
 * those superseded or quarantined meanwhile are skipped.
 * conflict: keep_correction archives the agent entry; use_agent activates it and archives the correction (the user chose the node's statement; a recheck must not revive it).
 * invalidate: accepting archives the entry.
 * merge: the members (same type, none quarantined or superseded) are superseded by one new user_verified entry written from
 * detail.merged with the user's fields over it; it takes the members' code refs, is project scope if any member is, and is
 * archived at once when no member was active.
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
      if (bad.length > 0) throw new MemoryValidationError(`entries not in this proposal: ${bad.join(', ')}`);
      for (const eid of new Set(chosen)) {
        const st = getEntry(db, eid)?.status;
        if (st === 'superseded' || st === 'quarantined') continue; // replaced or hidden meanwhile: do not revive it
        insertVersion(db, eid, { scope: 'project', status: 'active' }, 'kernel');
      }
    } else if (p.kind === 'conflict') {
      if (a.resolution !== 'keep_correction' && a.resolution !== 'use_agent') throw new MemoryValidationError('a conflict needs a resolution: keep_correction or use_agent');
      const correctionId = String(detail.correctionId ?? '');
      const agentId = String(detail.agentEntryId ?? '');
      if (a.resolution === 'keep_correction') setStatus(db, [agentId], 'archived');
      else { setStatus(db, [agentId], 'active'); setStatus(db, [correctionId], 'archived'); }
    } else if (p.kind === 'invalidate') {
      setStatus(db, p.entryIds, 'archived');
    } else {
      applyMerge(db, p, detail, a.fields);
    }
    return resolveProposal(db, id, 'accepted');
  });
}

const isDir = (p: string): boolean => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;

/**
 * The code an entry's refs are pinned to again: for a graph entry of a task whose master worktree still exists, that
 * worktree (the task's merged code, the one its nodes and its merge-time check verify against; the task's changes are
 * not in the repository yet); otherwise the repository's working tree.
 */
function pinRoot(db: Db, e: MemoryEntry, repoPath: string): string {
  if (e.scope !== 'graph' || e.taskId === null) return repoPath;
  const master = listNodes(db, e.taskId).find((n) => n.parentId === null);
  return master && master.cwd !== '' && isDir(master.cwd) ? master.cwd : repoPath;
}

/**
 * The user's action on an entry. Restore and edit of a needs_recheck entry pin its code refs again (see repinCodeRefs)
 * to the code it is checked against (pinRoot: the task's worktree for a graph entry of a task, else the repository), so
 * that a stale entry the user vouches for is injectable again; other entries keep their refs, which still hold.
 * restore: a quarantined, archived or needs_recheck entry gets a new version (by the kernel, trust unchanged), status
 * active (else it throws).
 * confirm: a provisional decision becomes user_verified (active); reject: it is archived. Any other entry is refused.
 * edit: writes a new user_verified version; a needs_recheck entry becomes active, any other status is kept (an edit does
 * not revive an archived or quarantined entry).
 */
export function entryAction(db: Db, id: string, a: EntryAction, o: { repoPath: string }): MemoryEntry {
  return inTransaction(db, () => {
    const e = getEntry(db, id);
    if (!e) throw new Error(`memory entry not found: ${id}`);
    const refs = (): CodeRef[] => (e.status === 'needs_recheck' ? repinCodeRefs(pinRoot(db, e, o.repoPath), e.codeRefs) : e.codeRefs);
    switch (a.action) {
      case 'archive': setStatus(db, [id], 'archived'); break;
      case 'restore':
        if (e.status !== 'quarantined' && e.status !== 'archived' && e.status !== 'needs_recheck') throw new MemoryValidationError(`entry ${id} is ${e.status}; it cannot be restored`);
        return insertVersion(db, id, { codeRefs: refs(), status: 'active' }, 'kernel');
      case 'confirm':
      case 'reject': {
        if (e.type !== 'decision' || e.trust !== 'provisional') throw new MemoryValidationError(`entry ${id} is not a provisional decision; only those can be confirmed or rejected`);
        if (e.status !== 'active' && e.status !== 'needs_recheck') throw new MemoryValidationError(`entry ${id} is ${e.status}; it cannot be confirmed or rejected`);
        const open = listProposals(db, { status: 'open', kind: 'conflict' }).filter((p) => p.entryIds.includes(id));
        if (a.action === 'reject') {
          setStatus(db, [id], 'archived');
          for (const p of open) resolveProposal(db, p.id, 'rejected'); // settled for the correction
          break;
        }
        if (open.length > 0) {
          const c = String((open[0]!.detail as { correctionId?: string } | null)?.correctionId ?? open[0]!.entryIds[0]);
          throw new MemoryValidationError(`this decision conflicts with user-verified correction ${c}; resolve the conflict first`);
        }
        return promoteEntry(db, id, 'user_verified', { status: 'active' }, 'user');
      }
      case 'pin': setPinned(db, id, true); break;
      case 'unpin': setPinned(db, id, false); break;
      case 'edit': {
        const patch: EntryPatch = { ...editPatch(e, a.fields), codeRefs: refs() };
        if (e.status === 'needs_recheck') patch.status = 'active';
        return insertVersion(db, id, patch, 'user');
      }
    }
    return getEntry(db, id)!;
  });
}

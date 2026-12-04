import { CardStateError, CardValidationError, type CardService } from '../memory/cards.js';
import {
  entryAction, applyProposal, MemoryValidationError, type EntryAction, type EntryEdit, type ProposalAction,
} from '../memory/lifecycle.js';
import {
  countEntries, getCard, getEntry, getProposal, listCards, listEntries, listProposals, listReads, listVersions, ProposalClosedError,
  type EntryFilter,
} from '../memory/store.js';
import type { CardDraft, EntryStatus, EntryType, MemoryProposal, Scope, Trust } from '../memory/types.js';
import type { Db } from '../store/db.js';
import { getNode, getTask } from '../store/repo.js';
import type { NodeMemoryView, ProposalView } from './apiTypes.js';
import type { TaskRunnerApi } from './runnerApi.js';
import { BadRequestError } from './taskRunner.js';

interface Req { method: string; query: URLSearchParams; body: Buffer }
interface Res { status: number; body: unknown }
export interface MemoryRouteDeps {
  db: Db; runner: TaskRunnerApi; cards?: CardService | undefined;
  /** The repository whose working tree restored and edited entries are pinned to again. */
  repoPath: string;
}

const TYPES: readonly EntryType[] = ['correction', 'decision', 'fact', 'note'];
const STATUSES: readonly EntryStatus[] = ['active', 'needs_recheck', 'superseded', 'quarantined', 'archived'];
const TRUSTS: readonly Trust[] = ['user_verified', 'agent', 'provisional'];
const SCOPES: readonly Scope[] = ['graph', 'project'];
const PROPOSAL_STATUSES: readonly MemoryProposal['status'][] = ['open', 'accepted', 'rejected'];
const ENTRY_ACTIONS = ['archive', 'restore', 'pin', 'unpin', 'edit', 'confirm', 'reject'] as const;
const TEXT_MAX = 20_000;
const MAX_LIMIT = 1000;
const DEFAULT_LIMIT = 200;

const ok = (body: unknown): Res => ({ status: 200, body });
const fail = (status: number, error: string): Res => ({ status, body: { error } });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function jsonBody(body: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString('utf8')); } catch { throw new BadRequestError('the body is not valid JSON'); }
  if (!isObject(parsed)) throw new BadRequestError('the body must be a JSON object');
  return parsed;
}

/** A comma-separated query parameter checked against the allowed values; undefined when absent. */
function listParam<T extends string>(q: URLSearchParams, name: string, allowed: readonly T[]): T[] | undefined {
  const raw = q.get(name);
  if (raw === null) return undefined;
  const items = raw.split(',');
  for (const item of items) {
    if (!(allowed as readonly string[]).includes(item)) throw new BadRequestError(`${name} must be a comma-separated list of ${allowed.join(', ')}`);
  }
  return items as T[];
}

/** An integer query parameter within [min, max]; undefined when absent. */
function intParam(q: URLSearchParams, name: string, min: number, max: number): number | undefined {
  const raw = q.get(name);
  if (raw === null) return undefined;
  const n = /^\d{1,15}$/.test(raw) ? Number(raw) : NaN;
  if (!(n >= min && n <= max)) throw new BadRequestError(`${name} must be an integer from ${min} to ${max}`);
  return n;
}

function stringList(label: string, v: unknown): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new BadRequestError(`${label} must be a list of strings`);
  return v as string[];
}

/** The fields of an edit; the service judges their content, this only checks their shapes. */
function editFields(v: unknown): EntryEdit {
  if (!isObject(v)) throw new BadRequestError('fields must be an object');
  const out: EntryEdit = {};
  for (const k of ['title', 'body', 'wrong', 'right'] as const) {
    const x = v[k];
    if (x === undefined) continue;
    if (typeof x !== 'string') throw new BadRequestError(`${k} must be text`);
    out[k] = x;
  }
  for (const k of ['paths', 'symbols', 'keywords'] as const) {
    if (v[k] !== undefined) out[k] = stringList(k, v[k]);
  }
  return out;
}

function entryActionBody(b: Record<string, unknown>): EntryAction {
  const action = b.action;
  if (typeof action !== 'string' || !(ENTRY_ACTIONS as readonly string[]).includes(action)) {
    throw new BadRequestError(`action must be one of ${ENTRY_ACTIONS.join(', ')}`);
  }
  if (action === 'edit') return { action, fields: editFields(b.fields) };
  return { action } as EntryAction;
}

function proposalActionBody(b: Record<string, unknown>): ProposalAction {
  if (b.action === 'reject') return { action: 'reject' };
  if (b.action !== 'accept') throw new BadRequestError('action must be accept or reject');
  const out: Extract<ProposalAction, { action: 'accept' }> = { action: 'accept' };
  if (b.entryIds !== undefined) out.entryIds = stringList('entryIds', b.entryIds);
  if (b.resolution !== undefined) {
    if (b.resolution !== 'keep_correction' && b.resolution !== 'use_agent') throw new BadRequestError('resolution must be keep_correction or use_agent');
    out.resolution = b.resolution;
  }
  if (b.fields !== undefined) out.fields = editFields(b.fields);
  return out;
}

function draftBody(b: Record<string, unknown>): CardDraft {
  for (const k of ['wrong', 'right'] as const) if (typeof b[k] !== 'string') throw new BadRequestError(`${k} must be text`);
  if (b.scope !== 'graph' && b.scope !== 'project') throw new BadRequestError('scope must be graph or project');
  return {
    wrong: b.wrong as string, right: b.right as string, paths: stringList('paths', b.paths), symbols: stringList('symbols', b.symbols),
    keywords: stringList('keywords', b.keywords), scope: b.scope,
  };
}

function entriesList(db: Db, q: URLSearchParams): Res {
  const filter: EntryFilter = {};
  const types = listParam(q, 'type', TYPES);
  const statuses = listParam(q, 'status', STATUSES);
  const trusts = listParam(q, 'trust', TRUSTS);
  const scope = listParam(q, 'scope', SCOPES);
  if (scope && scope.length > 1) throw new BadRequestError('scope takes one value');
  if (types) filter.types = types;
  if (statuses) filter.statuses = statuses;
  if (trusts) filter.trusts = trusts;
  if (scope?.[0]) filter.scope = scope[0];
  const task = q.get('task');
  if (task !== null) filter.visibleTo = task;
  const text = q.get('q');
  if (text !== null) filter.query = text;
  const limit = intParam(q, 'limit', 1, MAX_LIMIT) ?? DEFAULT_LIMIT;
  const offset = intParam(q, 'offset', 0, Number.MAX_SAFE_INTEGER) ?? 0;
  return ok({ entries: listEntries(db, { ...filter, limit, offset }), total: countEntries(db, filter) });
}

function proposalsList(db: Db, q: URLSearchParams): Res {
  const raw = q.get('status') ?? 'open';
  if (!(PROPOSAL_STATUSES as readonly string[]).includes(raw)) throw new BadRequestError(`status must be one of ${PROPOSAL_STATUSES.join(', ')}`);
  const views: ProposalView[] = listProposals(db, { status: raw as MemoryProposal['status'] }).map((p) => ({
    ...p, entries: p.entryIds.flatMap((id) => { const e = getEntry(db, id); return e ? [e] : []; }),
  }));
  return ok(views);
}

function nodeMemory(db: Db, nodeId: string): Res {
  const reads = listReads(db, { nodeId }).flatMap((r) => {
    const e = getEntry(db, r.entryId);
    return e ? [{ ...r, title: e.title, trust: e.trust }] : [];
  });
  const view: NodeMemoryView = {
    reads, written: listEntries(db, { sourceNodeId: nodeId, limit: MAX_LIMIT }), cards: listCards(db, { nodeId }),
  };
  return ok(view);
}

/** Maps the memory layer's own errors by type; anything else is left to the caller. */
function mapError(e: unknown): Res | null {
  if (e instanceof BadRequestError || e instanceof MemoryValidationError || e instanceof CardValidationError) return fail(400, e.message);
  if (e instanceof CardStateError || e instanceof ProposalClosedError) return fail(409, e.message);
  return null;
}

/**
 * The memory routes: `/api/memory/...`, `/api/nodes/:id/memory` and `/api/nodes/:id/memory-cards`. `seg` is the decoded
 * path (starting with `api`). Validation errors are 400, closed or wrong-state targets 409, unknown ones 404.
 */
export async function handleMemoryRoute(deps: MemoryRouteDeps, req: Req, seg: string[]): Promise<Res> {
  try {
    return await route(deps, req, seg);
  } catch (e) {
    const mapped = mapError(e);
    if (mapped) return mapped;
    throw e;
  }
}

async function route(deps: MemoryRouteDeps, req: Req, seg: string[]): Promise<Res> {
  const { db } = deps;
  const { method } = req;
  const readOnly = method === 'GET' || method === 'HEAD';
  const [, a, b, c, d] = seg;
  const noCards = (): Res => fail(503, 'memory cards are not available');

  if (a === 'nodes') {
    // /api/nodes/:id/memory and /api/nodes/:id/memory-cards
    if (seg.length !== 4 || b === undefined) return fail(404, 'not found');
    if (c === 'memory') {
      if (!readOnly) return fail(405, 'method not allowed');
      return getNode(db, b) ? nodeMemory(db, b) : fail(404, 'node not found');
    }
    if (method !== 'POST') return fail(405, 'method not allowed');
    if (!deps.cards) return noCards();
    if (!getNode(db, b)) return fail(404, 'node not found');
    const body = jsonBody(req.body);
    if (typeof body.text !== 'string' || body.text.trim() === '') throw new BadRequestError('text must be a non-empty string');
    if (body.text.length > TEXT_MAX) throw new BadRequestError(`text must be at most ${TEXT_MAX} characters`);
    const anchor = body.anchorSeq;
    if (anchor !== undefined && anchor !== null && !(typeof anchor === 'number' && Number.isInteger(anchor) && anchor >= 0)) {
      throw new BadRequestError('anchorSeq must be a non-negative integer');
    }
    return ok(deps.cards.remember({ nodeId: b, text: body.text, anchorSeq: anchor ?? null }));
  }

  if (b === 'entries' && seg.length === 3) {
    if (!readOnly) return fail(405, 'method not allowed');
    return entriesList(db, req.query);
  }
  if (b === 'entries' && c !== undefined && seg.length === 4) {
    if (!readOnly) return fail(405, 'method not allowed');
    const entry = getEntry(db, c);
    return entry ? ok({ entry, versions: listVersions(db, c), reads: listReads(db, { entryId: c }) }) : fail(404, 'memory entry not found');
  }
  if (b === 'entries' && c !== undefined && d === 'actions' && seg.length === 5) {
    if (method !== 'POST') return fail(405, 'method not allowed');
    if (!getEntry(db, c)) return fail(404, 'memory entry not found');
    return ok(entryAction(db, c, entryActionBody(jsonBody(req.body)), { repoPath: deps.repoPath }));
  }
  if (b === 'proposals' && seg.length === 3) {
    if (!readOnly) return fail(405, 'method not allowed');
    return proposalsList(db, req.query);
  }
  if (b === 'proposals' && c !== undefined && seg.length === 4) {
    if (method !== 'POST') return fail(405, 'method not allowed');
    if (!getProposal(db, c)) return fail(404, 'memory proposal not found');
    return ok(applyProposal(db, c, proposalActionBody(jsonBody(req.body))));
  }
  if (b === 'cards' && c !== undefined && (d === 'save' || d === 'ignore') && seg.length === 5) {
    if (method !== 'POST') return fail(405, 'method not allowed');
    if (!deps.cards) return noCards();
    const card = getCard(db, c);
    if (!card) return fail(404, 'memory card not found');
    if (d === 'ignore') return ok(deps.cards.ignore(c));
    const draft = draftBody(jsonBody(req.body));
    // Running = the runner still holds the task and its record says so: once the task has ended (its graph entries are
    // archived right after), a graph-scope save would be lost.
    const taskRunning = deps.runner.running().includes(card.taskId) && getTask(db, card.taskId)?.status === 'running';
    // A state conflict, not a bad field (the brief asks for 409): the service would refuse it as a validation error.
    if (draft.scope === 'graph' && !taskRunning) {
      return fail(409, 'the task is no longer running, so this cannot be saved for this graph only; save it as long-term memory instead');
    }
    return ok(await deps.cards.save(c, draft, { taskRunning }));
  }
  return fail(404, 'not found');
}

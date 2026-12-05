import type { ControlReply, GraphControl, RerunEdits, RetuneEdits } from '../graph/control.js';
import { computeGraphMetricsForTask } from '../graph/metrics.js';
import { createModelCatalog, type CatalogSource } from '../models/catalog.js';
import type { Db } from '../store/db.js';
import { getNode, getTask, listEventsBefore, listEventsPage, RequestClosedError, setTaskArchived } from '../store/repo.js';
import type { HumanResponse } from '../human/uiChannel.js';
import type { EventsPage, NewTaskRequest, SessionInfo } from './apiTypes.js';
import type { CardService } from '../memory/cards.js';
import { nodeDiff } from './diff.js';
import { handleMemoryRoute } from './memoryRoutes.js';
import { handleReviewRoute } from './reviewRoutes.js';
import { handleRolesRoute } from './rolesRoutes.js';
import type { TaskRunnerApi } from './runnerApi.js';
import { listTaskSummaries, taskSnapshot } from './snapshot.js';
import { BadRequestError, ConflictError } from './taskRunner.js';

export interface RouteRequest { method: string; pathname: string; query: URLSearchParams; body: Buffer }
export interface RouteResponse { status: number; body: unknown }

export interface RouteDeps {
  db: Db; repoPath: string; runner: TaskRunnerApi; serverId: string;
  /** Drafts memory cards from the messages the user sends to nodes. */
  cards?: CardService;
  /** The models and efforts the CLIs offer; left out, only the built-in values are served (tests). */
  catalog?: CatalogSource;
  /** How long a request waits for the running task to answer before it is told the answer is queued. */
  replyTimeoutMs?: number;
}

export const DEFAULT_REPLY_TIMEOUT_MS = 5000;
const QUEUED_TEXT = 'queued — the node will act on it when its current step ends';
const ACTIONS = ['pause', 'resume', 'message', 'rerun', 'retune', 'revert'] as const;
type NodeAction = (typeof ACTIONS)[number];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The JSON object in a request body; a BadRequestError otherwise. */
function jsonBody(body: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString('utf8')); } catch { throw new BadRequestError('the body is not valid JSON'); }
  if (!isObject(parsed)) throw new BadRequestError('the body must be a JSON object');
  return parsed;
}

/** The call on the task's control that a node action body asks for. */
function nodeAction(body: Record<string, unknown>): (c: GraphControl, nodeId: string) => Promise<ControlReply> {
  const action = body.action;
  if (typeof action !== 'string' || !(ACTIONS as readonly string[]).includes(action)) {
    throw new BadRequestError(`action must be one of ${ACTIONS.join(', ')}`);
  }
  switch (action as NodeAction) {
    case 'pause': return (c, id) => c.pause(id);
    case 'resume': return (c, id) => c.resume(id);
    case 'revert': return (c, id) => c.revert(id);
    case 'message': {
      const text = body.text;
      if (typeof text !== 'string' || text.trim() === '') throw new BadRequestError('message needs a non-empty text');
      return (c, id) => c.message(id, text);
    }
    case 'rerun': {
      const edits = body.edits ?? {};
      if (!isObject(edits)) throw new BadRequestError('edits must be an object');
      return (c, id) => c.rerun(id, edits as RerunEdits);
    }
    case 'retune': {
      // `model` and `effort` may be null (the default); the control checks their values.
      const edits: RetuneEdits = {};
      if ('model' in body) edits.model = body.model as string | null;
      if ('effort' in body) edits.effort = body.effort as string | null;
      return (c, id) => c.retune(id, edits);
    }
  }
}

/** `work`'s result, or null when it has not settled within `ms`; the work carries on in the background. */
async function within<T>(work: Promise<T>, ms: number): Promise<{ value: T } | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  try {
    return await Promise.race([work.then((value) => ({ value })), late]);
  } finally {
    clearTimeout(timer);
  }
}

export const DEFAULT_EVENTS_LIMIT = 200;
export const MAX_EVENTS_LIMIT = 1000;

const ok = (body: unknown): RouteResponse => ({ status: 200, body });
export const fail = (status: number, error: string): RouteResponse => ({ status, body: { error } });

/** A non-negative integer query parameter; undefined when absent, null when malformed. */
function intParam(q: URLSearchParams, name: string, min: number): number | undefined | null {
  const raw = q.get(name);
  if (raw === null) return undefined;
  if (!/^\d{1,15}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= min ? n : null;
}

/** The API: every `/api/*` request, already authenticated, ends here. */
export function createApiRoutes(deps: RouteDeps): (req: RouteRequest) => Promise<RouteResponse> {
  const { db } = deps;
  const catalog = deps.catalog ?? createModelCatalog({ loadCodex: () => Promise.reject(new Error('no catalog configured')) });
  const replyMs = deps.replyTimeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS;
  const route = async (req: RouteRequest): Promise<RouteResponse> => {
    const parts = req.pathname.split('/').filter((p) => p !== '');
    let seg: string[];
    try { seg = parts.map(decodeURIComponent); } catch { return fail(400, 'bad path'); }
    // seg[0] === 'api'
    const [, a, id, b] = seg;
    const method = req.method;
    const readOnlyRoute = (): boolean => method === 'GET' || method === 'HEAD';

    if (a === 'memory' || (a === 'nodes' && (b === 'memory' || b === 'memory-cards') && seg.length === 4)) {
      return handleMemoryRoute({ db, runner: deps.runner, cards: deps.cards, repoPath: deps.repoPath }, req, seg);
    }
    if (a === 'roles' || a === 'routes') {
      const r = await handleRolesRoute(db, req, catalog);
      if (r) return r;
    }
    if (a === 'reviews' || (a === 'tasks' && b === 'reviews')) {
      const r = handleReviewRoute(db, req, seg);
      if (r) return r;
    }
    if (a === 'session' && id === undefined) {
      if (!readOnlyRoute()) return fail(405, 'method not allowed');
      const info: SessionInfo = { serverId: deps.serverId, repoPath: deps.repoPath, running: deps.runner.running() };
      return ok(info);
    }
    if (a === 'models' && id === undefined) {
      if (!readOnlyRoute()) return fail(405, 'method not allowed');
      return ok(await catalog.get());
    }
    if (a === 'tasks' && id === undefined) {
      if (method === 'POST') {
        const started = await deps.runner.start(jsonBody(req.body) as unknown as NewTaskRequest);
        return ok(started);
      }
      if (!readOnlyRoute()) return fail(405, 'method not allowed');
      return ok(listTaskSummaries(db, deps.runner.running()));
    }
    if (a === 'tasks' && id !== undefined && b === 'cancel' && seg.length === 4) {
      if (method !== 'POST') return fail(405, 'method not allowed');
      if (!getTask(db, id)) return fail(404, 'task not found');
      return deps.runner.cancel(id) ? ok({ ok: true }) : fail(409, 'the task is not running');
    }
    if (a === 'tasks' && id !== undefined && b === 'archive' && seg.length === 4) {
      if (method !== 'POST') return fail(405, 'method not allowed');
      const archived = jsonBody(req.body).archived;
      if (typeof archived !== 'boolean') return fail(400, 'archived must be true or false');
      const task = getTask(db, id);
      if (!task) return fail(404, 'task not found');
      // A task this service runs stays in the list: hiding it would hide the run (and its open requests) from the person.
      // One still marked running that no service runs here (interrupted) can be archived like an ended one.
      if (archived && deps.runner.running().includes(id)) return fail(409, 'a running task cannot be archived');
      setTaskArchived(db, id, archived);
      return ok({ ok: true });
    }
    if (a === 'requests' && id !== undefined && seg.length === 3) {
      if (method !== 'POST') return fail(405, 'method not allowed');
      const response = jsonBody(req.body) as unknown as HumanResponse;
      // A reply of the wrong shape is the page's mistake (TypeError); anything else keeps its own course.
      const work = Promise.resolve().then(() => deps.runner.respond(id, response)).catch((e: unknown) => {
        throw e instanceof TypeError ? new BadRequestError(e.message) : e;
      });
      const done = await within(work, replyMs);
      return done ? ok({ ok: true }) : { status: 202, body: { ok: true, queued: true, text: QUEUED_TEXT } };
    }
    if (a === 'nodes' && id !== undefined && b === 'actions' && seg.length === 4) {
      if (method !== 'POST') return fail(405, 'method not allowed');
      const node = getNode(db, id);
      if (!node) return fail(404, 'node not found');
      const body = jsonBody(req.body);
      const call = nodeAction(body);
      const messageText = body.action === 'message' && typeof body.text === 'string' ? body.text : null;
      const control = deps.runner.control(node.taskId);
      if (!control) return fail(409, 'the task is not running');
      const work = call(control, id);
      const reply = await within(work, replyMs);
      if (deps.cards && messageText !== null) {
        const cards = deps.cards;
        const text = messageText;
        const toCards = (r: ControlReply): void => { if (r.ok) cards.userMessage({ taskId: node.taskId, nodeId: id, text }); };
        if (reply) toCards(reply.value);
        else void work.then(toCards, () => undefined);
      }
      return reply ? ok(reply.value) : { status: 202, body: { ok: true, queued: true, text: QUEUED_TEXT } };
    }
    if (a === 'tasks' && id !== undefined && b === undefined && seg.length === 3) {
      if (!readOnlyRoute()) return fail(405, 'method not allowed');
      const snap = taskSnapshot(db, id, deps.runner.running().includes(id));
      return snap ? ok(snap) : fail(404, 'task not found');
    }
    if (a === 'tasks' && id !== undefined && b === 'metrics' && seg.length === 4) {
      if (!readOnlyRoute()) return fail(405, 'method not allowed');
      const m = computeGraphMetricsForTask(db, id);
      return m ? ok(m) : fail(404, 'task not found');
    }
    if (a === 'nodes' && id !== undefined && b === 'events' && seg.length === 4) {
      if (!readOnlyRoute()) return fail(405, 'method not allowed');
      if (!getNode(db, id)) return fail(404, 'node not found');
      const after = intParam(req.query, 'after', 0);
      const before = intParam(req.query, 'before', 0);
      const limit = intParam(req.query, 'limit', 1);
      if (after === null) return fail(400, 'after must be a non-negative integer');
      if (before === null) return fail(400, 'before must be a non-negative integer');
      if (limit === null) return fail(400, 'limit must be a positive integer');
      if (after !== undefined && before !== undefined) return fail(400, 'after and before cannot be combined');
      const take = Math.min(limit ?? DEFAULT_EVENTS_LIMIT, MAX_EVENTS_LIMIT);
      let page: EventsPage;
      if (after === undefined) {
        // Backward paging: the tail, or the events just before `before`.
        const { events, more } = listEventsBefore(db, id, before, take);
        const first = events[0];
        page = { events, nextAfter: null, prevBefore: more && first ? first.seq : null };
      } else {
        const { events, more } = listEventsPage(db, id, after, take);
        const last = events[events.length - 1];
        page = { events, nextAfter: more && last ? last.seq : null };
      }
      return ok(page);
    }
    if (a === 'nodes' && id !== undefined && b === 'diff' && seg.length === 4) {
      if (!readOnlyRoute()) return fail(405, 'method not allowed');
      const d = await nodeDiff(db, id);
      return d ? ok(d) : fail(404, 'node not found');
    }
    return fail(404, 'not found');
  };
  return async (req) => {
    try {
      return await route(req);
    } catch (e) {
      if (e instanceof BadRequestError) return fail(400, e.message);
      if (e instanceof ConflictError) return fail(409, e.message);
      if (e instanceof RequestClosedError) return fail(409, 'request expired');
      if (e instanceof Error && e.message.startsWith('Request not found')) return fail(404, 'request not found');
      throw e;
    }
  };
}

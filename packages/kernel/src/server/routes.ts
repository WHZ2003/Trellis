import { computeGraphMetricsForTask } from '../graph/metrics.js';
import type { Db } from '../store/db.js';
import { getNode, listEventsPage } from '../store/repo.js';
import type { EventsPage, SessionInfo } from './apiTypes.js';
import { nodeDiff } from './diff.js';
import type { TaskRunnerApi } from './runnerApi.js';
import { listTaskSummaries, taskSnapshot } from './snapshot.js';

export interface RouteRequest { method: string; pathname: string; query: URLSearchParams; body: Buffer }
export interface RouteResponse { status: number; body: unknown }

export interface RouteDeps { db: Db; repoPath: string; runner: TaskRunnerApi; serverId: string }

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
  return async (req) => {
    const parts = req.pathname.split('/').filter((p) => p !== '');
    let seg: string[];
    try { seg = parts.map(decodeURIComponent); } catch { return fail(400, 'bad path'); }
    // seg[0] === 'api'
    const [, a, id, b] = seg;
    const method = req.method;
    const readOnlyRoute = (): boolean => method === 'GET' || method === 'HEAD';

    if (a === 'session' && id === undefined) {
      if (!readOnlyRoute()) return fail(405, 'method not allowed');
      const info: SessionInfo = { serverId: deps.serverId, repoPath: deps.repoPath, running: deps.runner.running() };
      return ok(info);
    }
    if (a === 'tasks' && id === undefined) {
      if (!readOnlyRoute()) return fail(405, 'method not allowed');
      return ok(listTaskSummaries(db));
    }
    if (a === 'tasks' && id !== undefined && b === undefined && seg.length === 3) {
      if (!readOnlyRoute()) return fail(405, 'method not allowed');
      const snap = taskSnapshot(db, id);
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
      const limit = intParam(req.query, 'limit', 1);
      if (after === null) return fail(400, 'after must be a non-negative integer');
      if (limit === null) return fail(400, 'limit must be a positive integer');
      const take = Math.min(limit ?? DEFAULT_EVENTS_LIMIT, MAX_EVENTS_LIMIT);
      const { events, more } = listEventsPage(db, id, after ?? 0, take);
      const last = events[events.length - 1];
      const page: EventsPage = { events, nextAfter: more && last ? last.seq : null };
      return ok(page);
    }
    if (a === 'nodes' && id !== undefined && b === 'diff' && seg.length === 4) {
      if (!readOnlyRoute()) return fail(405, 'method not allowed');
      const d = await nodeDiff(db, id);
      return d ? ok(d) : fail(404, 'node not found');
    }
    return fail(404, 'not found');
  };
}

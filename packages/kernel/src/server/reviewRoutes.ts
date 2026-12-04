import { getReview, listReviews, reviewStats, ReviewVerdictError, setFindingVerdict } from '../review/store.js';
import type { Db } from '../store/db.js';
import { getTask } from '../store/repo.js';
import { fail, type RouteRequest, type RouteResponse } from './routes.js';

const ok = (body: unknown): RouteResponse => ({ status: 200, body });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const readOnly = (m: string): boolean => m === 'GET' || m === 'HEAD';

function jsonBody(body: Buffer): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(body.toString('utf8'));
    return isObject(v) ? v : null;
  } catch { return null; }
}

/**
 * The review API (§10, D12); null when the path is not one of its own.
 * - `GET /api/tasks/:id/reviews`: every review round of the task, oldest first.
 * - `GET /api/reviews/stats`: the figures per (author, reviewer) model pair over the whole project.
 * - `PUT /api/reviews/:id/findings/:index {verdict: 'true' | 'false' | null}`: the user marks a confirmed red flag as true
 *   or a false alarm (null clears the mark); anything but a confirmed red flag is refused with 400.
 * `seg` is the decoded path, `seg[0] === 'api'`.
 */
export function handleReviewRoute(db: Db, req: RouteRequest, seg: string[]): RouteResponse | null {
  const m = req.method;
  if (seg[1] === 'tasks' && seg[3] === 'reviews' && seg.length === 4) {
    if (!readOnly(m)) return fail(405, 'method not allowed');
    const taskId = seg[2]!;
    if (!getTask(db, taskId)) return fail(404, 'task not found');
    return ok({ reviews: listReviews(db, { taskId }) });
  }
  if (seg[1] !== 'reviews') return null;
  if (seg[2] === 'stats' && seg.length === 3) {
    if (!readOnly(m)) return fail(405, 'method not allowed');
    return ok({ pairs: reviewStats(db, {}) });
  }
  if (seg.length === 5 && seg[3] === 'findings') {
    if (m !== 'PUT') return fail(405, 'method not allowed');
    const reviewId = seg[2]!;
    const raw = seg[4]!;
    if (!/^\d{1,6}$/.test(raw)) return fail(400, 'the finding index must be a non-negative integer');
    const body = jsonBody(req.body);
    if (!body) return fail(400, 'the body must be a JSON object');
    const v = body.verdict;
    if (v !== 'true' && v !== 'false' && v !== null) return fail(400, 'verdict must be "true", "false" or null');
    if (!getReview(db, reviewId)) return fail(404, 'review not found');
    try {
      return ok(setFindingVerdict(db, reviewId, Number(raw), v));
    } catch (e) {
      if (e instanceof ReviewVerdictError) return fail(400, e.message);
      throw e;
    }
  }
  return fail(404, 'not found');
}

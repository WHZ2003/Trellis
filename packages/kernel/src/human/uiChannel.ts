import type { ApprovalKind, HumanChannel, HumanContext, PlanReview } from '../graph/human.js';
import type { PlanSpec } from '../graph/plan.js';
import { inTransaction } from '../store/changes.js';
import type { Db } from '../store/db.js';
import {
  createHumanRequest, expireHumanRequest, getHumanRequest, RequestClosedError, resolveHumanRequest, type HumanRequestKind,
} from '../store/repo.js';

/** The web page's reply to a request: an answer to a question, a decision on an approval, or a plan review. */
export type HumanResponse =
  | { answer: string }
  | { approved: boolean }
  | { decision: 'approve'; plan: PlanSpec }
  | { decision: 'revise'; feedback: string };

export interface UiHumanChannel extends HumanChannel {
  /**
   * Delivers the web page's reply to an open request. Throws RequestClosedError when the request is not open (or
   * nothing in this process waits for it: it is expired then), TypeError when the reply does not fit the request's
   * kind, and an Error for an unknown id.
   */
  respond(requestId: string, response: HumanResponse): void;
}

type Waiter = (response: HumanResponse | null) => void;
/** Requests waiting for a reply in this process, per database: settle with the reply, or null once expired. */
const waitersByDb = new WeakMap<Db, Map<string, Waiter>>();

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The reply reduced to the fields of the request's kind; a TypeError when it does not fit. */
function checkResponse(kind: HumanRequestKind, r: unknown): HumanResponse {
  if (isObject(r)) {
    if (kind === 'question' && typeof r.answer === 'string') return { answer: r.answer };
    if (kind === 'approval' && typeof r.approved === 'boolean') return { approved: r.approved };
    if (kind === 'plan_review' && r.decision === 'approve' && typeof r.plan === 'object' && r.plan !== null) {
      return { decision: 'approve', plan: r.plan as PlanSpec };
    }
    if (kind === 'plan_review' && r.decision === 'revise' && typeof r.feedback === 'string') {
      return { decision: 'revise', feedback: r.feedback };
    }
  }
  const expected = kind === 'question' ? '{ answer: string }' : kind === 'approval' ? '{ approved: boolean }'
    : "{ decision: 'approve', plan } or { decision: 'revise', feedback: string }";
  throw new TypeError(`a ${kind} request takes ${expected}`);
}

/**
 * The web-backed channel: each question, approval and plan review is stored as an open human request and waits for
 * `respond`. When the asking turn ends or the run stops first (`ctx.signal`), the request expires and the call gives
 * up (`ask` null, `approve` false, `reviewPlan` rejects with RequestClosedError).
 */
export function createUiHumanChannel(db: Db): UiHumanChannel {
  const waiters = waitersByDb.get(db) ?? new Map<string, Waiter>();
  waitersByDb.set(db, waiters);

  function wait(ctx: HumanContext, input: { kind: HumanRequestKind; approvalKind?: ApprovalKind; detail: unknown }):
    Promise<{ id: string; response: HumanResponse | null }> {
    return new Promise((resolve) => {
      let onAbort = (): void => {};
      // The waiter exists before anyone hears of the request (changes are delivered after the transaction).
      const id = inTransaction(db, (): string => {
        const rec = createHumanRequest(db, { taskId: ctx.taskId, nodeId: ctx.nodeId, ...input });
        waiters.set(rec.id, (response) => {
          waiters.delete(rec.id);
          ctx.signal.removeEventListener('abort', onAbort);
          resolve({ id: rec.id, response });
        });
        return rec.id;
      });
      onAbort = () => {
        try {
          expireHumanRequest(db, id);
        } catch { /* the caller gives up all the same; a listener must not throw */ }
        waiters.get(id)?.(null);
      };
      if (!waiters.has(id)) return; // answered while it was being announced
      if (ctx.signal.aborted) onAbort();
      else ctx.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  return {
    headless: false,
    async ask(ctx, question) {
      const { response } = await wait(ctx, { kind: 'question', detail: { question } });
      return response && 'answer' in response ? response.answer : null;
    },
    async approve(ctx, kind, detail) {
      const { response } = await wait(ctx, { kind: 'approval', approvalKind: kind, detail: { text: detail } });
      return response !== null && 'approved' in response && response.approved;
    },
    async reviewPlan(ctx, plan, estimateUsd, errors): Promise<PlanReview> {
      const detail = errors === undefined ? { plan, estimateUsd } : { plan, estimateUsd, errors };
      const { id, response } = await wait(ctx, { kind: 'plan_review', detail });
      if (response === null) throw new RequestClosedError(id, 'expired');
      if ('decision' in response) return response;
      throw new TypeError(`request ${id} got a reply that is not a plan review`);
    },
    respond(requestId, response) {
      const rec = getHumanRequest(db, requestId);
      if (!rec) throw new Error(`Request not found: ${requestId}`);
      if (rec.status !== 'open') throw new RequestClosedError(requestId, rec.status);
      const reply = checkResponse(rec.kind, response);
      const waiter = waiters.get(requestId);
      if (!waiter) {
        // Left open by an earlier process: an answer would reach nobody.
        expireHumanRequest(db, requestId);
        throw new RequestClosedError(requestId, 'expired');
      }
      resolveHumanRequest(db, requestId, reply);
      waiter(reply);
    },
  };
}

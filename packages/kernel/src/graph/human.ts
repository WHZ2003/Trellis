import type { TurnOutcome } from '../core/types.js';
import { inTransaction } from '../store/changes.js';
import type { Db } from '../store/db.js';
import {
  expireHumanRequest, getNode, listHumanRequests, recordMetric, transitionNode, type HumanRequestRecord,
} from '../store/repo.js';
import type { TurnExecutor, TurnInput } from './nodeRunner.js';
import type { PlanSpec } from './plan.js';
import { HEADLESS_ANSWER } from './prompts.js';

export type ApprovalKind = 'node_add' | 'rerun' | 'replan' | 'final_merge' | 'permission';
export type PlanReview = { decision: 'approve'; plan: PlanSpec } | { decision: 'revise'; feedback: string };

/**
 * Who asks and until when: `nodeId` is the node whose turn made the request (null for the kernel's own approvals),
 * `signal` aborts when that turn ends or the run stops; the request then expires.
 */
export interface HumanContext { taskId: string; nodeId: string | null; signal: AbortSignal }

/**
 * Where approvals, plan reviews and node questions go: a person (the web page) or the headless stand-in. When
 * `ctx.signal` aborts first, `ask` resolves null, `approve` false, and `reviewPlan` rejects.
 */
export interface HumanChannel {
  readonly headless: boolean;
  ask(ctx: HumanContext, question: string): Promise<string | null>;
  approve(ctx: HumanContext, kind: ApprovalKind, detail: string): Promise<boolean>;
  /** `errors`: why the plan as last approved could not be used (the person's edit broke the plan rules). */
  reviewPlan(ctx: HumanContext, plan: PlanSpec, estimateUsd: number | null, errors?: string[]): Promise<PlanReview>;
}

/** No human present: every question gets the fixed answer, every approval but `permission` is granted, plans as submitted. */
export function headlessHuman(): HumanChannel {
  return {
    headless: true,
    ask: async () => HEADLESS_ANSWER,
    approve: async (_ctx, kind) => kind !== 'permission',
    reviewPlan: async (_ctx, plan) => ({ decision: 'approve', plan }),
  };
}

/**
 * Resolves with `p`'s value, or null as soon as `signal` aborts (also when `p` rejects because of the abort), so a
 * channel that ignores the signal cannot hold up the kernel.
 */
export function unlessAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T | null> {
  const settled = p.catch((e: unknown) => {
    if (signal.aborted) return null;
    throw e;
  });
  if (signal.aborted) return Promise.resolve(null); // `settled` cannot reject any more
  let onAbort = (): void => {};
  const aborted = new Promise<null>((resolve) => { onAbort = () => resolve(null); });
  signal.addEventListener('abort', onAbort, { once: true });
  return Promise.race([settled, aborted]).finally(() => signal.removeEventListener('abort', onAbort));
}

/**
 * A headless channel's automatic yes, recorded as `auto_approval` with the id of the node it was for (the asking node; a
 * plan's owner, the master or a delegating node). The kernel's own approvals (final merge, the master's replan) belong
 * to the task, like its other task-level metrics: no node id.
 */
const recordAuto = (db: Db, ctx: HumanContext, kind: ApprovalKind | 'plan'): void =>
  recordMetric(db, { taskId: ctx.taskId, ...(ctx.nodeId === null ? {} : { nodeId: ctx.nodeId }), kind: 'auto_approval', detail: { kind } });

/** Asks for an approval (refused once `ctx.signal` aborts); a headless channel's automatic yes is recorded (`recordAuto`). */
export async function requestApproval(
  db: Db, human: HumanChannel, ctx: HumanContext, kind: ApprovalKind, detail: string,
): Promise<boolean> {
  const approved = (await unlessAborted(human.approve(ctx, kind, detail), ctx.signal)) === true;
  if (human.headless && approved) recordAuto(db, ctx, kind);
  return approved;
}

/** Asks for a review of `plan`; null when `ctx.signal` aborts first. A headless approval is recorded (`recordAuto`). */
export async function requestPlanReview(
  db: Db, human: HumanChannel, ctx: HumanContext, plan: PlanSpec, estimateUsd: number | null, errors?: string[],
): Promise<PlanReview | null> {
  const review = await unlessAborted(human.reviewPlan(ctx, plan, estimateUsd, errors), ctx.signal);
  if (human.headless && review?.decision === 'approve') recordAuto(db, ctx, 'plan');
  return review;
}

/**
 * Binds human requests to node turns. `executor` wraps `exec`: while a node's turn runs, `signal(nodeId)` is that
 * turn's own signal (aborted with the turn's input signal, or with reason 'turn-ended' once the turn settles).
 * When a turn settles, before its outcome reaches the caller, the node's open requests are expired (except those
 * `keep` says belong to the run, R9) and a node left in `waiting_input` or `needs_attention` is moved back to
 * `running`, so the runner can carry on from `running`. `interject`, `steer`, `release` and `takeUndelivered` are passed
 * straight on to `exec` (left out when `exec` has none).
 */
export class TurnScopes {
  private readonly turns = new Map<string, AbortController>();
  readonly executor: TurnExecutor;
  private readonly keep: (r: HumanRequestRecord) => boolean;

  constructor(private readonly db: Db, exec: TurnExecutor, opts: { keep?: (r: HumanRequestRecord) => boolean } = {}) {
    const executor: TurnExecutor = { run: (input) => this.run(exec, input) };
    if (exec.interject) executor.interject = (nodeId, text) => exec.interject!(nodeId, text);
    if (exec.steer) executor.steer = (nodeId, text) => exec.steer!(nodeId, text);
    if (exec.release) executor.release = (nodeId) => exec.release!(nodeId);
    if (exec.takeUndelivered) executor.takeUndelivered = (nodeId) => exec.takeUndelivered!(nodeId);
    this.executor = executor;
    this.keep = opts.keep ?? (() => false);
  }

  /** The signal of the node's turn in flight; an aborted signal when it has none. */
  signal(nodeId: string): AbortSignal {
    return this.turns.get(nodeId)?.signal ?? AbortSignal.abort('turn-ended');
  }

  private async run(exec: TurnExecutor, input: TurnInput): Promise<TurnOutcome> {
    const { id, taskId } = input.node;
    const turn = new AbortController();
    const onAbort = (): void => turn.abort(input.signal.reason);
    if (input.signal.aborted) onAbort();
    else input.signal.addEventListener('abort', onAbort, { once: true });
    this.turns.set(id, turn);
    try {
      return await exec.run(input);
    } finally {
      input.signal.removeEventListener('abort', onAbort);
      if (this.turns.get(id) === turn) this.turns.delete(id);
      // One transaction, so nobody sees the requests expired while the node still waits.
      inTransaction(this.db, () => {
        turn.abort('turn-ended'); // channels expire the requests they wait for
        for (const r of listHumanRequests(this.db, taskId, 'open')) {
          if (r.nodeId === id && !this.keep(r)) expireHumanRequest(this.db, r.id);
        }
        const status = getNode(this.db, id)?.status;
        if (status === 'waiting_input' || status === 'needs_attention') transitionNode(this.db, id, 'running');
      });
    }
  }
}

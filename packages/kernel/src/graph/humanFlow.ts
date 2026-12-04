import { inTransaction } from '../store/changes.js';
import type { Db } from '../store/db.js';
import { expireHumanRequest, listHumanRequests, resolveHumanRequest, type HumanRequestRecord } from '../store/repo.js';
import { unlessAborted, type HumanContext } from './human.js';

/**
 * The requests a node makes that do not hold up its turn in an interactive run (R9): all but `permission`; and the
 * replan approval of a node below the master, which does not hold up the run.
 */
export type DeferredKind = 'question' | 'plan' | 'node_add' | 'rerun' | 'replan';
/** How a deferred request ended: the human's reply, the channel's error, or no reply (it expired). */
export type Outcome<T> = { value: T } | { error: string } | { expired: true };
/** What a settled request leads to: the text of the asking node's next turn, and a line for its parent's next wake-up. */
export interface Delivery { text: string; note?: string }
/** The loop event of a settled request: `apply` runs inside the loop; null means there is nothing to deliver. */
export interface HumanEvent { kind: 'human'; nodeId: string; apply: () => Delivery | null }

interface Entry { nodeId: string; kind: DeferredKind; about: string; ac: AbortController; open: boolean }

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The kind of deferred request a stored request is; null for a permission or one of the kernel's own approvals. */
function deferredKind(r: HumanRequestRecord): DeferredKind | null {
  if (r.kind === 'question') return 'question';
  if (r.kind === 'plan_review') return 'plan';
  return r.approvalKind === 'node_add' || r.approvalKind === 'rerun' || r.approvalKind === 'replan' ? r.approvalKind : null;
}

/**
 * The non-blocking human requests of an interactive run (R9). A request belongs to the run, not to the turn that
 * made it: it has its own signal, aborted when the run stops or the request is withdrawn, and it expires only then.
 * The human's reply reaches the orchestrator's loop as a HumanEvent; its `apply` decides what the asking node hears
 * at its next turn.
 */
export class HumanFlow {
  private readonly entries = new Set<Entry>();

  constructor(private readonly db: Db, private readonly taskId: string, private readonly runSignal: AbortSignal,
    private readonly push: (e: HumanEvent) => void) {}

  /**
   * Opens a request of `nodeId` and returns at once: `ask` makes it with a context bound to the run, `settle` runs in
   * the loop with its outcome. `about` describes it (the question, for a question).
   */
  open<T>(nodeId: string, kind: DeferredKind, ask: (ctx: HumanContext) => Promise<T | null>,
    settle: (o: Outcome<T>) => Delivery | null, about = ''): void {
    const ac = new AbortController();
    const entry: Entry = { nodeId, kind, about, ac, open: true };
    this.entries.add(entry);
    const signal = AbortSignal.any([this.runSignal, ac.signal]);
    let asked: Promise<T | null>;
    try {
      asked = ask({ taskId: this.taskId, nodeId, signal });
    } catch (e) {
      asked = Promise.reject(e);
    }
    void unlessAborted(asked, signal).then(
      (v): Outcome<T> => (v === null ? { expired: true } : { value: v }),
      (e: unknown): Outcome<T> => ({ error: errText(e) }),
    ).then((outcome) => {
      if (!entry.open) return;
      this.push({
        kind: 'human', nodeId,
        apply: () => {
          if (!entry.open) return null; // withdrawn after the reply came
          this.close(entry);
          return settle(outcome);
        },
      });
    });
  }

  /** True while `nodeId` (or any node) has an open request (of `kind`). */
  pending(nodeId?: string, kind?: DeferredKind): boolean {
    for (const e of this.entries) {
      if ((nodeId === undefined || e.nodeId === nodeId) && (kind === undefined || e.kind === kind)) return true;
    }
    return false;
  }

  /** True when the stored request `r` is one of the open requests here, which outlive the turn that made them. */
  keeps(r: HumanRequestRecord): boolean {
    const kind = deferredKind(r);
    return kind !== null && r.nodeId !== null && this.pending(r.nodeId, kind);
  }

  /**
   * The user's message answers the node's open question: the stored request is answered with `text`, and no other
   * answer will be delivered for it. Returns the question, or null when the node has none open.
   */
  answer(nodeId: string, text: string): string | null {
    const entry = [...this.entries].find((e) => e.nodeId === nodeId && e.kind === 'question');
    if (!entry) return null;
    this.close(entry);
    inTransaction(this.db, () => {
      const rec = listHumanRequests(this.db, this.taskId, 'open').find((r) => r.nodeId === nodeId && r.kind === 'question');
      if (rec) resolveHumanRequest(this.db, rec.id, { answer: text });
      entry.ac.abort('answered'); // the channel stops waiting; the request is closed already
    });
    return entry.about;
  }

  /**
   * Withdraws the open requests of `nodeId` (of every node when undefined): they expire, also those a channel no
   * longer watches, and nothing is delivered for them. Call it only while the node has no turn in flight.
   */
  withdraw(nodeId?: string): void {
    inTransaction(this.db, () => {
      for (const e of [...this.entries]) {
        if (nodeId !== undefined && e.nodeId !== nodeId) continue;
        this.close(e);
        e.ac.abort('withdrawn');
      }
      for (const r of listHumanRequests(this.db, this.taskId, 'open')) {
        if (r.nodeId !== null && (nodeId === undefined || r.nodeId === nodeId)) expireHumanRequest(this.db, r.id);
      }
    });
  }

  private close(e: Entry): void {
    e.open = false;
    this.entries.delete(e);
  }
}

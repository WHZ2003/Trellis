import type { Db } from '../store/db.js';
import { appendLedger } from '../store/repo.js';
import { afterReplan, isStalled, nextStall, type GraphLimits, type StallState } from './scheduler.js';

/**
 * One parent's progress bookkeeping (§7.7): what its children achieved since the last check, the stall counter,
 * and the kernel's entries in the parent's progress ledger. The orchestrator decides what a stall leads to.
 */
export class StallWatch {
  private state: StallState = { count: 0, replans: 0 };
  private done = 0;
  private merges = 0;

  constructor(private readonly db: Db, private readonly taskId: string, private readonly parentId: string,
    private readonly limits: Pick<GraphLimits, 'stallThreshold' | 'maxReplans'>) {}

  /** A child finished as done; `merged` when its branch was merged into the parent. */
  childDone(merged: boolean): void {
    this.done++;
    if (merged) this.merges++;
  }

  /**
   * Closes a round (a wake-up or replan turn of the parent): updates the stall counter from what happened since
   * the last check and the parent's own `looping` report, and writes the kernel's ledger entry. True when stalled.
   */
  endRound(round: number, agentLooping: boolean): boolean {
    const facts = { childrenFinishedDone: this.done, mergedCommits: this.merges, agentLooping };
    this.done = 0;
    this.merges = 0;
    this.state = nextStall(this.state, facts);
    const progressed = this.state.count === 0;
    const stalled = isStalled(this.state, this.limits.stallThreshold);
    const next = stalled ? (this.canReplan ? 'replan' : 'stop: no replans left')
      : progressed ? 'continue' : `watch: ${this.state.count} of ${this.limits.stallThreshold} rounds without progress`;
    appendLedger(this.db, {
      taskId: this.taskId, parentNodeId: this.parentId, round, source: 'kernel',
      entry: {
        satisfied: false, looping: !progressed || agentLooping, progressing: progressed, next,
        note: `children done: ${facts.childrenFinishedDone}; merges: ${facts.mergedCommits}; agent reported looping: ${agentLooping}`,
      },
    });
    return stalled;
  }

  get replans(): number { return this.state.replans; }
  get canReplan(): boolean { return this.state.replans < this.limits.maxReplans; }

  /** Starts a replan: the counter restarts. Returns the stall count that caused it and the replans left after it. */
  replan(): { count: number; left: number } {
    const count = this.state.count;
    this.state = afterReplan(this.state);
    return { count, left: this.limits.maxReplans - this.state.replans };
  }
}

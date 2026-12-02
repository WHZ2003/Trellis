import type { Db } from '../store/db.js';
import { appendLedger } from '../store/repo.js';
import { afterReplan, isStalled, nextStall, type GraphLimits, type StallState } from './scheduler.js';

/**
 * One parent's progress bookkeeping (§7.7): what its children achieved in the open round, the stall counter,
 * and the kernel's entries in the parent's progress ledger. The orchestrator decides what a stall leads to.
 */
export class StallWatch {
  private state: StallState = { count: 0, replans: 0 };
  private passed = 0;
  private commits = 0;

  constructor(private readonly db: Db, private readonly taskId: string, private readonly parentId: string,
    private readonly limits: Pick<GraphLimits, 'stallThreshold' | 'maxReplans'>) {}

  /**
   * A child passed its done gate: progress for the round open right now, even though its merge may wait until the
   * parent's turn ends. `committed` when the kernel committed work of the child (a commit to merge).
   */
  childPassed(committed: boolean): void {
    this.passed++;
    if (committed) this.commits++;
  }

  /**
   * Closes a round (the parent's wake-up turn ended): updates the stall counter from what happened in the round and
   * the parent's own `looping` report, and writes the kernel's ledger entry. True when stalled.
   */
  endRound(round: number, agentLooping: boolean): boolean {
    const facts = { childrenFinishedDone: this.passed, mergedCommits: this.commits, agentLooping };
    this.passed = 0;
    this.commits = 0;
    this.state = nextStall(this.state, facts);
    const progressed = this.state.count === 0;
    const stalled = isStalled(this.state, this.limits.stallThreshold);
    const next = stalled ? (this.canReplan ? 'replan' : 'stop: no replans left')
      : progressed ? 'continue' : `watch: ${this.state.count} of ${this.limits.stallThreshold} rounds without progress`;
    appendLedger(this.db, {
      taskId: this.taskId, parentNodeId: this.parentId, round, source: 'kernel',
      entry: {
        satisfied: false, looping: !progressed || agentLooping, progressing: progressed, next,
        note: `children passed: ${facts.childrenFinishedDone}; commits: ${facts.mergedCommits}; agent reported looping: ${agentLooping}`,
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

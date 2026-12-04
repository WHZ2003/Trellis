import type { TurnOutcome } from '../core/types.js';
import type { Db } from '../store/db.js';
import { listNodes, recordMetric, setNodeSession, transitionNode } from '../store/repo.js';
import { requestApproval, type HumanChannel } from './human.js';
import type { Outcome } from './humanFlow.js';
import type { ParentState } from './parents.js';
import {
  renderConflictPrompt, renderFinishNudge, renderNodeFinishNudge, renderPlanNudge, renderReplanPrompt, renderWake, tag,
} from './prompts.js';
import { wakeReason, type GraphLimits, type SchedNode } from './scheduler.js';
import { StallWatch } from './stall.js';
import type { ChildReport } from './summary.js';
import { supersededIds } from './toolHandlers.js';

/**
 * Why a parent's turn runs; only a wake-up turn closes a stall-check round. `user`: the user's message; `human`: the
 * user's decisions on the parent's requests (R9).
 */
export type TurnKind = 'plan' | 'wake' | 'nudge' | 'replan' | 'conflict' | 'user' | 'human';

/** How a parent ended: it finished (as done or failed), or the kernel failed it. */
export type ParentEnding = { kind: 'finish'; outcome: 'done' | 'failed'; summary: string } | { kind: 'fail'; error: string };

/** What a coordinator uses of the run. Everything here runs inside the run's loop. */
export interface CoordinatorHost {
  db: Db; taskId: string; limits: GraphLimits; human: HumanChannel;
  /** The run's signal; the kernel's own approvals for a parent go with it (node id null for the root, else the parent's). */
  signal: AbortSignal;
  /** Starts a turn of `nodeId`; its outcome comes back as a loop event, to be passed to `turnEnded`. */
  startTurn(nodeId: string, prompt: string): void;
  /** The scheduler's view of the task. */
  schedNodes(): SchedNode[];
  /** The parent's next turn, when the user has something for it: the prompt, and whether the user wrote any of it. */
  mail(nodeId: string): { prompt: string; fromUser: boolean } | null;
  /** The parent's turn with its mail has started. */
  mailSent(nodeId: string): void;
  /** R11: the parent's finish was set aside because its mail came first; the mail says so. */
  finishSetAside(nodeId: string): void;
  /** The note on the user's exchanges with the parent's children, for its next wake-up. */
  chatNote(nodeId: string): string | undefined;
  /** The wake-up with the note has started. */
  chatSent(nodeId: string): void;
  /** The node has a request open for the user (R9). */
  requestPending(nodeId: string): boolean;
  /** A child of the parent (not a review node) is paused: the user decides when it goes on (R10). */
  childPaused(parentId: string): boolean;
  /** The run is being stopped (canceled or timed out). */
  stopped(): boolean;
  /**
   * In an interactive run: asks the user for the approval of a parent below the master without holding up the run (R9,
   * §7.5: the other branches keep running); `decided` runs inside the run's loop with the outcome. Absent in a headless
   * run, whose approvals come at once.
   */
  deferApproval?(nodeId: string, kind: 'replan', detail: string, decided: (o: Outcome<boolean>) => void): void;
}

/**
 * One parent node's turns (§7.3, §7.7): its first turn, waking it with the user's word or its children's reports,
 * nudging it to plan or to finish, its stall checks and replans, and its turns on merge conflicts. It counts its own
 * rounds and nudges; how it ends goes back to the run (`ParentEnding`), which acts on it.
 */
export class Coordinator {
  /** Reports of its children it has not heard yet. */
  readonly reports: ChildReport[] = [];
  private readonly stall: StallWatch;
  /** The kind of its turn in flight; null while it is idle. */
  private turnKind: TurnKind | null = null;
  /** Every turn (the ledger's round number). */
  private rounds = 0;
  /** The turns that count against maxMasterRounds: not those carrying the user's word (R10). */
  private kernelRounds = 0;
  private planNudges = 0;
  private finishNudges = 0;
  /** A replan approval asked without holding up the run (`deferApproval`): open, or decided and not yet acted on. */
  private replan: 'asking' | Outcome<boolean> | null = null;

  /**
   * `label` names the parent in failure texts ("master" for the root, "node <key>" for others). `mustPlan`: it is
   * nudged to plan until it has, and fails when the nudges run out; otherwise it may finish without a plan.
   */
  constructor(private readonly h: CoordinatorHost, readonly state: ParentState,
    private readonly o: { label: string; mustPlan: boolean }) {
    this.stall = new StallWatch(h.db, h.taskId, state.nodeId, h.limits);
  }

  /**
   * Its turn is in flight, or its replan waits for the user's decision: it takes no other turn and nothing is merged into
   * it meanwhile.
   */
  get busy(): boolean { return this.turnKind !== null || this.replan !== null; }

  /** Its replan waits for the user's decision: it is `stalled`, yet its own parent's barrier still counts it as active. */
  get awaitingReplan(): boolean { return this.replan !== null; }

  /** Its first turn, the planning one. */
  start(prompt: string): ParentEnding | null { return this.begin(prompt, 'plan'); }

  /**
   * Its turn ended: a finish ends it, unless the user's word for it came first (R11); a failed turn fails it. While
   * the user's word is pending (its mail, or an open request of its own) it is neither nudged nor stall-counted (R9).
   * A parent that must plan and has not is nudged to; a wake-up turn closes a stall-check round.
   */
  async turnEnded(outcome: TurnOutcome): Promise<ParentEnding | null> {
    const { h, state } = this;
    const kind = this.turnKind;
    this.turnKind = null;
    state.fresh.clear();
    if (outcome.sessionId) setNodeSession(h.db, state.nodeId, outcome.sessionId);
    if (state.finish) {
      if (!h.mail(state.nodeId)) return { kind: 'finish', ...state.finish };
      // R11: the user's word for it came before its turn ended: it hears that first; the finish is set aside, and a
      // later finish (with nothing waiting) ends it.
      state.finish = null;
      h.finishSetAside(state.nodeId);
      return null;
    }
    if (!outcome.ok) {
      const why = outcome.error ?? (outcome.timedOut ? 'turn timed out' : outcome.canceled ? 'turn canceled' : 'turn failed');
      // A node that leads a sub-plan fails with its turn's own error, as a child does.
      return { kind: 'fail', error: state.root ? `${this.o.label} turn failed: ${why}` : why };
    }
    if (h.mail(state.nodeId) || h.requestPending(state.nodeId)) return null;
    if (this.o.mustPlan && !state.planAccepted) {
      if (this.planNudges >= h.limits.planNudges) return { kind: 'fail', error: `${this.o.label} produced no plan` };
      return this.nudge('plan', renderPlanNudge());
    }
    return kind === 'wake' ? this.checkStall() : null;
  }

  /**
   * While it is idle: the user's decision on its replan comes first (it waits for nothing else meanwhile); then wake it
   * with the user's word (whatever the barrier), else with its children's reports, else nudge it to finish, unless it
   * waits for the user. A parent that must plan is not woken before it has a plan, nor one in its finish gate (D6: the
   * gate's fix turns are its turns then).
   */
  wake(): ParentEnding | null {
    const { h, state } = this;
    if (this.turnKind !== null || h.signal.aborted || state.gate) return null;
    if (this.replan !== null) return this.replanDecided();
    const mail = h.mail(state.nodeId);
    if (mail) {
      const ending = this.begin(mail.prompt, mail.fromUser ? 'user' : 'human');
      if (this.busy) {
        h.mailSent(state.nodeId);
        this.finishNudges = 0;
      }
      return ending;
    }
    if (this.o.mustPlan && !state.planAccepted) return null;
    const reason = wakeReason(state.nodeId, h.schedNodes(), this.reports.length, h.limits.barrier);
    if (reason === 'reports') {
      const nodes = listNodes(h.db, h.taskId);
      const superseded = supersededIds(nodes);
      const children = nodes.filter((n) => n.parentId === state.nodeId && n.kind !== 'review' && !superseded.has(n.id));
      const note = h.chatNote(state.nodeId);
      const ending = this.begin(renderWake({
        reports: this.reports, nodes: children.map((n) => ({ key: n.key ?? n.id, title: n.title, status: n.status })),
        ...(note === undefined ? {} : { note }),
      }), 'wake');
      if (this.busy) {
        this.reports.length = 0;
        h.chatSent(state.nodeId);
        this.finishNudges = 0;
      }
      return ending;
    }
    // Not while it waits for the user's decision (R9), nor while a child is paused (R10): both are the user's to end.
    if (reason === 'idle' && !h.requestPending(state.nodeId) && !h.childPaused(state.nodeId)) {
      if (this.finishNudges >= h.limits.finishNudges) return { kind: 'fail', error: `${this.o.label} did not finish` };
      // The master ends the task with task_finish; a node that leads a sub-plan ends its part with node_finish.
      return this.nudge('finish', state.root ? renderFinishNudge() : renderNodeFinishNudge());
    }
    return null;
  }

  /** A child's merge into its worktree conflicted: it resolves the conflict in a turn of its own (the merge waits). */
  conflict(key: string, files: string[]): ParentEnding | null {
    return this.begin(tag('kernel', renderConflictPrompt(key, files, this.state.root)), 'conflict');
  }

  /** A child passed its done gate: progress for the round open now (`committed`: with a commit to merge). */
  childPassed(committed: boolean): void { this.stall.childPassed(committed); }

  /**
   * Closes a stall-check round (only a wake-up turn does). A stalled parent moves to `stalled`; with replans left and
   * approval it gets a replan turn, whose effects count in the next round; otherwise it fails. The master's approval
   * holds up the run (nothing else is running then at depth 1); a parent below it, in an interactive run, waits for its
   * own (`deferApproval`) while the rest of the run goes on, and `wake` acts on the decision.
   */
  private async checkStall(): Promise<ParentEnding | null> {
    const { h, state } = this;
    const { db, taskId } = h;
    const nodeId = state.nodeId;
    const looping = state.looping;
    state.looping = false;
    if (!this.stall.endRound(this.rounds, looping)) return null;
    transitionNode(db, nodeId, 'stalled');
    recordMetric(db, { taskId, nodeId, kind: 'stall' });
    if (!this.stall.canReplan) return { kind: 'fail', error: `stalled after ${this.stall.replans} replans` };
    const threshold = h.limits.stallThreshold;
    const label = this.o.label;
    const detail = state.root
      ? `The task made no progress for ${threshold} wake-ups in a row. Let the master rethink its approach?`
      : `${label.charAt(0).toUpperCase()}${label.slice(1)} made no progress for ${threshold} wake-ups in a row. Let it rethink its approach?`;
    if (!state.root && h.deferApproval) {
      this.replan = 'asking';
      h.deferApproval(nodeId, 'replan', detail, (o) => { if (this.replan === 'asking') this.replan = o; });
      return null;
    }
    const approved = await requestApproval(db, h.human, { taskId, nodeId: state.root ? null : nodeId, signal: h.signal }, 'replan', detail);
    if (h.stopped()) return null;
    return approved ? this.replanTurn() : { kind: 'fail', error: 'stalled; the replan was not approved' };
  }

  /** The user decided on its replan asked with `deferApproval`: approved, it replans; otherwise it fails (only itself). */
  private replanDecided(): ParentEnding | null {
    const o = this.replan;
    if (o === null || o === 'asking') return null;
    this.replan = null;
    if ('value' in o && o.value) return this.replanTurn();
    return { kind: 'fail', error: 'error' in o ? `stalled; the replan approval failed: ${o.error}` : 'stalled; the replan was not approved' };
  }

  /** Its replan turn: it runs again, with the stall count that caused it and the replans left. */
  private replanTurn(): ParentEnding | null {
    const { h, state } = this;
    transitionNode(h.db, state.nodeId, 'running');
    recordMetric(h.db, { taskId: h.taskId, nodeId: state.nodeId, kind: 'replan' });
    const { count, left } = this.stall.replan();
    return this.begin(tag('kernel', renderReplanPrompt(count, left, state.root)), 'replan');
  }

  /** Starts its turn, unless the run is stopping; fails it when the turn would exceed maxMasterRounds. */
  private begin(prompt: string, kind: TurnKind): ParentEnding | null {
    const { h, state } = this;
    const counted = kind !== 'user' && kind !== 'human'; // the guard is for a runaway model, not for the user
    if (counted && this.kernelRounds >= h.limits.maxMasterRounds) {
      return { kind: 'fail', error: `${this.o.label} exceeded ${h.limits.maxMasterRounds} rounds` };
    }
    if (h.signal.aborted) return null;
    if (counted) this.kernelRounds++;
    this.rounds++;
    state.round = this.rounds;
    h.startTurn(state.nodeId, prompt);
    this.turnKind = kind;
    return null;
  }

  private nudge(kind: 'plan' | 'finish', text: string): ParentEnding | null {
    const ending = this.begin(tag('kernel', text), kind === 'plan' ? 'plan' : 'nudge');
    if (ending || !this.busy) return ending;
    if (kind === 'plan') this.planNudges++;
    else this.finishNudges++;
    recordMetric(this.h.db, { taskId: this.h.taskId, nodeId: this.state.nodeId, kind: 'kernel_nudge', detail: { kind } });
    return null;
  }
}

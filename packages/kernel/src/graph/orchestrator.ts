import { forkTurn, type ForkRunner } from '../adapters/fork.js';
import type { InterjectResult } from '../adapters/session.js';
import { ChannelBroker, PendingNotes } from '../channels/broker.js';
import type { Autonomy, McpEndpoint, NodeRecord, TurnOutcome, Vendor } from '../core/types.js';
import { canTransition, isTerminal } from '../core/stateMachine.js';
import { checkPolicy, renderPolicyEvidence } from '../gate/policy.js';
import { branchName, changedFilesSince, headCommit, inspectRepo, mergeInProgress } from '../git/git.js';
import { ReviewRunner, type ReviewHost } from '../review/runner.js';
import { reviewedBySameVendor } from '../review/store.js';
import { capAutonomy, getRole, listRoles, listRoutes, roleOrDefault } from '../roles/store.js';
import { REVIEWER_ROLE, type Role } from '../roles/types.js';
import { NO_OWNS } from '../registry/types.js';
import { beat, buildCard, grantLeases, liveLeases, putCard, releaseLeases } from '../registry/store.js';
import { startMemoryRun, type MemoryRun } from '../memory/service.js';
import type { Drafter } from '../memory/types.js';
import type { StartTools, ToolHost } from '../mcp/toolServer.js';
import type { Db } from '../store/db.js';
import { inTransaction } from '../store/changes.js';
import {
  createNode, createTask, getNode, listEdges, listNodes, recordMetric, setNodeSession, setTaskGitInfo, setTaskMerged, setTaskReview,
  setTaskStatus, transitionNode, updateNode,
} from '../store/repo.js';
import { ControlIntake, type GraphControl, type Submitted } from './control.js';
import { requestApproval, TurnScopes, type HumanChannel, type HumanContext } from './human.js';
import { HumanFlow, type HumanEvent } from './humanFlow.js';
import { ChildMerges, commitParentEdits, mergeIntoTarget, targetMergeProblem } from './merge.js';
import {
  PAUSE, runNodeUntilGate, type ApproveFn, type NodeRunResult, type TurnExecutor, type TurnInput,
} from './nodeRunner.js';
import {
  briefTouchText, renderConflictPrompt, renderFinishNudge, renderPlannerPrompt, renderPlanNudge, renderReplanPrompt, renderWake, tag,
} from './prompts.js';
import { readyToStart, wakeReason, type GraphLimits, type SchedNode } from './scheduler.js';
import { StallWatch } from './stall.js';
import { endReviewNodes, StepIn, type StepInHost } from './stepIn.js';
import { buildChildReport, cappedList, failureLines, type ChildReport } from './summary.js';
import { askPermission, createToolHandlers, supersededIds, type HandlerContext, type RunState } from './toolHandlers.js';
import { WaitGraph } from './waits.js';
import { TaskWorkspace } from './workspace.js';

export interface GraphRunInput {
  db: Db; repoPath: string; dataDir: string; taskTitle: string; taskText: string; masterVendor: Vendor;
  vendors: Vendor[]; models: Partial<Record<Vendor, string>>; autonomy: Exclude<Autonomy, 'read'>;
  /** Runs the turns; one with persistent sessions also takes interjections (D3), and every node's session is released (D2). */
  exec: TurnExecutor; startTools: StartTools; human: HumanChannel; limits: GraphLimits;
  turnTimeoutMs: number; taskTimeoutMs: number; signal: AbortSignal;
  /** The kernel's notices for the user; `at` names the task and its master node (empty before they exist). */
  onNotice?: (text: string, at: { taskId: string; masterNodeId: string }) => void;
  /** Receives the user's step-in controls once the task exists; they work until the run ends. */
  onControl?: (c: GraphControl, taskId: string) => void;
  /** The drafting model (for the curator); without it no curator runs at the end of the task. */
  drafter?: Drafter;
  /** The clock (ms) for status and ownership leases; Date.now unless a test injects one. */
  now?: () => number;
  /** Answers `channel_ask` with a one-shot read-only fork of the owner's session; the real forks unless a test injects one. */
  fork?: ForkRunner;
  /**
   * Cross-vendor review (§10): each node that writes code, and whose role asks for it, is reviewed after its commit as
   * part of its done gate. False with `--no-review` (or the new-task form's switch off).
   */
  review: boolean;
}

export interface GraphRunResult {
  taskId: string; masterNodeId: string; status: 'done' | 'failed' | 'canceled'; error?: string; summary?: string;
  mergedToTarget: boolean; keptWorktrees: boolean;
}

/** What settled promises, the user and the human channel report to the loop. Nothing else may change run state. */
type LoopEvent =
  | { kind: 'master'; outcome: TurnOutcome }
  | { kind: 'node'; nodeId: string; result: NodeRunResult }
  | ({ kind: 'control' } & Submitted)
  | HumanEvent
  | { kind: 'stop' };

type Ending =
  | { kind: 'finish'; outcome: 'done' | 'failed'; summary: string }
  | { kind: 'fail'; error: string }
  | { kind: 'stop'; reason: 'canceled' | 'timeout' };

/**
 * Why a master turn runs; only a wake-up turn closes a stall-check round. `user`: the user's message; `human`: the
 * user's decisions on the master's requests (R9).
 */
type TurnKind = 'plan' | 'wake' | 'nudge' | 'replan' | 'conflict' | 'user' | 'human';

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** setTimeout fires at once for delays above 2^31-1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Ownership paths compare without regard to case where the file system does not (Windows). */
const CASE_INSENSITIVE = process.platform === 'win32';
/** The master is not in the role library; its card names this role. */
const ORCHESTRATOR_ROLE = { name: 'orchestrator', title: 'Orchestrator', description: 'Plans the task, coordinates the worker nodes and merges their work.' };

class EventQueue {
  private readonly items: LoopEvent[] = [];
  private waiter: ((e: LoopEvent) => void) | null = null;

  push(e: LoopEvent): void {
    const w = this.waiter;
    if (w) { this.waiter = null; w(e); } else this.items.push(e);
  }

  next(): Promise<LoopEvent> {
    const e = this.items.shift();
    return e ? Promise.resolve(e) : new Promise((resolve) => { this.waiter = resolve; });
  }
}

/**
 * Runs a task as a graph: the master plans, children work in their own worktrees until their done gate passes,
 * get merged into the master branch, the master is woken with their reports, and the master branch is finally
 * merged into the user's branch. The user can step in on any node meanwhile (`onControl`). Never rejects; a
 * repository that is not ready fails before a task is created.
 */
export async function runGraphTask(input: GraphRunInput): Promise<GraphRunResult> {
  let repo: { branch: string; head: string };
  try {
    repo = await inspectRepo(input.repoPath);
  } catch (e) {
    return { taskId: '', masterNodeId: '', status: 'failed', error: errText(e), mergedToTarget: false, keptWorktrees: false };
  }
  return new GraphRun(input, repo).execute();
}

class GraphRun implements StepInHost {
  private readonly queue = new EventQueue();
  /** Aborts every turn and gate: linked to the caller's signal, the task timeout, and our own shutdown. */
  private readonly ac = new AbortController();
  private stopReason: 'canceled' | 'timeout' | null = null;
  private readonly state: RunState = { planAccepted: false, finish: null, fresh: new Set(), reopens: new Map(), round: 0, looping: false };
  private readonly runs = new Map<string, Promise<void>>();
  /** Each child run's own abort: aborting it with reason PAUSE pauses that child. */
  private readonly runAcs = new Map<string, AbortController>();
  private masterTurn: Promise<void> | null = null;
  private turnKind: TurnKind | null = null;
  /** Children reopened in a master turn that has ended: they start at the next step. */
  private readonly reopenQueue: [string, string][] = [];
  readonly reports: ChildReport[] = [];
  ws: TaskWorkspace | null = null;
  private merges: ChildMerges | null = null;
  private stall: StallWatch | null = null;
  /** Every master turn (the ledger's round number). */
  private rounds = 0;
  /** The master turns that count against maxMasterRounds: not those carrying the user's word (R10). */
  private kernelRounds = 0;
  private planNudges = 0;
  private finishNudges = 0;
  taskId = '';
  masterId = '';
  private masterBranch = '';
  private host: ToolHost | null = null;
  private plannerEndpoint: McpEndpoint | null = null;
  /** Every turn runs through here, so the requests a node makes to the human end with its turn (R9: most don't). */
  private readonly turns: TurnScopes;
  /** R9: the nodes' requests that do not hold up their turns; only in an interactive run. */
  flow: HumanFlow | null = null;
  handlers: HandlerContext | null = null;
  private readonly toldMissing = new Set<string>();
  /** The run's shared memory: the core block, each child's start section, and what Codex nodes touch mid-turn. */
  private memory: MemoryRun | null = null;
  /** The run's central wait graph: asks register their waits here (reviews and parents will too). */
  waits: WaitGraph | null = null;
  /** What the user says to nodes, and how it reaches them. */
  private readonly steps = new StepIn(this);
  /** Takes the user's controls while the loop runs. */
  private readonly intake = new ControlIntake((s) => this.queue.push({ kind: 'control', ...s }),
    (a) => recordMetric(this.db, { taskId: this.taskId, nodeId: a.nodeId, kind: 'user_intervention', detail: { action: a.kind } }));
  /** Sessions being closed (D2); the run waits for them before it returns. */
  private readonly releasing = new Set<Promise<void>>();
  /** Renews the status leases of the nodes that run (see `heartbeat`). */
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  /** Reviews the writing nodes' work as part of their done gate (§10); null when the run does not review. */
  private reviewer: ReviewRunner | null = null;
  /** Roles whose review vendor is not in this task, already noticed. */
  private readonly toldReviewVendor = new Set<string>();

  constructor(private readonly input: GraphRunInput, private readonly repo: { branch: string; head: string }) {
    this.turns = new TurnScopes(input.db, input.exec, { keep: (r) => this.flow?.keeps(r) ?? false });
  }
  get db(): Db { return this.input.db; }
  get models(): Partial<Record<Vendor, string>> { return this.input.models; }
  get finishing(): boolean { return this.state.finish !== null; }
  get masterBusy(): boolean { return this.masterTurn !== null; }
  inFlight(nodeId: string): boolean { return this.runs.has(nodeId); }
  pauseRun(nodeId: string): void { this.runAcs.get(nodeId)?.abort(PAUSE); }
  dropMerge(nodeId: string): 'dropped' | 'merging' | 'none' { return this.merges?.withdraw(nodeId) ?? 'none'; }
  interject(nodeId: string, text: string): InterjectResult { return this.turns.executor.interject?.(nodeId, text) ?? 'no_turn'; }
  takeUndelivered(nodeId: string): string[] { return this.turns.executor.takeUndelivered?.(nodeId) ?? []; }
  quarantineMemory(nodeIds: string[]): void { this.memory?.quarantine(nodeIds); }
  private get limits(): GraphLimits { return this.input.limits; }
  private now(): number { return this.input.now?.() ?? Date.now(); }
  /** The kernel's own approvals (replan, final merge) belong to the run, not to a node's turn. */
  private get kernelAsks(): HumanContext { return { taskId: this.taskId, nodeId: null, signal: this.ac.signal }; }

  async execute(): Promise<GraphRunResult> {
    const onAbort = (): void => this.stop('canceled');
    const timer = setTimeout(() => this.stop('timeout'), Math.min(this.input.taskTimeoutMs, MAX_TIMER_MS));
    this.input.signal.addEventListener('abort', onAbort, { once: true });
    if (this.input.signal.aborted) onAbort();
    try {
      await this.setup();
      try {
        this.input.onControl?.(this.intake.open(() => this.stop('canceled'), this.input.vendors), this.taskId);
      } catch { /* a failing control sink must not break the run */ }
      const ending = await this.loop();
      this.closeControls();
      return await this.conclude(ending);
    } catch (e) {
      this.closeControls();
      const error = `internal error: ${errText(e)}`;
      try {
        return await this.conclude({ kind: 'fail', error });
      } catch {
        await this.memory?.end({ interactive: !this.input.human.headless, canceled: this.stopReason !== null }); // never throws
        return this.result('failed', { error, mergedToTarget: false, keptWorktrees: this.ws?.keptWorktrees ?? false });
      }
    } finally {
      clearTimeout(timer);
      this.stopHeartbeat();
      this.input.signal.removeEventListener('abort', onAbort);
      await this.releaseAll();
      await this.host?.close().catch(() => undefined);
    }
  }

  /**
   * D2: closes the node's persistent session, if its executor keeps one (it is reopened with resume when the node
   * continues; the executor orders the close before that reopen). Resolves once it is closed: a node's worktree may
   * be removed only then (Windows cannot remove a live process's working directory). The run waits for it before it
   * returns. Never rejects.
   */
  release(nodeId: string): Promise<void> {
    let closing: Promise<void> | undefined;
    try {
      closing = this.turns.executor.release?.(nodeId);
    } catch { /* release never fails; belt and braces */ }
    if (!closing) return Promise.resolve();
    const p = closing.catch(() => undefined).finally(() => this.releasing.delete(p));
    this.releasing.add(p);
    return p;
  }

  /**
   * Every node's session is closed, the master's too: before the final cleanup removes the worktrees, and when the run
   * is over, however it ended (failure, cancel, Ctrl+C). Resolves once all are closed.
   */
  private async releaseAll(): Promise<void> {
    try {
      for (const n of this.taskId ? listNodes(this.db, this.taskId) : []) {
        void this.release(n.id);
        this.takeUndelivered(n.id); // the executor may outlive the run (trellis serve): it keeps nothing of this one
      }
    } catch (e) {
      this.notice(`Trellis could not list the task's nodes to close their sessions: ${errText(e)}`);
    }
    while (this.releasing.size > 0) await Promise.all([...this.releasing]);
  }

  private stop(reason: 'canceled' | 'timeout'): void {
    if (this.stopReason) return;
    this.stopReason = reason;
    this.ac.abort();
    this.queue.push({ kind: 'stop' });
  }

  /** Task, master node on its own branch and worktree, planner tools; the master ends up `running`. */
  private async setup(): Promise<void> {
    const { db, input, repo } = this;
    const task = createTask(db, { title: input.taskTitle, description: input.taskText, repoPath: input.repoPath, mode: 'graph' });
    this.taskId = task.id;
    setTaskReview(db, task.id, input.review);
    setTaskGitInfo(db, task.id, { targetBranch: repo.branch, baseCommit: repo.head });
    const ws = this.ws = new TaskWorkspace(input.repoPath, input.dataDir, task.id, (t) => this.notice(t));
    const dir = ws.dirFor('master', 1);
    const master = createNode(db, {
      taskId: task.id, parentId: null, role: 'orchestrator', vendor: input.masterVendor,
      model: input.models[input.masterVendor] ?? null, brief: input.taskText, cwd: dir, key: 'master', title: input.taskTitle, depth: 0,
    });
    this.masterId = master.id;
    this.masterBranch = branchName(task.id, 'master', 1);
    await ws.create(master.id, dir, this.masterBranch, repo.head);
    updateNode(db, master.id, { branch: this.masterBranch, baseCommit: repo.head });
    putCard(db, master, buildCard(master, '', NO_OWNS, ORCHESTRATOR_ROLE));
    this.stall = new StallWatch(db, task.id, master.id, this.limits);
    this.merges = new ChildMerges({ db, taskId: task.id }, (child, report) => this.childMerged(child, report));
    this.flow = input.human.headless ? null : new HumanFlow(db, task.id, this.ac.signal, (e) => this.queue.push(e));
    this.memory = startMemoryRun({
      db, taskId: task.id, repoPath: input.repoPath, dataDir: input.dataDir,
      steer: (id, text) => this.turns.executor.steer?.(id, text) ?? 'no_turn',
      notice: (t) => this.notice(t), drafter: input.drafter, signal: input.signal,
    });
    this.waits = new WaitGraph(db, task.id);
    const notes = new PendingNotes();
    const channels = new ChannelBroker({
      db, taskId: task.id, fork: input.fork ?? forkTurn, waits: this.waits, memory: this.memory, notes,
      steer: (id, text) => this.turns.executor.steer?.(id, text) ?? 'no_turn', notice: (t) => this.notice(t),
      fallbackCwd: () => dir, askTimeoutMs: this.limits.askTimeoutMs, signal: this.ac.signal, now: () => this.now(),
    });
    if (input.review) this.reviewer = new ReviewRunner(this.reviewHost());
    this.handlers = {
      db, taskId: task.id, masterId: master.id, human: input.human, limits: this.limits,
      masterVendor: input.masterVendor, vendors: input.vendors, models: input.models, state: this.state,
      signal: this.ac.signal, turnSignal: (nodeId) => this.turns.signal(nodeId), flow: this.flow, notice: (t) => this.notice(t),
      toldRoutes: new Set(), memory: this.memory, now: () => this.now(), channels, notes,
      ...(this.reviewer ? { review: this.reviewer } : {}),
    };
    this.host = await input.startTools(createToolHandlers(this.handlers));
    this.plannerEndpoint = this.host.register(master.id, 'planner');
    for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, master.id, s);
    this.heartbeat();
    if (this.limits.heartbeatMs > 0) this.heartbeatTimer = setInterval(() => this.heartbeat(), Math.min(this.limits.heartbeatMs, MAX_TIMER_MS));
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  /**
   * Renews the status lease of the master, of every child with a run in flight and of the review nodes inside those
   * runs (a review runs within the run of the node it reviews). The master counts while the run is live, not only while
   * it has a turn: it works as long as the kernel waits for its children. A node that stops being renewed (the kernel
   * died or hung) reads as lost once its lease runs out.
   */
  private heartbeat(): void {
    try {
      const nodes = listNodes(this.db, this.taskId).filter((n) => !isTerminal(n.status) && (n.id === this.masterId
        || this.runs.has(n.id) || (n.kind === 'review' && n.parentId !== null && this.runs.has(n.parentId))));
      beat(this.db, nodes, this.now());
    } catch { /* a failing heartbeat must not break the run; the lease just runs out */ }
  }

  /** A fresh status lease for one node (a review node as its round starts); trouble here only lets the lease run out. */
  private beatOne(nodeId: string): void {
    try {
      const n = getNode(this.db, nodeId);
      if (n) beat(this.db, [n], this.now());
    } catch { /* the lease just runs out */ }
  }

  /** Gives the node a fresh status lease and its ownership leases; each overlap with a live lease is told once and counted. */
  private claim(node: NodeRecord): void {
    try {
      const at = this.now();
      const found = inTransaction(this.db, () => {
        beat(this.db, [node], at);
        return grantLeases(this.db, node, at, CASE_INSENSITIVE);
      });
      const keyOf = (id: string): string => { const n = getNode(this.db, id); return n?.key ?? id.slice(0, 8); };
      for (const o of found) {
        const a = keyOf(o.nodeA);
        const b = keyOf(o.nodeB);
        recordMetric(this.db, { taskId: this.taskId, nodeId: o.nodeB, kind: 'ownership_overlap',
          detail: { nodeA: a, nodeB: b, kind: o.kind, patternA: o.patternA, patternB: o.patternB } });
        this.notice(`Nodes "${a}" and "${b}" both claim ${o.patternA} / ${o.patternB}; one of them may undo the other's work. Pause or revert one of them, or let them finish and check the merge.`);
      }
    } catch (e) {
      this.notice(`Trellis could not record the ownership of node ${node.key ?? node.id.slice(0, 8)}: ${errText(e)}`);
    }
  }

  /** Ends the ownership of every node that is over (failed, canceled, done or reverted); releasing twice does nothing. */
  private releaseEnded(): void {
    try {
      const at = this.now();
      for (const n of listNodes(this.db, this.taskId)) if (isTerminal(n.status)) releaseLeases(this.db, n.id, at);
    } catch { /* leases of a lost node stop counting anyway */ }
  }

  /** The task is over: no lease of it stays open. */
  private releaseTaskLeases(): void {
    try {
      const at = this.now();
      for (const n of listNodes(this.db, this.taskId)) releaseLeases(this.db, n.id, at);
    } catch { /* nothing more can be done */ }
  }

  /** The loop is over: controls still pending are refused, and so is every later one; node requests expire. */
  private closeControls(): void {
    this.intake.close('the task is ending');
    this.flow?.withdraw();
  }

  private async loop(): Promise<Ending> {
    const { limits, input } = this;
    const planner = tag('kernel', renderPlannerPrompt({
      taskText: input.taskText,
      limits: { maxDepth: limits.maxDepth, maxFanout: limits.maxFanout, maxTotalNodes: limits.maxTotalNodes, vendors: input.vendors },
      platform: process.platform, roles: listRoles(this.db),
    }));
    // Claude reads the memory core block from its system prompt file; Codex has none, so it leads the first prompt.
    let ending = this.startMaster(input.masterVendor === 'codex'
      ? `${tag('kernel', this.memory!.coreText)}\n\n${planner}` : planner, 'plan');
    for (;;) {
      if (this.stopReason) return { kind: 'stop', reason: this.stopReason };
      if (ending) return ending;
      if (!this.masterTurn && this.runs.size === 0 && !this.waitingForUser()) {
        return { kind: 'fail', error: 'internal error: the graph is stuck with nothing running' };
      }
      const ev = await this.queue.next();
      if (ev.kind === 'master') ending = await this.afterMasterTurn(ev.outcome);
      else if (ev.kind === 'node') await this.afterNodeRun(ev.nodeId, ev.result);
      else if (ev.kind === 'control') await this.steps.receive(ev.action, ev.reply);
      else if (ev.kind === 'human') this.steps.heard(ev);
      if (!ending && !this.stopReason) ending = await this.step();
    }
  }

  /**
   * Nothing runs, but the user has something to do: a node's request is open, or a child is paused or waits for an answer.
   * A paused review node is not the user's to resume (the node it reviews is): it never counts here.
   */
  private waitingForUser(): boolean {
    return (this.flow?.pending() ?? false)
      || listNodes(this.db, this.taskId).some((n) => n.kind !== 'review' && (n.status === 'paused' || n.status === 'waiting_input'));
  }

  private childPaused(): boolean {
    return listNodes(this.db, this.taskId).some((n) => n.parentId !== null && n.kind !== 'review' && n.status === 'paused');
  }

  /**
   * The master's turn ended: what it decided takes effect now (new and reopened nodes may start). While the user's
   * word is pending (a message, a decision, or an open request of the master), the master is neither nudged nor
   * stall-counted (R9).
   */
  private async afterMasterTurn(outcome: TurnOutcome): Promise<Ending | null> {
    const kind = this.turnKind;
    this.masterTurn = null;
    this.turnKind = null;
    this.state.fresh.clear();
    this.reopenQueue.push(...this.state.reopens);
    this.state.reopens.clear();
    if (outcome.sessionId) setNodeSession(this.db, this.masterId, outcome.sessionId);
    if (this.state.finish) {
      if (!this.steps.masterMail) return { kind: 'finish', ...this.state.finish };
      // R11: the user's word for the master came before its turn ended: it hears that first; the finish is set
      // aside, and a later task_finish (with nothing waiting) ends the task.
      this.state.finish = null;
      this.steps.finishSetAside();
      return null;
    }
    if (!outcome.ok) {
      const why = outcome.error ?? (outcome.timedOut ? 'turn timed out' : outcome.canceled ? 'turn canceled' : 'turn failed');
      return { kind: 'fail', error: `master turn failed: ${why}` };
    }
    if (this.steps.masterMail || this.flow?.pending(this.masterId)) return null;
    if (!this.state.planAccepted) {
      if (this.planNudges >= this.limits.planNudges) return { kind: 'fail', error: 'master produced no plan' };
      return this.nudge('plan', renderPlanNudge());
    }
    return kind === 'wake' ? this.checkStall() : null;
  }

  /**
   * Closes a stall-check round (only a wake-up turn does). A stalled master moves to `stalled`; with replans left
   * and approval it gets a replan turn, whose effects count in the next round; otherwise the task fails.
   */
  private async checkStall(): Promise<Ending | null> {
    const { db, taskId, masterId } = this;
    const looping = this.state.looping;
    this.state.looping = false;
    const stall = this.stall!;
    if (!stall.endRound(this.rounds, looping)) return null;
    transitionNode(db, masterId, 'stalled');
    recordMetric(db, { taskId, nodeId: masterId, kind: 'stall' });
    if (!stall.canReplan) return { kind: 'fail', error: `stalled after ${stall.replans} replans` };
    const approved = await requestApproval(db, this.input.human, this.kernelAsks, 'replan',
      `The task made no progress for ${this.limits.stallThreshold} wake-ups in a row. Let the master rethink its approach?`);
    if (this.stopReason) return null;
    if (!approved) return { kind: 'fail', error: 'stalled; the replan was not approved' };
    transitionNode(db, masterId, 'running');
    recordMetric(db, { taskId, nodeId: masterId, kind: 'replan' });
    const { count, left } = stall.replan();
    return this.startMaster(tag('kernel', renderReplanPrompt(count, left)), 'replan');
  }

  /**
   * A child's run settled. Passed: on to its merge. Failed or canceled: reported. Paused, or waiting for an answer
   * (R9): it waits for the user. Then the user's controls that stopped the run are applied.
   */
  private async afterNodeRun(nodeId: string, result: NodeRunResult): Promise<void> {
    this.runs.delete(nodeId);
    this.runAcs.delete(nodeId);
    this.host?.unregister(nodeId);
    // D2: a child out of its run has no use for its session until it continues (with resume); one that passed keeps it
    // until its merge is over. A child waiting for an answer lets it go too (F1): its endpoint was just unregistered, so
    // that session could no longer reach the kernel's tools; the continuation registers a new endpoint and session.
    if (result.status !== 'passed') void this.release(nodeId);
    const node = getNode(this.db, nodeId)!;
    this.reviewRunSettled(node);
    // A review runs only inside its reviewed node's run: once that run has ended (other than paused or waiting, which go
    // on later), a review node still left over (one stopped with a pause earlier) has nothing left to review.
    if (result.status === 'passed' || result.status === 'failed' || result.status === 'canceled') endReviewNodes(this.db, nodeId);
    if (result.status === 'passed') {
      if (result.review?.outcome === 'error') {
        this.notice(`Node ${node.key ?? nodeId.slice(0, 8)} was not reviewed: ${result.review.note ?? 'unknown error'}`);
      }
      if (result.skipped.length > 0) {
        this.notice(`Trellis did not commit build artefacts of node ${node.key ?? nodeId.slice(0, 8)}: ${cappedList(result.skipped).join(', ')}`);
      }
      this.stall!.childPassed(result.commit !== null);
      this.merges!.push({ nodeId, result });
    } else if (result.status === 'failed' || result.status === 'canceled') {
      // §7.3: a child whose fix attempts ran out wakes its parent with the evidence of the check that failed last.
      const lines = result.status === 'failed' ? failureLines(result.failure, reviewedBySameVendor(this.db, nodeId)) : {};
      this.reports.push(result.status === 'canceled'
        ? buildChildReport({ node, changedFiles: [], gate: null, status: 'canceled' })
        : buildChildReport({ node, finalText: result.finalText, changedFiles: [], gate: result.gate, error: result.error, status: 'failed',
          ...lines }));
    }
    await this.steps.settled(nodeId, result);
  }

  /**
   * The run of `node` settled, and with it any review of its work: the user's messages that went into a review turn but
   * never reached it (the review was stopped first) are reported as not delivered.
   */
  private reviewRunSettled(node: NodeRecord): void {
    for (const r of listNodes(this.db, this.taskId)) {
      if (r.kind !== 'review' || r.parentId !== node.id) continue;
      if (this.takeUndelivered(r.id).length > 0) {
        this.notice(`Your message to review node ${r.key ?? r.id.slice(0, 8)} was not delivered because its review stopped (${r.status}).`);
      }
    }
  }

  /**
   * After each event, while the master is idle: merge passed children; a conflict is handed to the master for one
   * turn (the merge waits in its worktree). Then start reopened and ready nodes, and wake the master: with the user's
   * word first (whatever the barrier), else with the reports, else nudge it to finish unless it waits for the user.
   */
  private async step(): Promise<Ending | null> {
    this.releaseEnded();
    if (!this.masterTurn) {
      const conflict = await this.merges!.drain();
      if (conflict) {
        const ending = this.startMaster(tag('kernel', renderConflictPrompt(conflict.key, conflict.files)), 'conflict');
        if (ending) return ending;
      }
    }
    this.releaseEnded(); // a merge that just finished made its child `done`: its ownership ends before the next nodes claim theirs
    if (!this.ac.signal.aborted) {
      for (const [id, message] of this.reopenQueue.splice(0)) this.reopen(id, message);
      for (const id of readyToStart(this.schedNodes(), this.limits.maxParallel)) await this.startNode(id);
    }
    if (this.masterTurn || this.ac.signal.aborted) return null;
    const mail = this.steps.masterMail;
    if (mail) {
      const ending = this.startMaster(mail.prompt, mail.fromUser ? 'user' : 'human');
      if (this.masterTurn) {
        this.steps.mailSent();
        this.finishNudges = 0;
      }
      return ending;
    }
    if (!this.state.planAccepted) return null;
    const reason = wakeReason(this.masterId, this.schedNodes(), this.reports.length, this.limits.barrier);
    if (reason === 'reports') {
      const nodes = listNodes(this.db, this.taskId);
      const superseded = supersededIds(nodes);
      const children = nodes.filter((n) => n.parentId === this.masterId && n.kind !== 'review' && !superseded.has(n.id));
      const note = this.steps.chatNote;
      const ending = this.startMaster(renderWake({
        reports: this.reports, nodes: children.map((n) => ({ key: n.key ?? n.id, title: n.title, status: n.status })),
        ...(note === undefined ? {} : { note }),
      }), 'wake');
      if (this.masterTurn) {
        this.reports.length = 0;
        this.steps.chatSent();
        this.finishNudges = 0;
      }
      return ending;
    }
    // Not while the master waits for the user's decision (R9), nor while a child is paused (R10): both are the user's to end.
    if (reason === 'idle' && !this.flow?.pending(this.masterId) && !this.childPaused()) {
      if (this.finishNudges >= this.limits.finishNudges) return { kind: 'fail', error: 'master did not finish' };
      return this.nudge('finish', renderFinishNudge());
    }
    return null;
  }

  /**
   * Scheduler view of the task, built from processed events only: a node whose run has settled but whose event
   * the loop has not handled yet still counts as running (the runner already wrote its terminal status), and
   * nodes created during the master turn in flight are hidden until it ends.
   */
  private schedNodes(): SchedNode[] {
    const nodes = listNodes(this.db, this.taskId);
    const edges = listEdges(this.db, this.taskId);
    const superseded = supersededIds(nodes);
    return nodes.filter((n) => !this.state.fresh.has(n.id)).map((n) => ({
      id: n.id, parentId: n.parentId, status: this.runs.has(n.id) ? 'running' : n.status, superseded: superseded.has(n.id),
      dependsOn: edges.filter((e) => e.kind === 'depends_on' && e.from === n.id).map((e) => e.to), kind: n.kind,
    }));
  }

  private startMaster(prompt: string, kind: TurnKind): Ending | null {
    const counted = kind !== 'user' && kind !== 'human'; // the guard is for a runaway model, not for the user
    if (counted && this.kernelRounds >= this.limits.maxMasterRounds) {
      return { kind: 'fail', error: `master exceeded ${this.limits.maxMasterRounds} rounds` };
    }
    if (this.ac.signal.aborted) return null;
    if (counted) this.kernelRounds++;
    this.rounds++;
    this.state.round = this.rounds;
    this.turnKind = kind;
    const node = getNode(this.db, this.masterId)!;
    const memory = this.memory!;
    const turn: TurnInput = {
      node, prompt, resume: node.sessionId !== null, autonomy: 'edits', mcp: this.plannerEndpoint!, allowCommands: [],
      noSubagents: false, timeoutMs: this.input.turnTimeoutMs, signal: this.ac.signal,
      onEvent: (e) => memory.observe(node.id, e),
    };
    if (memory.coreFile) turn.systemPromptFile = memory.coreFile;
    const approve = this.approveFor(node);
    if (approve) turn.approve = approve;
    this.masterTurn = this.turns.executor.run(turn)
      .catch((e: unknown): TurnOutcome => ({ ok: false, error: errText(e), exitCode: null, timedOut: false, canceled: false }))
      .then((outcome) => this.queue.push({ kind: 'master', outcome }));
    return null;
  }

  private nudge(kind: 'plan' | 'finish', text: string): Ending | null {
    const ending = this.startMaster(tag('kernel', text), kind === 'plan' ? 'plan' : 'nudge');
    if (ending || !this.masterTurn) return ending;
    if (kind === 'plan') this.planNudges++;
    else this.finishNudges++;
    recordMetric(this.db, { taskId: this.taskId, nodeId: this.masterId, kind: 'kernel_nudge', detail: { kind } });
    return null;
  }

  /**
   * Worktree off the parent's current commit (a new branch, or detached for read-only nodes), then run to the gate. The
   * first prompt is the brief, after the memory core block for a Codex node, followed by the shared memory relevant to it.
   */
  private async startNode(id: string): Promise<void> {
    const { db } = this;
    const node = getNode(db, id)!;
    const parent = getNode(db, node.parentId!)!;
    const key = node.key ?? node.id.slice(0, 8);
    const dir = this.ws!.dirFor(key, node.version);
    let started: NodeRecord;
    try {
      const base = await headCommit(parent.cwd);
      const branch = node.readOnly ? null : branchName(this.taskId, key, node.version);
      await this.ws!.create(id, dir, branch, base);
      updateNode(db, id, { cwd: dir, branch, baseCommit: base });
      started = transitionNode(db, id, 'running');
    } catch (e) {
      const error = `could not prepare the worktree: ${errText(e)}`;
      if (getNode(db, id)!.status === 'queued') transitionNode(db, id, 'running');
      const failed = transitionNode(db, id, 'failed', { error });
      this.reports.push(buildChildReport({ node: failed, changedFiles: [], gate: null, error, status: 'failed' }));
      return;
    }
    this.launch(started, { prompt: await this.firstPrompt(started), resume: false });
  }

  /** A child's first prompt: (Codex only) the memory core block, the brief, then the memory start section when there is one. */
  private async firstPrompt(node: NodeRecord): Promise<string> {
    const memory = this.memory!;
    const parts = node.vendor === 'codex' ? [tag('kernel', memory.coreText)] : [];
    parts.push(node.brief);
    try {
      // Only what the node itself works on selects memory: not its siblings' lines nor the fixed working rules (I5).
      const section = await memory.startSection(node, {
        text: briefTouchText(node.brief, node.doneCommands), relatedKeys: this.relatedKeys(node),
      });
      if (section) parts.push(section);
    } catch (e) {
      this.notice(`Trellis could not select shared memory for node ${node.key ?? node.id.slice(0, 8)}: ${errText(e)}`);
    }
    return parts.join('\n\n');
  }

  /** The keys of the nodes `node` depends on and of its current-version siblings: whose decisions it should know. */
  private relatedKeys(node: NodeRecord): string[] {
    const nodes = listNodes(this.db, this.taskId);
    const superseded = supersededIds(nodes);
    const deps = new Set(listEdges(this.db, this.taskId)
      .filter((e) => e.kind === 'depends_on' && e.from === node.id).map((e) => e.to));
    const related = nodes.filter((n) => n.id !== node.id && n.kind !== 'review'
      && (deps.has(n.id) || (n.parentId === node.parentId && !superseded.has(n.id))));
    return [...new Set(related.map((n) => n.key ?? n.id.slice(0, 8)))];
  }

  /** A failed child the master reopened: it resumes its session in its own worktree with the parent's message. */
  private reopen(id: string, message: string): void {
    const node = getNode(this.db, id)!;
    if (node.status === 'running') this.launch(node, { prompt: tag('parent', message), resume: true });
  }

  /** The node's autonomy: the task's, capped by its role's; a deleted role caps like general-engineer (noticed once per node). */
  private autonomyFor(node: NodeRecord): 'edits' | 'full' {
    const { role, missing } = roleOrDefault(this.db, node.role);
    if (missing && !this.toldMissing.has(node.id)) {
      this.toldMissing.add(node.id);
      this.notice(`node ${node.key ?? node.id.slice(0, 8)} uses role "${node.role}", which no longer exists; it runs with the general-engineer permissions`);
    }
    return capAutonomy(this.input.autonomy, role);
  }

  /** D7: the done gate's permission and ownership check; evidence text, or null when it passes (or does not apply). */
  private async policyFor(node: NodeRecord): Promise<string | null> {
    if (node.readOnly || !node.baseCommit) return null;
    const files = await changedFilesSince(node.cwd, node.baseCommit);
    const { role } = roleOrDefault(this.db, node.role);
    const leases = liveLeases(this.db, node.taskId, this.now()).filter((l) => l.kind === 'path');
    const keyOf = new Map(listNodes(this.db, node.taskId).map((n) => [n.id, n.key ?? n.id.slice(0, 8)]));
    const violations = checkPolicy({
      files, writablePaths: role.writablePaths, roleName: role.name, caseInsensitive: process.platform === 'win32',
      ownPaths: leases.filter((l) => l.nodeId === node.id).map((l) => l.pattern),
      foreign: leases.filter((l) => l.nodeId !== node.id).map((l) => ({ key: keyOf.get(l.nodeId) ?? l.nodeId, pattern: l.pattern })),
    });
    return violations.length === 0 ? null : renderPolicyEvidence(violations, role.name, role.writablePaths);
  }

  /**
   * Whether `node`'s done gate ends with a review (§10): the run reviews, the node writes code (it is not read-only, nor a
   * review node itself) and its role asks for review (a deleted role reviews like general-engineer).
   */
  private reviewOn(node: NodeRecord): boolean {
    return this.reviewer !== null && !node.readOnly && node.kind !== 'review' && roleOrDefault(this.db, node.role).role.review.enabled;
  }

  /**
   * Who reviews `w` (§10, D11). The vendor: for `other`, the first of the task's vendors that is not w's, else w's own (a
   * second session); a named vendor the task does not use falls back the same way, noticed once per role. The model: the
   * review role's route when it points to that vendor, else the task's model for the vendor. `writablePaths` are w's
   * role's, for the reviewer's prompt.
   */
  private reviewerFor(w: NodeRecord): { vendor: Vendor; model: string | null; role: Role; writablePaths: string[] } {
    const { db, input } = this;
    const { role: own } = roleOrDefault(db, w.role);
    const wanted = own.review.vendor;
    const fallback = (): Vendor => input.vendors.find((v) => v !== w.vendor) ?? (w.vendor === 'fake' ? input.masterVendor : w.vendor);
    let vendor: Vendor;
    if (wanted === 'other') vendor = fallback();
    else if (input.vendors.includes(wanted)) vendor = wanted;
    else {
      vendor = fallback();
      if (!this.toldReviewVendor.has(own.name)) {
        this.toldReviewVendor.add(own.name);
        this.notice(`the review vendor of role "${own.name}" is ${wanted}, which this task does not use; its nodes are reviewed on ${vendor} instead`);
      }
    }
    // The review role always exists unless a custom one was deleted meanwhile: then the built-in reviewer reviews.
    const role = getRole(db, own.review.role) ?? getRole(db, REVIEWER_ROLE)!;
    const route = listRoutes(db).find((r) => r.role === role.name);
    const model = (route?.vendor === vendor ? route.model : null) ?? input.models[vendor] ?? null;
    return { vendor, model, role, writablePaths: own.writablePaths };
  }

  /**
   * What the review runner uses of the run. Review turns go through the run's turn scopes, so a review node's permission
   * prompts end with its turn; its endpoint has the reviewer's tools; it gets the memory core block (from its system
   * prompt file, or in front of a Codex reviewer's first prompt), the memory observer and, for Codex, the approvals path.
   */
  private reviewHost(): ReviewHost {
    const memory = this.memory!;
    return {
      db: this.db, taskId: this.taskId, exec: this.turns.executor, waits: this.waits!,
      limits: { checkTimeoutMs: this.limits.checkTimeoutMs, turnTimeoutMs: this.input.turnTimeoutMs },
      register: (id) => {
        this.beatOne(id); // it declares no owns: only its status lease
        return this.host!.register(id, 'reviewer');
      },
      unregister: (id) => { this.host?.unregister(id); },
      release: (id) => this.release(id),
      turnExtras: (r) => {
        const approve = this.approveFor(r);
        return {
          onEvent: (e) => memory.observe(r.id, e),
          ...(memory.coreFile ? { systemPromptFile: memory.coreFile } : {}),
          ...(approve ? { approve } : {}),
          ...(r.vendor === 'codex' ? { promptPrefix: tag('kernel', memory.coreText) } : {}),
        };
      },
      reviewerFor: (w) => this.reviewerFor(w),
      notice: (t) => this.notice(t),
    };
  }

  /** Starts a run of the child to its gate; refused (false, nothing started) while the child has a run (R10). */
  launch(node: NodeRecord, first: { prompt: string; resume: boolean }): boolean {
    const { input } = this;
    if (this.runs.has(node.id)) {
      this.notice(`Trellis internal error: node ${node.key ?? node.id} already has a run; no second run was started`);
      return false;
    }
    this.claim(node);
    const mcp = this.host!.register(node.id, 'worker');
    const ac = new AbortController();
    this.runAcs.set(node.id, ac);
    const approve = this.approveFor(node);
    const memory = this.memory!;
    this.runs.set(node.id, runNodeUntilGate({ db: this.db, exec: this.turns.executor }, node, first, {
      autonomy: this.autonomyFor(node), mcp, noSubagents: true, gateFixMax: this.limits.gateFixMax,
      checkTimeoutMs: this.limits.checkTimeoutMs, turnTimeoutMs: input.turnTimeoutMs,
      signal: AbortSignal.any([this.ac.signal, ac.signal]),
      awaitingAnswer: () => this.steps.awaitsAnswer(node.id),
      onEvent: (e) => memory.observe(node.id, e),
      policy: (n) => this.policyFor(n),
      // A review that could not be completed is told to the user when the run settles (`afterNodeRun`).
      ...(this.reviewOn(node) ? { review: (n: NodeRecord, commit: string, signal: AbortSignal) => this.reviewer!.review(n, commit, signal) } : {}),
      ...(memory.coreFile ? { systemPromptFile: memory.coreFile } : {}),
      ...(approve ? { approve } : {}),
    }).then((result) => this.queue.push({ kind: 'node', nodeId: node.id, result })));
    return true;
  }

  /**
   * D4: in an interactive run, a Codex node's command and file-change approvals go to the user the way Claude's
   * permission prompts do (the node shows `needs_attention`). Claude nodes ask through the MCP permission tool
   * instead, and a headless run gets no hook: its Codex nodes never ask.
   */
  private approveFor(node: NodeRecord): ApproveFn | undefined {
    if (this.input.human.headless || node.vendor !== 'codex') return undefined;
    return (ask, signal) => askPermission(this.handlers!, node.id, ask.detail, signal);
  }

  /**
   * A merge is over (done or failed): the child's session is closed (D2), its report goes to the next wake-up, and a
   * message the user left meanwhile reopens the child.
   */
  private async childMerged(child: NodeRecord, report: ChildReport): Promise<void> {
    const closed = this.release(child.id);
    this.reports.push(report);
    if (report.status === 'done') this.memory?.childMerged(child.id, report.changedFiles, child.doneCommands);
    if (report.status === 'done' && child.readOnly) {
      await closed;
      await this.ws!.drop(child.id);
    }
    this.steps.merged(getNode(this.db, child.id)!);
  }

  private async conclude(ending: Ending): Promise<GraphRunResult> {
    if (ending.kind === 'finish' && ending.outcome === 'done') return this.finishDone(ending.summary);
    this.ac.abort();
    await Promise.all([...this.runs.values(), this.masterTurn]);
    await this.merges?.abandon().catch((e: unknown) => this.notice(`Trellis ${errText(e)}`));
    const error = ending.kind === 'fail' ? ending.error
      : ending.kind === 'finish' ? 'master reported failure'
        : ending.reason === 'timeout' ? 'task timed out' : undefined;
    const summary = ending.kind === 'finish' ? ending.summary : undefined;
    if (summary !== undefined) updateNode(this.db, this.masterId, { summary });
    this.closeOpenNodes(ending.kind === 'stop' ? 'canceled' : 'failed', error);
    const status = ending.kind === 'stop' && ending.reason === 'canceled' ? 'canceled' : 'failed';
    setTaskMerged(this.db, this.taskId, false);
    setTaskStatus(this.db, this.taskId, status, error);
    await this.releaseAll();
    this.releaseTaskLeases();
    // A canceled or stopped task gets no curator; a failed one does (interactive runs only).
    await this.memory?.end({ interactive: !this.input.human.headless, canceled: ending.kind === 'stop' });
    return this.result(status, { error, summary, mergedToTarget: false, keptWorktrees: this.ws?.keptWorktrees ?? false });
  }

  /**
   * The master finished as done: its own uncommitted edits are committed to its branch, then, with approval, the
   * branch is merged into the unchanged target and everything is cleaned up. The merge is offered for approval only
   * while the target can take it.
   */
  private async finishDone(summary: string): Promise<GraphRunResult> {
    const { db, input } = this;
    updateNode(db, this.masterId, { summary });
    transitionNode(db, this.masterId, 'verifying');
    const target = this.repo.branch;
    const committed = await this.commitMasterEdits();
    let problem = committed.problem ?? await targetMergeProblem(input.repoPath, this.masterBranch, this.repo);
    const approved = problem === null && await requestApproval(db, input.human, this.kernelAsks, 'final_merge',
      `Merge ${this.masterBranch} into ${target} in ${input.repoPath}`);
    if (this.stopReason) return this.conclude({ kind: 'stop', reason: this.stopReason });
    if (problem === null) {
      problem = approved
        ? await mergeIntoTarget(input.repoPath, this.masterBranch, this.repo, `trellis: ${input.taskTitle}`)
        : 'the final merge was not approved';
    }
    if (problem) {
      this.notice(committed.notice ?? `The task finished, but Trellis did not merge it into ${target}: ${problem}. The result is on branch ${this.masterBranch}; to merge it yourself, run in ${input.repoPath}: git merge ${this.masterBranch}`);
    } else {
      await this.releaseAll(); // no session may still run in a worktree that goes now
      await this.ws!.removeAll();
    }
    transitionNode(db, this.masterId, 'done');
    setTaskMerged(db, this.taskId, problem === null);
    setTaskStatus(db, this.taskId, 'done');
    this.closeOpenNodes('canceled'); // nothing is left open after a done finish; this releases the endpoints
    this.releaseTaskLeases();
    await this.releaseAll();
    await this.memory?.end({ interactive: !this.input.human.headless, canceled: false });
    return this.result('done', { summary, mergedToTarget: problem === null, keptWorktrees: this.ws!.keptWorktrees });
  }

  /**
   * Commits what the master wrote since the last merge into its worktree (or at all, with no writing child), so
   * the final merge takes it along. Returns why that is not possible (`problem`, with the `notice` for the user
   * when the generic one would mislead), or a null problem.
   */
  private async commitMasterEdits(): Promise<{ problem: string | null; notice?: string }> {
    const master = getNode(this.db, this.masterId)!;
    try {
      if (await mergeInProgress(master.cwd)) return { problem: 'the master worktree has an unfinished merge' };
      const { skipped } = await commitParentEdits(master);
      if (skipped.length > 0) this.notice(`Trellis did not commit build artefacts of the master: ${cappedList(skipped).join(', ')}`);
      return { problem: null };
    } catch (e) {
      const why = `the master's last edits could not be committed: ${errText(e)}`;
      return { problem: why, notice: `${why}. They are in ${master.cwd}; the merged result is on branch ${this.masterBranch}.` };
    }
  }

  /** Every node not yet terminal ends: children are canceled, the master moves to `masterTo` when it can. */
  private closeOpenNodes(masterTo: 'failed' | 'canceled', error?: string): void {
    for (const n of listNodes(this.db, this.taskId)) {
      this.host?.unregister(n.id);
      if (isTerminal(n.status)) continue;
      const to = n.id === this.masterId && canTransition(n.status, masterTo) ? masterTo : 'canceled';
      transitionNode(this.db, n.id, to, to === 'failed' && error !== undefined ? { error } : undefined);
    }
  }

  notice(text: string): void {
    try { this.input.onNotice?.(text, { taskId: this.taskId, masterNodeId: this.masterId }); } catch { /* a failing notice sink must not break the run */ }
  }

  private result(status: GraphRunResult['status'],
    extra: { error?: string | undefined; summary?: string | undefined; mergedToTarget: boolean; keptWorktrees: boolean }): GraphRunResult {
    const { error, summary, ...rest } = extra;
    return { taskId: this.taskId, masterNodeId: this.masterId, status, ...rest,
      ...(error === undefined ? {} : { error }), ...(summary === undefined ? {} : { summary }) };
  }
}

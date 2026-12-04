import { forkTurn, type ForkRunner } from '../adapters/fork.js';
import type { InterjectResult } from '../adapters/session.js';
import { ChannelBroker, PendingNotes } from '../channels/broker.js';
import type { Autonomy, McpEndpoint, NodeRecord, TurnOutcome, Vendor } from '../core/types.js';
import { canTransition, isTerminal } from '../core/stateMachine.js';
import { branchName, headCommit, inspectRepo, mergeInProgress } from '../git/git.js';
import { ReviewRunner, type ReviewHost } from '../review/runner.js';
import { makeReviewHost, pickReviewer, reviewOn } from '../review/wiring.js';
import { reviewedBySameVendor } from '../review/store.js';
import { capAutonomy, listRoles, roleOrDefault } from '../roles/store.js';
import { NO_OWNS } from '../registry/types.js';
import { buildCard, putCard } from '../registry/store.js';
import { startMemoryRun, type MemoryRun } from '../memory/service.js';
import type { Drafter } from '../memory/types.js';
import type { StartTools, ToolHost } from '../mcp/toolServer.js';
import type { Db } from '../store/db.js';
import {
  createNode, createTask, getNode, listEdges, listNodes, recordMetric, setTaskGitInfo, setTaskMerged, setTaskReview,
  setTaskStatus, transitionNode, updateNode,
} from '../store/repo.js';
import { ControlIntake, type GraphControl, type Submitted } from './control.js';
import { requestApproval, TurnScopes, type HumanChannel, type HumanContext } from './human.js';
import { HumanFlow, type HumanEvent } from './humanFlow.js';
import { ChildMerges, commitParentEdits, mergeIntoTarget, targetMergeProblem } from './merge.js';
import {
  PAUSE, runNodeUntilGate, type ApproveFn, type FirstStep, type NodeRunResult, type TurnExecutor, type TurnInput,
} from './nodeRunner.js';
import { briefTouchText, renderPlannerPrompt, tag } from './prompts.js';
import { readyToStart, type GraphLimits, type SchedNode } from './scheduler.js';
import { RunRegistry } from './runRegistry.js';
import { endReviewNodes, StepIn, type StepInHost } from './stepIn.js';
import { buildChildReport, cappedList, failureLines, type ChildReport } from './summary.js';
import { Coordinator, type CoordinatorHost, type ParentEnding } from './coordinator.js';
import { Parents } from './parents.js';
import { askPermission, createToolHandlers, supersededIds, type HandlerContext } from './toolHandlers.js';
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
  | { kind: 'parent'; nodeId: string; outcome: TurnOutcome }
  | { kind: 'node'; nodeId: string; result: NodeRunResult }
  | ({ kind: 'control' } & Submitted)
  | HumanEvent
  | { kind: 'stop' };

type Ending = ParentEnding | { kind: 'stop'; reason: 'canceled' | 'timeout' };
type RunCfg = Parameters<typeof runNodeUntilGate>[3];

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const label = (n: NodeRecord): string => n.key ?? n.id.slice(0, 8);
/** setTimeout fires at once for delays above 2^31-1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;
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
 * merged into the user's branch. A child that may delegate (§7.8) leads a sub-plan of its own the same way, then
 * passes its own done gate and is merged into its parent like any child. The user can step in on any node meanwhile
 * (`onControl`). Never rejects; a repository that is not ready fails before a task is created.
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
  private readonly parents = new Parents();
  /** One per parent node: its turns, reports, nudges and stall checks. The master's exists once the run is set up. */
  private readonly coordinators = new Map<string, Coordinator>();
  /** The parents' turns in flight, until the loop has handled their outcome. */
  private readonly parentTurns = new Map<string, Promise<void>>();
  private readonly runs = new Map<string, Promise<void>>();
  /**
   * Each child run's own abort: aborting it with reason PAUSE pauses that child. A delegating node's covers its turns
   * and its gate, from its start until it ends.
   */
  private readonly runAcs = new Map<string, AbortController>();
  /** Children reopened in a parent's turn that has ended: they start at the next step. */
  private readonly reopenQueue: [string, string][] = [];
  /** Delegating nodes started (or reopened) whose first turn starts at the next wake-up, with its prompt. */
  private readonly firstTurns = new Map<string, string>();
  ws: TaskWorkspace | null = null;
  private merges: ChildMerges | null = null;
  taskId = '';
  masterId = '';
  private masterBranch = '';
  private host: ToolHost | null = null;
  /** Each parent's tools: the master's planner tools, a delegating node's delegate tools. */
  private readonly endpoints = new Map<string, McpEndpoint>();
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
  /** The registry wiring: status and ownership leases, and the done gate's permission check. */
  private registry: RunRegistry | null = null;
  /** Reviews the writing nodes' work as part of their done gate (§10); null when the run does not review. */
  private reviewer: ReviewRunner | null = null;
  /** Roles whose review vendor is not in this task, already noticed. */
  private readonly toldReviewVendor = new Set<string>();

  constructor(private readonly input: GraphRunInput, private readonly repo: { branch: string; head: string }) {
    this.turns = new TurnScopes(input.db, input.exec, { keep: (r) => this.flow?.keeps(r) ?? false });
  }
  get db(): Db { return this.input.db; }
  get models(): Partial<Record<Vendor, string>> { return this.input.models; }
  /** A parent node is one with a coordinator: the master once the run is set up, a delegating node until it ends. */
  isParent(nodeId: string): boolean { return this.coordinators.has(nodeId); }
  parentBusy(nodeId: string): boolean { return this.coordinators.get(nodeId)?.busy ?? false; }
  /** The node or a parent above it has a finish request: the master's covers every node of the task. */
  finishing(nodeId: string): boolean {
    for (let id: string | null = nodeId; id !== null; id = getNode(this.db, id)?.parentId ?? null) {
      if (this.parents.get(id)?.finish) return true;
    }
    return false;
  }
  reportsFor(parentId: string): ChildReport[] | undefined { return this.coordinators.get(parentId)?.reports; }
  /** Nothing merges into a parent while its turn is in flight, nor into one without a coordinator. */
  private parentIdle(parentId: string): boolean {
    const c = this.coordinators.get(parentId);
    return c !== undefined && !c.busy;
  }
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
    this.registry = new RunRegistry({ db, taskId: task.id, now: () => this.now(), notice: (t) => this.notice(t),
      caseInsensitive: process.platform === 'win32' });
    setTaskReview(db, task.id, input.review);
    setTaskGitInfo(db, task.id, { targetBranch: repo.branch, baseCommit: repo.head });
    const ws = this.ws = new TaskWorkspace(input.repoPath, input.dataDir, task.id, (t) => this.notice(t));
    const dir = ws.dirFor('master', 1);
    const master = createNode(db, {
      taskId: task.id, parentId: null, role: 'orchestrator', vendor: input.masterVendor,
      model: input.models[input.masterVendor] ?? null, brief: input.taskText, cwd: dir, key: 'master', title: input.taskTitle, depth: 0,
    });
    this.masterId = master.id;
    const rootState = this.parents.add(master.id, true);
    this.masterBranch = branchName(task.id, 'master', 1);
    await ws.create(master.id, dir, this.masterBranch, repo.head);
    updateNode(db, master.id, { branch: this.masterBranch, baseCommit: repo.head });
    putCard(db, master, buildCard(master, '', NO_OWNS, ORCHESTRATOR_ROLE));
    this.coordinators.set(master.id, new Coordinator(this.coordinatorHost(), rootState, { label: 'master', mustPlan: true }));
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
      masterVendor: input.masterVendor, vendors: input.vendors, models: input.models, parents: this.parents,
      isDelegating: (nodeId) => this.parents.get(nodeId)?.root === false,
      signal: this.ac.signal, turnSignal: (nodeId) => this.turns.signal(nodeId), flow: this.flow, notice: (t) => this.notice(t),
      toldRoutes: new Set(), memory: this.memory, now: () => this.now(), channels, notes,
      ...(this.reviewer ? { review: this.reviewer } : {}),
    };
    this.host = await input.startTools(createToolHandlers(this.handlers));
    this.endpoints.set(master.id, this.host.register(master.id, 'planner'));
    for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, master.id, s);
    this.registry!.heartbeat();
    if (this.limits.heartbeatMs > 0) this.heartbeatTimer = setInterval(() => this.registry!.heartbeat(), Math.min(this.limits.heartbeatMs, MAX_TIMER_MS));
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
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
    const root = this.coordinators.get(this.masterId);
    if (!root) throw new Error('the master has no coordinator');
    // Claude reads the memory core block from its system prompt file; Codex has none, so it leads the first prompt.
    let ending: Ending | null = root.start(input.masterVendor === 'codex'
      ? `${tag('kernel', this.memory!.coreText)}\n\n${planner}` : planner);
    for (;;) {
      if (this.stopReason) return { kind: 'stop', reason: this.stopReason };
      if (ending) return ending;
      if (this.parentTurns.size === 0 && this.runs.size === 0 && !this.waitingForUser()) {
        return { kind: 'fail', error: 'internal error: the graph is stuck with nothing running' };
      }
      const ev = await this.queue.next();
      if (ev.kind === 'parent') ending = await this.afterParentTurn(ev.nodeId, ev.outcome);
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

  /** A child of `parentId` (not a review node) is paused. */
  private childPaused(parentId: string): boolean {
    return listNodes(this.db, this.taskId).some((n) => n.parentId === parentId && n.kind !== 'review' && n.status === 'paused');
  }

  /**
   * A parent's turn ended: what it decided takes effect now (new and reopened nodes may start at the next step), and
   * its coordinator decides what follows. The root's ending is the run's; a delegating node's ends that node only. A
   * delegating node canceled while its turn ran (the part it belonged to ended) only lets its session go.
   */
  private async afterParentTurn(nodeId: string, outcome: TurnOutcome): Promise<Ending | null> {
    this.parentTurns.delete(nodeId);
    const coordinator = this.coordinators.get(nodeId);
    if (!coordinator) {
      void this.release(nodeId);
      return null;
    }
    this.reopenQueue.push(...coordinator.state.reopens);
    coordinator.state.reopens.clear();
    return this.ended(nodeId, await coordinator.turnEnded(outcome));
  }

  /**
   * A child's run settled. Passed: on to its merge. Failed or canceled: reported. Paused, or waiting for an answer
   * (R9): it waits for the user. Then the user's controls that stopped the run are applied. A delegating node's gate
   * that did not pass ends its part (D6).
   */
  private async afterNodeRun(nodeId: string, settled: NodeRunResult): Promise<void> {
    this.runs.delete(nodeId);
    this.runAcs.delete(nodeId);
    this.host?.unregister(nodeId);
    const node = getNode(this.db, nodeId)!;
    const result = this.runResult(node, settled);
    // D2: a child out of its run has no use for its session until it continues (with resume); one that passed keeps it
    // until its merge is over. A child waiting for an answer lets it go too (F1): its endpoint was just unregistered, so
    // that session could no longer reach the kernel's tools; the continuation registers a new endpoint and session.
    if (result.status !== 'passed') void this.release(nodeId);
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
      this.parentOf(node)?.childPassed(result.commit !== null);
      this.merges!.push({ nodeId, result });
    } else if (result.status === 'failed' || result.status === 'canceled') {
      // §7.3: a child whose fix attempts ran out wakes its parent with the evidence of the check that failed last.
      const lines = result.status === 'failed' ? failureLines(result.failure, reviewedBySameVendor(this.db, nodeId)) : {};
      this.report(node, result.status === 'canceled'
        ? buildChildReport({ node, changedFiles: [], gate: null, status: 'canceled' })
        : buildChildReport({ node, finalText: result.finalText, changedFiles: [], gate: result.gate, error: result.error, status: 'failed',
          ...lines }));
    }
    await this.steps.settled(nodeId, result);
    if ((result.status === 'failed' || result.status === 'canceled') && this.coordinators.has(nodeId)) await this.endLead(nodeId);
  }

  /**
   * What a settled run comes to: a run whose node was canceled meanwhile (the part it belonged to ended) is canceled,
   * whatever it passed; a delegating node's gate reports the summary of its last node_finish (D6).
   */
  private runResult(node: NodeRecord, r: NodeRunResult): NodeRunResult {
    if (r.status === 'passed' && node.status === 'canceled') return { status: 'canceled' };
    const summary = this.parents.get(node.id)?.finish?.summary;
    return summary !== undefined && (r.status === 'passed' || r.status === 'failed') ? { ...r, finalText: summary } : r;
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
   * After each event: merge passed children into each idle parent; each conflict is handed to its own parent for one
   * turn (the merge waits in that parent's worktree). Then start reopened and ready nodes, and wake every idle parent,
   * the deepest first, so that a node that ends has reported before its parent is woken; a delegating node just started
   * gets its first turn. Each coordinator decides with what; the master's ending is the run's.
   */
  private async step(): Promise<Ending | null> {
    this.registry!.releaseEnded();
    let ending: Ending | null = null;
    for (const c of await this.merges!.drain((id) => this.parentIdle(id))) {
      ending = await this.ended(c.parentId, this.coordinators.get(c.parentId)?.conflict(c.key, c.files) ?? null) ?? ending;
    }
    if (ending) return ending;
    this.registry!.releaseEnded(); // a merge that just finished made its child `done`: its ownership ends before the next nodes claim theirs
    if (!this.ac.signal.aborted) {
      for (const [id, message] of this.reopenQueue.splice(0)) this.reopen(id, message);
      for (const id of readyToStart(this.schedNodes(), this.limits.maxParallel)) await this.startNode(id);
    }
    const depth = (c: Coordinator): number => getNode(this.db, c.state.nodeId)?.depth ?? 0;
    for (const c of [...this.coordinators.values()].sort((a, b) => depth(b) - depth(a))) {
      const id = c.state.nodeId;
      const first = this.firstTurns.get(id);
      this.firstTurns.delete(id);
      ending = await this.ended(id, first === undefined ? c.wake() : c.start(first));
      if (ending) return ending;
    }
    return null;
  }

  /** A parent's ending: the master's is the run's (returned); a delegating node's ends that node only (D6). */
  private async ended(nodeId: string, ending: ParentEnding | null): Promise<ParentEnding | null> {
    if (ending === null || nodeId === this.masterId) return ending;
    await this.leadEnded(nodeId, ending);
    return null;
  }

  /**
   * Scheduler view of the task, built from processed events only: a node whose run has settled but whose event
   * the loop has not handled yet still counts as running (the runner already wrote its terminal status), and
   * nodes created during their parent's turn in flight are hidden until it ends. D7: a delegating node holds a slot only
   * while its turn or its gate runs, not while it waits for its sub-nodes; a review node never holds one.
   */
  private schedNodes(): SchedNode[] {
    const nodes = listNodes(this.db, this.taskId);
    const edges = listEdges(this.db, this.taskId);
    const superseded = supersededIds(nodes);
    return nodes.filter((n) => !this.parents.isFresh(n.id)).map((n) => ({
      id: n.id, parentId: n.parentId, status: this.runs.has(n.id) ? 'running' : n.status, superseded: superseded.has(n.id),
      dependsOn: edges.filter((e) => e.kind === 'depends_on' && e.from === n.id).map((e) => e.to), kind: n.kind,
      ...(n.parentId !== null && this.coordinators.has(n.id) ? { holdsSlot: this.parentTurns.has(n.id) || this.runs.has(n.id) }
        : n.kind === 'review' ? { holdsSlot: false } : {}),
    }));
  }

  /**
   * Starts a turn of the parent `nodeId` in its own worktree, with its tools (the master's planner tools, a delegating
   * node's delegate tools), the memory core block and (Codex) the user's approvals; its outcome comes back as a `parent`
   * event. A delegating node's turn is also a child's: its role caps its autonomy, it may run its own checks, and its
   * own abort stops it (D5).
   */
  private startTurn(nodeId: string, prompt: string): void {
    const node = getNode(this.db, nodeId)!;
    const memory = this.memory!;
    const root = node.parentId === null;
    const own = this.runAcs.get(nodeId);
    const turn: TurnInput = {
      node, prompt, resume: node.sessionId !== null, autonomy: root ? 'edits' : this.autonomyFor(node), mcp: this.endpoints.get(nodeId)!,
      allowCommands: root ? [] : node.doneCommands, noSubagents: false, timeoutMs: this.input.turnTimeoutMs,
      signal: own ? AbortSignal.any([this.ac.signal, own.signal]) : this.ac.signal,
      onEvent: (e) => memory.observe(node.id, e),
    };
    if (memory.coreFile) turn.systemPromptFile = memory.coreFile;
    const approve = this.approveFor(node);
    if (approve) turn.approve = approve;
    this.parentTurns.set(nodeId, this.turns.executor.run(turn)
      .catch((e: unknown): TurnOutcome => ({ ok: false, error: errText(e), exitCode: null, timedOut: false, canceled: false }))
      .then((outcome) => this.queue.push({ kind: 'parent', nodeId, outcome })));
  }

  /** What a coordinator uses of this run: each parent has its own mail and chat note from the user. */
  private coordinatorHost(): CoordinatorHost {
    return {
      db: this.db, taskId: this.taskId, limits: this.limits, human: this.input.human, signal: this.ac.signal,
      startTurn: (id, prompt) => this.startTurn(id, prompt),
      schedNodes: () => this.schedNodes(),
      mail: (id) => this.steps.mailFor(id),
      mailSent: (id) => this.steps.mailSent(id),
      finishSetAside: (id) => this.steps.finishSetAside(id),
      chatNote: (id) => this.steps.chatNoteFor(id),
      chatSent: (id) => this.steps.chatSent(id),
      requestPending: (id) => this.flow?.pending(id) ?? false,
      childPaused: (parentId) => this.childPaused(parentId),
      stopped: () => this.stopReason !== null,
    };
  }

  /** The coordinator of the child's parent: the child's progress goes to it. */
  private parentOf(child: NodeRecord): Coordinator | undefined {
    return child.parentId === null ? undefined : this.coordinators.get(child.parentId);
  }

  /**
   * Hands a child's report to its parent's next wake-up. A parent that has ended hears nothing more (its part ended with
   * it); a parent that has not and leads no sub-plan is the kernel's error, told to the user.
   */
  report(child: NodeRecord, report: ChildReport): void {
    const parent = child.parentId === null ? undefined : getNode(this.db, child.parentId);
    const c = this.parentOf(child);
    if (c) c.reports.push(report);
    else if (parent && !isTerminal(parent.status)) {
      this.notice(`Trellis internal error: the report of node ${label(child)} was lost, because its parent node ${label(parent)} leads no sub-plan`);
    }
  }

  /**
   * Worktree off the parent's current commit (a new branch, or detached for read-only nodes), then run to the gate, or
   * (a node that may delegate) a first turn as a parent of its own. The first prompt is the brief, after the memory core
   * block for a Codex node, followed by the shared memory relevant to it.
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
      this.report(failed, buildChildReport({ node: failed, changedFiles: [], gate: null, error, status: 'failed' }));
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

  /** A failed child its parent reopened: it resumes its session in its own worktree with the parent's message. */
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

  /** The review runner's view of this run: its turns run through the run's scopes, with the memory core block and approvals. */
  private reviewHost(): ReviewHost {
    const memory = this.memory!;
    const task = { vendors: this.input.vendors, masterVendor: this.input.masterVendor, models: this.input.models };
    return makeReviewHost({
      db: this.db, taskId: this.taskId, exec: this.turns.executor, waits: this.waits!,
      limits: { checkTimeoutMs: this.limits.checkTimeoutMs, turnTimeoutMs: this.input.turnTimeoutMs },
      register: (id) => this.host!.register(id, 'reviewer'), unregister: (id) => { this.host?.unregister(id); },
      release: (id) => this.release(id), beat: (id) => this.registry!.beatOne(id),
      turnExtras: (r) => {
        const approve = this.approveFor(r);
        return { onEvent: (e) => memory.observe(r.id, e), ...(memory.coreFile ? { systemPromptFile: memory.coreFile } : {}),
          ...(approve ? { approve } : {}), ...(r.vendor === 'codex' ? { promptPrefix: tag('kernel', memory.coreText) } : {}) };
      },
      pick: (w) => pickReviewer(this.db, w, task, this.toldReviewVendor, (t) => this.notice(t)), notice: (t) => this.notice(t),
    });
  }

  /**
   * Starts a run of the child to its gate; refused (false, nothing started) while the child has a run or leads a
   * sub-plan (R10). A node that may delegate starts as a parent of its own instead (`lead`).
   */
  launch(node: NodeRecord, first: { prompt: string; resume: boolean }): boolean {
    if (this.runs.has(node.id) || this.coordinators.has(node.id)) {
      this.notice(`Trellis internal error: node ${node.key ?? node.id} already has a run; no second run was started`);
      return false;
    }
    if (node.mayDelegate) {
      this.lead(node, first.prompt);
      return true;
    }
    this.registry!.claim(node);
    const ac = new AbortController();
    this.runAcs.set(node.id, ac);
    this.startRun(node, first, ac, {
      mcp: this.host!.register(node.id, 'worker'), noSubagents: true, awaitingAnswer: () => this.steps.awaitsAnswer(node.id),
      // A review that could not be completed is told to the user when the run settles (`afterNodeRun`).
      ...(reviewOn(this.db, this.reviewer !== null, node) ? { review: (n: NodeRecord, commit: string, signal: AbortSignal) => this.reviewer!.review(n, commit, signal) } : {}),
    });
    return true;
  }

  /** A run of the node to its done gate, with the permission check, the memory observer and approvals; it settles as a `node` event. */
  private startRun(node: NodeRecord, first: FirstStep, ac: AbortController,
    own: Pick<RunCfg, 'mcp' | 'noSubagents' | 'awaitingAnswer' | 'review' | 'giveUp'>): void {
    const approve = this.approveFor(node);
    const memory = this.memory!;
    this.runs.set(node.id, runNodeUntilGate({ db: this.db, exec: this.turns.executor }, node, first, {
      autonomy: this.autonomyFor(node), gateFixMax: this.limits.gateFixMax,
      checkTimeoutMs: this.limits.checkTimeoutMs, turnTimeoutMs: this.input.turnTimeoutMs,
      signal: AbortSignal.any([this.ac.signal, ac.signal]),
      onEvent: (e) => memory.observe(node.id, e),
      policy: (n) => this.registry!.policyFor(n),
      ...(memory.coreFile ? { systemPromptFile: memory.coreFile } : {}),
      ...(approve ? { approve } : {}),
      ...own,
    }).then((result) => this.queue.push({ kind: 'node', nodeId: node.id, result })));
  }

  /**
   * A node that may delegate (§7.8) starts, or goes on once reopened, as a parent of its own: its run state, a
   * coordinator (it need not plan), the delegate tools, its leases and its own abort. Its first turn, with `prompt`,
   * starts at the next wake-up.
   */
  private lead(node: NodeRecord, prompt: string): void {
    const state = this.parents.add(node.id, false);
    this.coordinators.set(node.id, new Coordinator(this.coordinatorHost(), state, { label: `node ${label(node)}`, mustPlan: false }));
    this.endpoints.set(node.id, this.host!.register(node.id, 'delegate'));
    this.runAcs.set(node.id, new AbortController());
    this.registry!.claim(node);
    this.firstTurns.set(node.id, prompt);
  }

  /**
   * A delegating node's ending (D6). Finished as done: its done gate runs, without review (its sub-nodes were reviewed
   * each); a node_finish as failed in a fix turn stops it. Finished as failed, or failed by the kernel: it fails, its
   * parent gets the report, and its part ends.
   */
  private async leadEnded(nodeId: string, ending: ParentEnding): Promise<void> {
    const state = this.parents.get(nodeId)!;
    if (ending.kind === 'finish' && ending.outcome === 'done') {
      state.gate = true;
      this.startRun(getNode(this.db, nodeId)!, { gateOnly: true, finalText: ending.summary }, this.runAcs.get(nodeId)!, {
        mcp: this.endpoints.get(nodeId)!, noSubagents: false,
        giveUp: () => (state.finish?.outcome === 'failed' ? `finished as failed: ${state.finish.summary}` : null),
      });
      return;
    }
    const error = ending.kind === 'finish' ? `finished as failed: ${ending.summary}` : ending.error;
    const failed = transitionNode(this.db, nodeId, 'failed', { error });
    this.report(failed, buildChildReport({
      node: failed, ...(ending.kind === 'finish' ? { finalText: ending.summary } : {}), changedFiles: [], gate: null, error, status: 'failed',
    }));
    void this.release(nodeId);
    await this.endLead(nodeId);
  }

  /**
   * A delegating node has ended (failed, or done or failed at its merge): it leads no sub-plan any more, and what is still
   * open below it is canceled (D6): their runs and turns stop, they end `canceled`, their requests go and their sessions
   * are released, and the merges waiting in their worktrees and its own are abandoned. Its part is over: nothing below it
   * reports any more.
   */
  private async endLead(nodeId: string): Promise<void> {
    const node = getNode(this.db, nodeId)!;
    const error = `node ${label(node)} ${node.status}`;
    const ended = [nodeId];
    this.dropLead(nodeId);
    for (const d of this.openBelow(nodeId)) {
      this.runAcs.get(d.id)?.abort();
      this.merges!.withdraw(d.id);
      this.steps.cancel(d, error);
      if (!this.runs.has(d.id) && !this.parentTurns.has(d.id)) void this.release(d.id); // else once its run or turn is over
      if (this.coordinators.has(d.id)) {
        this.dropLead(d.id);
        ended.push(d.id);
      }
    }
    for (const id of ended) await this.merges!.dropParent(id).catch((e: unknown) => this.notice(`Trellis ${errText(e)}`));
  }

  /** The node leads no sub-plan any more: its coordinator, run state, tools, requests and unheard mail go; a turn of it stops. */
  private dropLead(id: string): void {
    this.coordinators.delete(id);
    this.parents.remove(id);
    this.firstTurns.delete(id);
    this.endpoints.delete(id);
    this.host?.unregister(id);
    this.runAcs.get(id)?.abort();
    this.runAcs.delete(id);
    this.flow?.withdraw(id);
    this.steps.parentEnded(id);
  }

  /** The work nodes below `nodeId` that are not over, each listed before its own children. */
  private openBelow(nodeId: string): NodeRecord[] {
    const nodes = listNodes(this.db, this.taskId).filter((n) => n.kind !== 'review');
    const below: NodeRecord[] = [];
    for (let level = new Set([nodeId]); level.size > 0;) {
      const next = nodes.filter((n) => n.parentId !== null && level.has(n.parentId));
      below.push(...next);
      level = new Set(next.map((n) => n.id));
    }
    return below.filter((n) => !isTerminal(n.status));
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
   * message the user left meanwhile reopens the child. A delegating node's part ends with its merge.
   */
  private async childMerged(child: NodeRecord, report: ChildReport): Promise<void> {
    const closed = this.release(child.id);
    this.report(child, report);
    if (report.status === 'done') this.memory?.childMerged(child.id, report.changedFiles, child.doneCommands);
    if (report.status === 'done' && child.readOnly) {
      await closed;
      await this.ws!.drop(child.id);
    }
    this.steps.merged(getNode(this.db, child.id)!);
    if (this.coordinators.has(child.id)) await this.endLead(child.id);
  }

  private async conclude(ending: Ending): Promise<GraphRunResult> {
    if (ending.kind === 'finish' && ending.outcome === 'done') return this.finishDone(ending.summary);
    this.ac.abort();
    await Promise.all([...this.runs.values(), ...this.parentTurns.values()]);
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
    this.registry?.releaseAll();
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
    this.registry?.releaseAll();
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

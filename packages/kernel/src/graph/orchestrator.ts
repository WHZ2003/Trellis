import path from 'node:path';
import type { Autonomy, McpEndpoint, NodeRecord, TurnOutcome, Vendor } from '../core/types.js';
import { canTransition, isTerminal } from '../core/stateMachine.js';
import { addWorktree, branchName, changedFiles, deleteBranch, headCommit, inspectRepo, removeWorktree } from '../git/git.js';
import type { StartTools, ToolHost } from '../mcp/toolServer.js';
import type { Db } from '../store/db.js';
import {
  createNode, createTask, getNode, listEdges, listNodes, recordMetric, setNodeSession, setTaskGitInfo, setTaskStatus,
  transitionNode, updateNode,
} from '../store/repo.js';
import { requestApproval, type HumanChannel } from './human.js';
import { mergeChild, mergeIntoTarget } from './merge.js';
import { runNodeUntilGate, type NodeRunResult, type TurnExecutor, type TurnInput } from './nodeRunner.js';
import { renderFinishNudge, renderPlannerPrompt, renderPlanNudge, renderWake, tag } from './prompts.js';
import { readyToStart, wakeReason, type GraphLimits, type SchedNode } from './scheduler.js';
import { buildChildReport, type ChildReport } from './summary.js';
import { createToolHandlers, supersededIds, type RunState } from './toolHandlers.js';

export interface GraphRunInput {
  db: Db; repoPath: string; dataDir: string; taskTitle: string; taskText: string; masterVendor: Vendor;
  vendors: Vendor[]; models: Partial<Record<Vendor, string>>; autonomy: Exclude<Autonomy, 'read'>;
  exec: TurnExecutor; startTools: StartTools; human: HumanChannel; limits: GraphLimits;
  turnTimeoutMs: number; taskTimeoutMs: number; signal: AbortSignal; onNotice?: (text: string) => void;
}

export interface GraphRunResult {
  taskId: string; masterNodeId: string; status: 'done' | 'failed' | 'canceled'; error?: string; summary?: string;
  mergedToTarget: boolean; keptWorktrees: boolean;
}

/** What settled promises report to the loop. Nothing else may change run state outside the loop. */
type LoopEvent =
  | { kind: 'master'; outcome: TurnOutcome }
  | { kind: 'node'; nodeId: string; result: NodeRunResult }
  | { kind: 'stop' };

type Ending =
  | { kind: 'finish'; outcome: 'done' | 'failed'; summary: string }
  | { kind: 'fail'; error: string }
  | { kind: 'stop'; reason: 'canceled' | 'timeout' };

type Passed = Extract<NodeRunResult, { status: 'passed' }>;

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** setTimeout fires at once for delays above 2^31-1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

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
 * merged into the user's branch. Never rejects; a repository that is not ready fails before a task is created.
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

class GraphRun {
  private readonly queue = new EventQueue();
  /** Aborts every turn and gate: linked to the caller's signal, the task timeout, and our own shutdown. */
  private readonly ac = new AbortController();
  private stopReason: 'canceled' | 'timeout' | null = null;
  private readonly state: RunState = { planAccepted: false, finish: null, fresh: new Set() };
  private readonly runs = new Map<string, Promise<void>>();
  private masterTurn: Promise<void> | null = null;
  private readonly merges: { nodeId: string; result: Passed }[] = [];
  private readonly reports: ChildReport[] = [];
  /** Worktrees still on disk, by node id; branches this task created. */
  private readonly worktrees = new Map<string, string>();
  private readonly branches: string[] = [];
  private rounds = 0;
  private planNudges = 0;
  private finishNudges = 0;
  private taskId = '';
  private masterId = '';
  private masterBranch = '';
  private host: ToolHost | null = null;
  private plannerEndpoint: McpEndpoint | null = null;

  constructor(private readonly input: GraphRunInput, private readonly repo: { branch: string; head: string }) {}
  private get db(): Db { return this.input.db; }
  private get limits(): GraphLimits { return this.input.limits; }

  async execute(): Promise<GraphRunResult> {
    const stop = (reason: 'canceled' | 'timeout'): void => {
      if (this.stopReason) return;
      this.stopReason = reason;
      this.ac.abort();
      this.queue.push({ kind: 'stop' });
    };
    const onAbort = (): void => stop('canceled');
    const timer = setTimeout(() => stop('timeout'), Math.min(this.input.taskTimeoutMs, MAX_TIMER_MS));
    this.input.signal.addEventListener('abort', onAbort, { once: true });
    if (this.input.signal.aborted) onAbort();
    try {
      await this.setup();
      return await this.conclude(await this.loop());
    } catch (e) {
      const error = `internal error: ${errText(e)}`;
      try {
        return await this.conclude({ kind: 'fail', error });
      } catch {
        return this.result('failed', { error, mergedToTarget: false, keptWorktrees: this.worktrees.size > 0 });
      }
    } finally {
      clearTimeout(timer);
      this.input.signal.removeEventListener('abort', onAbort);
      await this.host?.close().catch(() => undefined);
    }
  }

  /** Task, master node on its own branch and worktree, planner tools; the master ends up `running`. */
  private async setup(): Promise<void> {
    const { db, input, repo } = this;
    const task = createTask(db, { title: input.taskTitle, description: input.taskText, repoPath: input.repoPath, mode: 'graph' });
    this.taskId = task.id;
    setTaskGitInfo(db, task.id, { targetBranch: repo.branch, baseCommit: repo.head });
    const dir = this.worktreeDir('master', 1);
    const master = createNode(db, {
      taskId: task.id, parentId: null, role: 'orchestrator', vendor: input.masterVendor,
      model: input.models[input.masterVendor] ?? null, brief: input.taskText, cwd: dir, key: 'master', title: input.taskTitle, depth: 0,
    });
    this.masterId = master.id;
    this.masterBranch = branchName(task.id, 'master', 1);
    await addWorktree(input.repoPath, dir, { branch: this.masterBranch, base: repo.head });
    this.worktrees.set(master.id, dir);
    this.branches.push(this.masterBranch);
    updateNode(db, master.id, { branch: this.masterBranch, baseCommit: repo.head });
    this.host = await input.startTools(createToolHandlers({
      db, taskId: task.id, masterId: master.id, human: input.human, limits: this.limits,
      masterVendor: input.masterVendor, vendors: input.vendors, models: input.models, state: this.state,
    }));
    this.plannerEndpoint = this.host.register(master.id, 'planner');
    for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, master.id, s);
  }

  private async loop(): Promise<Ending> {
    const { limits, input } = this;
    let ending = this.startMaster(renderPlannerPrompt({
      taskText: input.taskText,
      limits: { maxDepth: limits.maxDepth, maxFanout: limits.maxFanout, maxTotalNodes: limits.maxTotalNodes, vendors: input.vendors },
    }));
    for (;;) {
      if (this.stopReason) return { kind: 'stop', reason: this.stopReason };
      if (ending) return ending;
      if (!this.masterTurn && this.runs.size === 0) return { kind: 'fail', error: 'internal error: the graph is stuck with nothing running' };
      const ev = await this.queue.next();
      if (ev.kind === 'master') ending = this.afterMasterTurn(ev.outcome);
      else if (ev.kind === 'node') this.afterNodeRun(ev.nodeId, ev.result);
      if (!ending && !this.stopReason) ending = await this.step();
    }
  }

  private afterMasterTurn(outcome: TurnOutcome): Ending | null {
    this.masterTurn = null;
    this.state.fresh.clear();
    if (outcome.sessionId) setNodeSession(this.db, this.masterId, outcome.sessionId);
    if (this.state.finish) return { kind: 'finish', ...this.state.finish };
    if (!outcome.ok) {
      const why = outcome.error ?? (outcome.timedOut ? 'turn timed out' : outcome.canceled ? 'turn canceled' : 'turn failed');
      return { kind: 'fail', error: `master turn failed: ${why}` };
    }
    if (this.state.planAccepted) return null;
    if (this.planNudges >= this.limits.planNudges) return { kind: 'fail', error: 'master produced no plan' };
    return this.nudge('plan', renderPlanNudge());
  }

  private afterNodeRun(nodeId: string, result: NodeRunResult): void {
    this.runs.delete(nodeId);
    this.host?.unregister(nodeId);
    if (result.status === 'passed') {
      this.merges.push({ nodeId, result });
      return;
    }
    const node = getNode(this.db, nodeId)!;
    this.reports.push(result.status === 'canceled'
      ? buildChildReport({ node, changedFiles: [], gate: null, status: 'canceled' })
      : buildChildReport({ node, finalText: result.finalText, changedFiles: [], gate: result.gate, error: result.error, status: 'failed' }));
  }

  /** After each event: merge passed children (only while the master is idle), start ready nodes, wake the master. */
  private async step(): Promise<Ending | null> {
    if (!this.masterTurn) {
      for (const m of this.merges.splice(0)) await this.mergeIntoParent(m.nodeId, m.result);
    }
    if (!this.ac.signal.aborted) {
      for (const id of readyToStart(this.schedNodes(), this.limits.maxParallel)) await this.startNode(id);
    }
    if (this.masterTurn || !this.state.planAccepted || this.ac.signal.aborted) return null;
    const reason = wakeReason(this.masterId, this.schedNodes(), this.reports.length, this.limits.barrier);
    if (reason === 'reports') {
      const children = listNodes(this.db, this.taskId).filter((n) => n.parentId === this.masterId);
      const ending = this.startMaster(renderWake({
        reports: this.reports, nodes: children.map((n) => ({ key: n.key ?? n.id, title: n.title, status: n.status })),
      }));
      if (this.masterTurn) {
        this.reports.length = 0;
        this.finishNudges = 0;
      }
      return ending;
    }
    if (reason === 'idle') {
      if (this.finishNudges >= this.limits.finishNudges) return { kind: 'fail', error: 'master did not finish' };
      return this.nudge('finish', renderFinishNudge());
    }
    return null;
  }

  /** Scheduler view of the task; nodes created during the master turn in flight are hidden until it ends. */
  private schedNodes(): SchedNode[] {
    const nodes = listNodes(this.db, this.taskId);
    const edges = listEdges(this.db, this.taskId);
    const superseded = supersededIds(nodes);
    return nodes.filter((n) => !this.state.fresh.has(n.id)).map((n) => ({
      id: n.id, parentId: n.parentId, status: n.status, superseded: superseded.has(n.id),
      dependsOn: edges.filter((e) => e.kind === 'depends_on' && e.from === n.id).map((e) => e.to),
    }));
  }

  private startMaster(prompt: string): Ending | null {
    if (this.rounds >= this.limits.maxMasterRounds) {
      return { kind: 'fail', error: `master exceeded ${this.limits.maxMasterRounds} rounds` };
    }
    if (this.ac.signal.aborted) return null;
    this.rounds++;
    const node = getNode(this.db, this.masterId)!;
    const turn: TurnInput = {
      node, prompt, resume: node.sessionId !== null, autonomy: 'edits', mcp: this.plannerEndpoint!, allowCommands: [],
      noSubagents: false, timeoutMs: this.input.turnTimeoutMs, signal: this.ac.signal,
    };
    this.masterTurn = this.input.exec.run(turn)
      .catch((e: unknown): TurnOutcome => ({ ok: false, error: errText(e), exitCode: null, timedOut: false, canceled: false }))
      .then((outcome) => this.queue.push({ kind: 'master', outcome }));
    return null;
  }

  private nudge(kind: 'plan' | 'finish', text: string): Ending | null {
    const ending = this.startMaster(tag('kernel', text));
    if (ending || !this.masterTurn) return ending;
    if (kind === 'plan') this.planNudges++;
    else this.finishNudges++;
    recordMetric(this.db, { taskId: this.taskId, nodeId: this.masterId, kind: 'kernel_nudge', detail: { kind } });
    return null;
  }

  /** Worktree off the parent's current commit (a new branch, or detached for read-only nodes), then run to the gate. */
  private async startNode(id: string): Promise<void> {
    const { db, input } = this;
    const node = getNode(db, id)!;
    const parent = getNode(db, node.parentId!)!;
    const key = node.key ?? node.id.slice(0, 8);
    const dir = this.worktreeDir(key, node.version);
    let started: NodeRecord;
    try {
      const base = await headCommit(parent.cwd);
      const branch = node.readOnly ? null : branchName(this.taskId, key, node.version);
      await addWorktree(input.repoPath, dir, branch ? { branch, base } : { detachedAt: base });
      this.worktrees.set(id, dir);
      if (branch) this.branches.push(branch);
      updateNode(db, id, { cwd: dir, branch, baseCommit: base });
      started = transitionNode(db, id, 'running');
    } catch (e) {
      const error = `could not prepare the worktree: ${errText(e)}`;
      if (getNode(db, id)!.status === 'queued') transitionNode(db, id, 'running');
      const failed = transitionNode(db, id, 'failed', { error });
      this.reports.push(buildChildReport({ node: failed, changedFiles: [], gate: null, error, status: 'failed' }));
      return;
    }
    const mcp = this.host!.register(id, 'worker');
    this.runs.set(id, runNodeUntilGate({ db, exec: input.exec }, started, { prompt: started.brief, resume: false }, {
      autonomy: input.autonomy, mcp, noSubagents: true, gateFixMax: this.limits.gateFixMax,
      checkTimeoutMs: this.limits.checkTimeoutMs, turnTimeoutMs: input.turnTimeoutMs, signal: this.ac.signal,
    }).then((result) => this.queue.push({ kind: 'node', nodeId: id, result })));
  }

  /** A passed child is merged into its parent (read-only or unchanged children skip the merge) and reported. */
  private async mergeIntoParent(nodeId: string, result: Passed): Promise<void> {
    const { db } = this;
    const child = getNode(db, nodeId)!;
    if (child.status !== 'verifying') return;
    let error: string | null = null;
    if (child.branch && result.commit !== null) {
      try {
        const merged = await mergeChild({ db, taskId: this.taskId }, getNode(db, child.parentId!)!, child);
        if (!merged.ok) error = `merge conflict: ${merged.conflicts.join(', ')}`;
      } catch (e) {
        error = `merge failed: ${errText(e)}`;
      }
    }
    if (error) {
      const failed = transitionNode(db, nodeId, 'failed', { error });
      this.reports.push(buildChildReport({ node: failed, finalText: result.finalText, changedFiles: [], gate: result.gate, error, status: 'failed' }));
      return;
    }
    const files = child.branch && child.baseCommit ? await changedFiles(child.cwd, child.baseCommit).catch(() => []) : [];
    const report = buildChildReport({ node: transitionNode(db, nodeId, 'done'), finalText: result.finalText, changedFiles: files, gate: result.gate, status: 'done' });
    updateNode(db, nodeId, { summary: report.summary });
    this.reports.push(report);
    if (child.readOnly) await this.dropWorktree(nodeId);
  }

  private async conclude(ending: Ending): Promise<GraphRunResult> {
    if (ending.kind === 'finish' && ending.outcome === 'done') return this.finishDone(ending.summary);
    this.ac.abort();
    await Promise.all([...this.runs.values(), this.masterTurn]);
    const error = ending.kind === 'fail' ? ending.error
      : ending.kind === 'finish' ? 'master reported failure'
        : ending.reason === 'timeout' ? 'task timed out' : undefined;
    const summary = ending.kind === 'finish' ? ending.summary : undefined;
    if (summary !== undefined) updateNode(this.db, this.masterId, { summary });
    this.closeOpenNodes(ending.kind === 'stop' ? 'canceled' : 'failed', error);
    const status = ending.kind === 'stop' && ending.reason === 'canceled' ? 'canceled' : 'failed';
    setTaskStatus(this.db, this.taskId, status, error);
    return this.result(status, { error, summary, mergedToTarget: false, keptWorktrees: this.worktrees.size > 0 });
  }

  /** The master finished as done: with approval, merge its branch into the unchanged target, then clean up. */
  private async finishDone(summary: string): Promise<GraphRunResult> {
    const { db, input } = this;
    updateNode(db, this.masterId, { summary });
    transitionNode(db, this.masterId, 'verifying');
    const target = this.repo.branch;
    const approved = await requestApproval(db, this.taskId, input.human, 'final_merge',
      `Merge ${this.masterBranch} into ${target} in ${input.repoPath}`);
    if (this.stopReason) return this.conclude({ kind: 'stop', reason: this.stopReason });
    const problem = approved
      ? await mergeIntoTarget(input.repoPath, this.masterBranch, this.repo, `trellis: ${input.taskTitle}`)
      : 'the final merge was not approved';
    if (problem) {
      this.notice(`The task finished, but Trellis did not merge it into ${target}: ${problem}. The result is on branch ${this.masterBranch}; to merge it yourself, run in ${input.repoPath}: git merge ${this.masterBranch}`);
    } else {
      await this.removeTaskGitState();
    }
    transitionNode(db, this.masterId, 'done');
    setTaskStatus(db, this.taskId, 'done');
    this.closeOpenNodes('canceled'); // nothing is left open after a done finish; this releases the endpoints
    return this.result('done', { summary, mergedToTarget: problem === null, keptWorktrees: this.worktrees.size > 0 });
  }

  private async removeTaskGitState(): Promise<void> {
    for (const id of [...this.worktrees.keys()]) await this.dropWorktree(id);
    for (const b of this.branches) {
      try {
        await deleteBranch(this.input.repoPath, b);
      } catch (e) {
        this.notice(`Trellis could not delete branch ${b}: ${errText(e)}`);
      }
    }
  }

  private async dropWorktree(nodeId: string): Promise<void> {
    const dir = this.worktrees.get(nodeId);
    if (!dir) return;
    try {
      await removeWorktree(this.input.repoPath, dir);
      this.worktrees.delete(nodeId);
    } catch (e) {
      this.notice(`Trellis could not remove the worktree ${dir}: ${errText(e)}`);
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

  private worktreeDir(key: string, version: number): string {
    return path.join(this.input.dataDir, 'wt', this.taskId.slice(0, 8), `${key}-v${version}`);
  }

  private notice(text: string): void {
    try { this.input.onNotice?.(text); } catch { /* a failing notice sink must not break the run */ }
  }

  private result(status: GraphRunResult['status'],
    extra: { error?: string | undefined; summary?: string | undefined; mergedToTarget: boolean; keptWorktrees: boolean }): GraphRunResult {
    const { error, summary, ...rest } = extra;
    return { taskId: this.taskId, masterNodeId: this.masterId, status, ...rest,
      ...(error === undefined ? {} : { error }), ...(summary === undefined ? {} : { summary }) };
  }
}

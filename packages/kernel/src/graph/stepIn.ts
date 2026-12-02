import { isTerminal } from '../core/stateMachine.js';
import type { NodeRecord, NodeStatus, Vendor } from '../core/types.js';
import { inTransaction } from '../store/changes.js';
import type { Db } from '../store/db.js';
import { getNode, listNodes, recordMetric, transitionNode, updateNode } from '../store/repo.js';
import { refuse, type ControlAction, type ControlReply, type RerunEdits } from './control.js';
import type { HumanEvent, HumanFlow } from './humanFlow.js';
import type { NodeRunResult } from './nodeRunner.js';
import { doneCommandsErrors } from './plan.js';
import { chatAnswer, chatMessage, renderChatNote, tag } from './prompts.js';
import { buildChildReport, type ChildReport } from './summary.js';
import { rerunChild, supersededIds, type HandlerContext } from './toolHandlers.js';
import type { TaskWorkspace } from './workspace.js';

/** What the step-in code uses of the run (the orchestrator). Everything here runs inside the orchestrator's loop. */
export interface StepInHost {
  readonly db: Db;
  readonly taskId: string;
  readonly masterId: string;
  readonly flow: HumanFlow | null;
  readonly handlers: HandlerContext | null;
  readonly ws: TaskWorkspace | null;
  readonly models: Partial<Record<Vendor, string>>;
  /** Reports the master has not heard yet. */
  readonly reports: ChildReport[];
  /** The master has finished the task: nothing more may start. */
  readonly finishing: boolean;
  /** The master's turn is in flight. */
  readonly masterBusy: boolean;
  /** Cuts the master's turn in flight short; it ends as canceled and is not a failure. */
  interruptMaster(): void;
  /** The child's run (turn or checks) is in flight. */
  inFlight(nodeId: string): boolean;
  /** Stops the child's run in flight (an abort with reason PAUSE): it settles `paused` unless it got further first. */
  pauseRun(nodeId: string): void;
  /** Starts a run of the `running` child to its gate in its own worktree. */
  launch(node: NodeRecord, first: { prompt: string; resume: boolean }): void;
  notice(text: string): void;
}

type Reply = (r: ControlReply) => void;

const REVERTED = 'reverted by the user';
const NOT_STARTED: ReadonlySet<NodeStatus> = new Set<NodeStatus>(['pending', 'approved', 'queued']);
const ok = (text: string): ControlReply => ({ ok: true, text });
const label = (n: NodeRecord): string => n.key ?? n.id.slice(0, 8);
const joined = (...parts: (string | undefined)[]): string => parts.filter((p) => p !== undefined && p !== '').join('\n\n');

/**
 * What the user says to nodes, and how it reaches them (§7.5, R9): the user's step-in controls, the answers and
 * decisions on nodes' requests, and the record of the user's exchanges with children that the master gets at its
 * next wake-up. Words for a node always reach it as its next turn: the master's at its next turn (whatever the
 * barrier), a child's when it continues its session. A child whose run is in flight is stopped first (paused), and
 * the control is applied once the run has settled.
 */
export class StepIn {
  /** For the master's next turn: the user's messages and the user's decisions on its requests. */
  private readonly inbox: { text: string; user: boolean }[] = [];
  /** The user's exchanges with children since the master's last wake-up. */
  private readonly chat: string[] = [];
  /** Answers for children whose run was in flight when they came: delivered when the run settles. */
  private readonly held = new Map<string, string>();
  /** Messages for children that passed their checks and wait for their merge. */
  private readonly parked = new Map<string, string>();
  /** Controls waiting for a child's run in flight to settle. */
  private readonly waiting = new Map<string, { kind: ControlAction['kind']; apply: (r: NodeRunResult) => Promise<void> }[]>();

  constructor(private readonly run: StepInHost) {}

  /** The master's next turn, when the user has something for it: the prompt, and whether the user wrote any of it. */
  get masterMail(): { prompt: string; fromUser: boolean } | null {
    if (this.inbox.length === 0) return null;
    return { prompt: joined(...this.inbox.map((m) => m.text)), fromUser: this.inbox.some((m) => m.user) };
  }
  /** The master's turn with its mail has started. */
  mailSent(): void { this.inbox.length = 0; }

  /** The note on the user's exchanges with children for the master's next wake-up, if there were any. */
  get chatNote(): string | undefined { return this.chat.length > 0 ? renderChatNote(this.chat) : undefined; }
  /** The wake-up with the note has started. */
  chatSent(): void { this.chat.length = 0; }

  /** R9: the child's question is open, or its answer waits to be delivered: its turn's end does not lead to its gate. */
  awaitsAnswer(nodeId: string): boolean {
    return (this.run.flow?.pending(nodeId, 'question') ?? false) || this.held.has(nodeId);
  }

  /** A control from the user. The reply comes now, or (for a child whose run was stopped for it) once that run settled. */
  async receive(a: ControlAction, reply: Reply): Promise<void> {
    const { run } = this;
    const node = getNode(run.db, a.nodeId);
    if (!node || node.taskId !== run.taskId) return reply(refuse(`no node ${a.nodeId} in this task`));
    if (run.finishing) return reply(refuse('the task is finishing'));
    if (node.id === run.masterId) return reply(this.toMaster(a));
    if (supersededIds(listNodes(run.db, run.taskId)).has(node.id)) return reply(refuse(`node ${label(node)} has a newer version; use that one`));
    if (run.inFlight(node.id) && a.kind !== 'resume') {
      const list = this.waiting.get(node.id) ?? [];
      if (a.kind === 'pause' && list.some((w) => w.kind === 'pause')) return reply(refuse(`node ${label(node)} is being paused already`));
      run.pauseRun(node.id);
      list.push({
        kind: a.kind,
        apply: async (result) => {
          if (a.kind === 'pause') reply(this.pauseOutcome(node, result));
          else await this.receive(a, reply); // the same control, on the child as its run left it
        },
      });
      this.waiting.set(node.id, list);
      return;
    }
    reply(await this.toChild(node, a));
  }

  /**
   * A request of a node was settled (R9): the master hears the decision at its next turn; a child continues its
   * session with the answer, once its run in flight (if any) has settled. A child that failed or was stopped
   * meanwhile gets nothing: its requests were withdrawn.
   */
  heard(ev: HumanEvent): void {
    const d = ev.apply();
    if (!d) return;
    if (d.note) this.chat.push(d.note);
    if (ev.nodeId === this.run.masterId) {
      this.inbox.push({ text: d.text, user: false });
      return;
    }
    const node = getNode(this.run.db, ev.nodeId)!;
    if (this.run.inFlight(node.id)) this.held.set(node.id, joined(this.held.get(node.id), d.text));
    else if (node.status === 'waiting_input' || node.status === 'paused') this.continueChild(node, d.text);
  }

  /**
   * A child's run settled (its result is processed): a failed or canceled child's open requests are withdrawn;
   * the controls that stopped the run are applied; a child left waiting whose answer came meanwhile continues.
   */
  async settled(nodeId: string, result: NodeRunResult): Promise<void> {
    if (result.status === 'failed' || result.status === 'canceled') {
      this.run.flow?.withdraw(nodeId);
      this.held.delete(nodeId);
    }
    const controls = this.waiting.get(nodeId) ?? [];
    this.waiting.delete(nodeId);
    for (const c of controls) await c.apply(result);
    const node = getNode(this.run.db, nodeId)!;
    if (node.status === 'waiting_input' && this.held.has(nodeId) && !this.run.inFlight(nodeId)) this.continueChild(node);
  }

  /** The child's merge is over (done or failed): a message the user left for it meanwhile is delivered now. */
  merged(node: NodeRecord): void {
    const text = this.parked.get(node.id);
    if (text === undefined) return;
    this.parked.delete(node.id);
    const r = this.message(node, text);
    if (!r.ok) this.run.notice(`Trellis could not deliver your message to node ${label(node)}: ${r.text}`);
  }

  /** A message wakes the idle master at once, or cuts its turn in flight short; it hears the message next. */
  private toMaster(a: ControlAction): ControlReply {
    const { run } = this;
    if (a.kind !== 'message') {
      const verb = { pause: 'paused', resume: 'resumed', rerun: 'rerun', revert: 'reverted' }[a.kind];
      return refuse(`the master cannot be ${verb}; send it a message or cancel the task`);
    }
    this.inbox.push({ text: tag('user', a.text), user: true });
    recordMetric(run.db, { taskId: run.taskId, nodeId: run.masterId, kind: 'human_nudge' });
    if (!run.masterBusy) return ok('The master is woken with your message.');
    run.interruptMaster();
    return ok("The master's turn is interrupted; it continues with your message.");
  }

  private toChild(node: NodeRecord, a: ControlAction): Promise<ControlReply> | ControlReply {
    switch (a.kind) {
      case 'pause': return refuse(this.pauseRefusal(node));
      case 'resume': return this.resume(node);
      case 'message': return this.message(node, a.text);
      case 'rerun': return this.rerun(node, a.edits);
      case 'revert': return this.revert(node);
    }
  }

  /** The reply to a pause that stopped a run in flight, by how the run ended. */
  private pauseOutcome(node: NodeRecord, r: NodeRunResult): ControlReply {
    const key = label(node);
    if (r.status === 'paused') return ok(`Node ${key} is paused.`);
    return refuse(r.status === 'passed' ? `node ${key} passed its checks and is being merged`
      : r.status === 'waiting' ? `node ${key} ended its turn and waits for your answer`
        : r.status === 'failed' ? `node ${key} failed before it could be paused` : `node ${key} was canceled`);
  }

  /** Why a child between runs cannot be acted on now, or null. */
  private between(node: NodeRecord): string | null {
    const key = label(node);
    if (node.status === 'verifying') return `node ${key} passed its checks and is being merged`;
    // Out of its run yet `running`: the master reopened it in its turn in flight.
    if (node.status === 'running') return `node ${key} continues after the master's turn; try again then`;
    if (NOT_STARTED.has(node.status)) return `node ${key} has not started yet`;
    return null;
  }

  private pauseRefusal(node: NodeRecord): string {
    const key = label(node);
    if (node.status === 'paused') return `node ${key} is already paused`;
    if (node.status === 'waiting_input') return `node ${key} is waiting for your answer, not running`;
    return this.between(node) ?? `node ${key} is not running (${node.status})`;
  }

  private resume(node: NodeRecord): ControlReply {
    if (node.status !== 'paused') return refuse(`node ${label(node)} is not paused`);
    this.continueChild(node, tag('user', 'Continue.'));
    return ok(`Node ${label(node)} continues.`);
  }

  /**
   * The user's message. A paused child, or one waiting for an answer, continues with it (it answers the open
   * question); a failed or done child is reopened with it, with fresh fix attempts (a done one is merged again once
   * its checks pass, D5); a child waiting for its merge gets it once merged.
   */
  private message(node: NodeRecord, text: string): ControlReply {
    const { run } = this;
    const key = label(node);
    if (node.status === 'verifying') {
      this.parked.set(node.id, joined(this.parked.get(node.id), text));
      return ok(`Node ${key} passed its checks and is being merged; it continues with your message once merged.`);
    }
    const why = this.between(node) ?? (node.status === 'canceled' ? `node ${key} was canceled; use rerun`
      : node.status === 'done' && node.readOnly ? `node ${key} is read-only and its worktree is gone; use rerun`
        : node.cwd === '' ? `node ${key} never got a worktree; use rerun` : null);
    if (why) return refuse(why);
    const question = run.flow?.answer(node.id, text) ?? null;
    this.chat.push(question === null ? chatMessage(key, text) : chatAnswer(key, question, text));
    const reopen = node.status === 'done' || node.status === 'failed';
    let current = node;
    if (reopen) {
      this.forgetReports(node.id); // a newer report follows
      current = updateNode(run.db, node.id, { gateAttempts: 0, error: null });
      recordMetric(run.db, { taskId: run.taskId, nodeId: node.id, kind: 'reopen' });
    }
    this.continueChild(current, tag('user', text));
    return ok(reopen ? `Node ${key} is reopened with your message.` : `Node ${key} continues with your message.`);
  }

  /**
   * A new version of the child with the user's edits (no approval needed): a new branch from the parent's current
   * commit, like the master's node_rerun. A paused or waiting old version ends `canceled`.
   */
  private rerun(node: NodeRecord, edits: RerunEdits): ControlReply {
    const { run } = this;
    const key = label(node);
    const why = this.between(node);
    if (why) return refuse(why);
    if (edits.doneCommands !== undefined) {
      const errors = doneCommandsErrors(`Node "${key}"`, node.readOnly, edits.doneCommands);
      if (errors.length > 0) return refuse(['The rerun was refused:', ...errors.map((e) => `- ${e}`)].join('\n'));
    }
    const old = isTerminal(node.status) ? node : this.stop(node, 'replaced by a new version');
    const vendor = edits.vendor ?? old.vendor;
    const model = edits.model ?? (edits.vendor !== undefined && edits.vendor !== old.vendor ? run.models[edits.vendor] ?? null : old.model);
    const next = rerunChild(run.handlers!, old, {
      vendor, model, note: edits.note, doneCommands: edits.doneCommands, from: 'user', role: edits.role, brief: edits.brief,
    }, false);
    const changed = Object.keys(edits).filter((k) => k !== 'note');
    this.chat.push(`The user reran ${key} as version ${next.version}${changed.length > 0 ? ` (changed: ${changed.join(', ')})` : ''}.`);
    return ok(`Node ${key} runs again as version ${next.version}.`);
  }

  /** Discards an unmerged child's work: it ends `canceled`, its worktree and branch are removed, the master is told. */
  private async revert(node: NodeRecord): Promise<ControlReply> {
    const { run } = this;
    const key = label(node);
    if (node.status === 'done') return refuse('already merged; use rerun');
    if (node.status === 'canceled') return refuse(`node ${key} is already canceled`);
    const why = this.between(node);
    if (why) return refuse(why);
    const reverted = this.stop(node, REVERTED);
    const problems = await run.ws!.discard(node.id, node.branch);
    this.forgetReports(node.id);
    run.reports.push(buildChildReport({ node: reverted, changedFiles: [], gate: null, error: REVERTED, status: 'canceled' }));
    this.chat.push(`The user reverted ${key}: its worktree and branch were removed and its work discarded.`);
    return ok(problems.length === 0 ? `Node ${key} is reverted: its worktree and branch are removed.`
      : `Node ${key} is reverted, but Trellis could not remove ${problems.join(' or ')}.`);
  }

  /**
   * A child between runs (paused, waiting for an answer, or reopened from failed or done) continues its session in
   * its own worktree with `prompt`, after any answer held for it. Without a session, it starts afresh with its brief.
   */
  private continueChild(node: NodeRecord, prompt?: string): void {
    if (this.run.finishing) return; // the task is ending; the child is closed with it
    const text = joined(this.held.get(node.id), prompt);
    this.held.delete(node.id);
    const running = node.status === 'running' ? node : transitionNode(this.run.db, node.id, 'running');
    this.run.launch(running, running.sessionId ? { prompt: text, resume: true } : { prompt: joined(running.brief, text), resume: false });
  }

  /** Ends a child between runs (paused, waiting for an answer, or failed) as `canceled`, with its open requests. */
  private stop(node: NodeRecord, error: string): NodeRecord {
    const { run } = this;
    run.flow?.withdraw(node.id);
    this.held.delete(node.id);
    this.parked.delete(node.id);
    return inTransaction(run.db, (): NodeRecord => {
      if (node.status === 'failed') transitionNode(run.db, node.id, 'running'); // failed ends only through running
      return transitionNode(run.db, node.id, 'canceled', { error });
    });
  }

  /** Drops what the master has not heard yet about the node: it is out of date. */
  private forgetReports(nodeId: string): void {
    const { reports } = this.run;
    for (let i = reports.length - 1; i >= 0; i--) if (reports[i]!.nodeId === nodeId) reports.splice(i, 1);
  }
}

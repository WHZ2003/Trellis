import type { InterjectResult } from '../adapters/session.js';
import { isTerminal } from '../core/stateMachine.js';
import type { NodeRecord, NodeStatus, Vendor } from '../core/types.js';
import { inTransaction } from '../store/changes.js';
import type { Db } from '../store/db.js';
import { getRole } from '../roles/store.js';
import { getNode, listNodes, recordMetric, transitionNode, updateNode } from '../store/repo.js';
import { refuse, type ControlAction, type ControlReply, type RerunEdits } from './control.js';
import type { Delivery, HumanEvent, HumanFlow } from './humanFlow.js';
import type { NodeRunResult } from './nodeRunner.js';
import { doneCommandsErrors } from './plan.js';
import { chatAnswer, chatMessage, chatUndelivered, FINISH_WITHDRAWN, renderChatNote, tag } from './prompts.js';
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
  /** The child's run (turn or checks) is in flight: its result has not been handled by the loop yet. */
  inFlight(nodeId: string): boolean;
  /** Stops the child's run in flight (an abort with reason PAUSE): it settles `paused` unless it got further first. */
  pauseRun(nodeId: string): void;
  /** Takes a child that passed its checks out of the merge queue: see `ChildMerges.withdraw`. */
  dropMerge(nodeId: string): 'dropped' | 'merging' | 'none';
  /** Starts a run of the `running` child to its gate in its own worktree; false (nothing started) if it has one. */
  launch(node: NodeRecord, first: { prompt: string; resume: boolean }): boolean;
  /** D3: sends `text` into the node's turn in flight; 'no_turn' (nothing sent) when its executor has no turn to take it. */
  interject(nodeId: string, text: string): InterjectResult;
  /** D3: the texts interjected into the node's turns that never reached it (those turns stopped first); returned once. */
  takeUndelivered(nodeId: string): string[];
  /** D2: closes the node's session, if it has one; resolves once it is closed (its worktree may go then). Never rejects. */
  release(nodeId: string): Promise<void>;
  /** The shared-memory entries these nodes wrote are quarantined (a reverted node and its descendants). Never throws. */
  quarantineMemory(nodeIds: string[]): void;
  notice(text: string): void;
}

type Reply = (r: ControlReply) => void;
/** A control waiting to be applied. Messages to the same node join into one: their texts and replies, in order. */
interface Queued { action: ControlAction; texts: string[]; replies: Reply[] }

const REVERTED = 'reverted by the user';
/** Replies to the user's controls on a review node (§10): it lives inside the reviewed node's run. */
export const REVIEW_NODE_MESSAGE_ONLY = 'This review node takes messages only while it is reviewing.';
export const REVIEW_NODE_ACT_ON_REVIEWED = 'Act on the reviewed node instead.';
const NOT_STARTED: ReadonlySet<NodeStatus> = new Set<NodeStatus>(['pending', 'approved', 'queued']);
const ok = (text: string): ControlReply => ({ ok: true, text });
const label = (n: NodeRecord): string => n.key ?? n.id.slice(0, 8);
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const joined = (...parts: (string | undefined)[]): string => parts.filter((p) => p !== undefined && p !== '').join('\n\n');

/**
 * The review nodes of `nodeId` that are not over yet (one stopped with a pause) end `canceled`: the node they review
 * ended, or was replaced. A review node runs only inside its reviewed node's run, so none of them has a turn now.
 */
export function endReviewNodes(db: Db, nodeId: string): void {
  for (const r of listNodes(db, getNode(db, nodeId)?.taskId ?? '')) {
    if (r.kind !== 'review' || r.parentId !== nodeId || isTerminal(r.status)) continue;
    transitionNode(db, r.id, 'canceled', { error: 'the reviewed node ended' }); // every live status may end canceled
  }
}

/**
 * What the user says to nodes, and how it reaches them (§7.5, R9, R10): the user's step-in controls, the answers and
 * decisions on nodes' requests, and the record of the user's exchanges with children that the master gets at its
 * next wake-up. Words for the master always reach it as its next turn, once its turn in flight (never cut short) has
 * ended, whatever the barrier (R10). A child in the middle of a turn gets the user's message in that very turn (D3:
 * `interject`); otherwise words for a child reach it when it continues its session. A control for a child whose run
 * is in flight (and a message that could not go into its turn) waits until the loop has handled that run's result
 * (stopping the run first, except for resume), and is then applied to the node as it is at that moment.
 */
export class StepIn {
  /** For the master's next turn: the user's messages and the user's decisions on its requests. */
  private readonly inbox: { text: string; user: boolean }[] = [];
  /** R11: the master's task_finish was set aside for this mail; the mail says so. */
  private finishWithdrawn = false;
  /** The user's exchanges with children since the master's last wake-up. */
  private readonly chat: string[] = [];
  /** Answers for children whose run was in flight when they came: delivered when the run settles. */
  private readonly held = new Map<string, string>();
  /**
   * D3: the user's messages that went into a child's turn but never reached it, because the turn was stopped first (the
   * child was paused, or waits for an answer): they lead its next continuation.
   */
  private readonly unsent = new Map<string, string>();
  /** Messages for children that passed their checks and wait for their merge. */
  private readonly afterMerge = new Map<string, string[]>();
  /** Controls waiting for a child's run in flight to settle, in order. */
  private readonly waiting = new Map<string, Queued[]>();

  constructor(private readonly run: StepInHost) {}

  /** The master's next turn, when the user has something for it: the prompt, and whether the user wrote any of it. */
  get masterMail(): { prompt: string; fromUser: boolean } | null {
    if (this.inbox.length === 0) return null;
    const note = this.finishWithdrawn ? tag('kernel', FINISH_WITHDRAWN) : undefined;
    return { prompt: joined(note, ...this.inbox.map((m) => m.text)), fromUser: this.inbox.some((m) => m.user) };
  }
  /** The master's turn with its mail has started. */
  mailSent(): void {
    this.inbox.length = 0;
    this.finishWithdrawn = false;
  }
  /** R11: the master's task_finish was set aside because this mail came first; the mail starts with a note saying so. */
  finishSetAside(): void { this.finishWithdrawn = true; }

  /** The note on the user's exchanges with children for the master's next wake-up, if there were any. */
  get chatNote(): string | undefined { return this.chat.length > 0 ? renderChatNote(this.chat) : undefined; }
  /** The wake-up with the note has started. */
  chatSent(): void { this.chat.length = 0; }

  /** R9: the child's question is open, or its answer waits to be delivered: its turn's end does not lead to its gate. */
  awaitsAnswer(nodeId: string): boolean {
    return (this.run.flow?.pending(nodeId, 'question') ?? false) || this.held.has(nodeId);
  }

  /** A control from the user. The reply comes now, or (for a child whose run is in flight) once that run settled. */
  async receive(a: ControlAction, reply: Reply): Promise<void> {
    await this.apply({ action: a, texts: a.kind === 'message' ? [a.text] : [], replies: [reply] }, false);
  }

  /**
   * A request of a node was settled (R9): the master hears the decision at its next turn; a child continues its
   * session with the answer, once its run in flight (if any) has settled. A child that failed or was stopped
   * meanwhile gets nothing: its requests were withdrawn.
   */
  heard(ev: HumanEvent): void {
    let d: Delivery | null;
    try {
      d = ev.apply();
    } catch (e) {
      // F9: one reply that cannot be applied must not end the run. The user is told; the node hears it went nowhere.
      const why = errText(e);
      const node = getNode(this.run.db, ev.nodeId);
      this.run.notice(`Trellis could not apply the user's reply to a request of node ${node ? label(node) : ev.nodeId}: ${why}`);
      d = { text: tag('kernel', `The user's reply to your request could not be processed (${why}). Make the request again if you still need it.`) };
    }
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
   * A child's run settled and the loop handled its result. The user's messages that went into its turn but never
   * reached it (D3) lead its next continuation when it is paused or waits for an answer; otherwise the user is told
   * they were not delivered, and so is the master. A failed or canceled child's open requests are withdrawn; the
   * controls that waited for the run are applied, in order, to the node as it is now; a child left waiting whose
   * answer came meanwhile continues.
   */
  async settled(nodeId: string, result: NodeRunResult): Promise<void> {
    const lost = this.run.takeUndelivered(nodeId);
    if (lost.length > 0 && (result.status === 'paused' || result.status === 'waiting')) {
      this.unsent.set(nodeId, joined(this.unsent.get(nodeId), ...lost));
    } else if (lost.length > 0) {
      this.notDelivered(getNode(this.run.db, nodeId)!, result.status, lost);
    }
    if (result.status === 'failed' || result.status === 'canceled') {
      this.run.flow?.withdraw(nodeId);
      this.held.delete(nodeId);
    }
    const queued = this.waiting.get(nodeId) ?? [];
    this.waiting.delete(nodeId);
    for (const q of queued) await this.apply(q, true);
    const node = getNode(this.run.db, nodeId)!;
    if (node.status === 'waiting_input' && this.held.has(nodeId) && !this.run.inFlight(nodeId)) this.continueChild(node);
  }

  /** The child's merge is over (done or failed): the messages the user left for it meanwhile are delivered now. */
  merged(node: NodeRecord): void {
    const texts = this.afterMerge.get(node.id);
    if (texts === undefined) return;
    this.afterMerge.delete(node.id);
    const r = this.message(node, texts);
    if (!r.ok) this.run.notice(`Trellis could not deliver your message to node ${label(node)}: ${r.text}`);
  }

  /** `handle`, but a control that fails is refused with the reason and reported: it must not end the run (F9). */
  private async apply(q: Queued, parked: boolean): Promise<void> {
    try {
      await this.handle(q, parked);
    } catch (e) {
      const why = errText(e);
      const node = getNode(this.run.db, q.action.nodeId);
      this.run.notice(`Trellis could not apply your ${q.action.kind} for node ${node ? label(node) : q.action.nodeId}: ${why}`);
      for (const reply of q.replies) reply(refuse(`Trellis could not apply this: ${why}`)); // no effect once answered
    }
  }

  /**
   * Applies a control to the node as it is now. `parked`: the control waited for the node's run to settle, so a
   * pause that finds the node paused has done its job.
   */
  private async handle(q: Queued, parked: boolean): Promise<void> {
    const { run } = this;
    const answer = (r: ControlReply): void => { for (const reply of q.replies) reply(r); };
    const a = q.action;
    const node = getNode(run.db, a.nodeId);
    if (!node || node.taskId !== run.taskId) return answer(refuse(`no node ${a.nodeId} in this task`));
    if (run.finishing) return answer(refuse('the task is finishing'));
    if (node.id === run.masterId) return answer(this.toMaster(q));
    if (node.kind === 'review') return answer(this.toReview(node, q));
    if (supersededIds(listNodes(run.db, run.taskId)).has(node.id)) return answer(refuse(`node ${label(node)} has a newer version; use that one`));
    if (run.inFlight(node.id)) {
      const interjected = a.kind === 'message' ? this.interject(node, q.texts) : null;
      return interjected ? answer(interjected) : this.park(node, q);
    }
    answer(await this.toChild(node, q, parked));
  }

  /**
   * D3: the user's message goes into the child's turn in flight, which goes on: no pause, nothing queued. Only while
   * the child is in a turn (`running` or `needs_attention`), with no other control waiting for it (their order is
   * kept, R10/R11) and no question of its own open (the message answers that one, after the turn), and only when its
   * executor took the message. The parent hears of it at its next wake-up, as of any message to a child (§7.5). Null
   * when it did not go in: the message takes the usual path.
   */
  private interject(node: NodeRecord, texts: string[]): ControlReply | null {
    const { run } = this;
    if (node.status !== 'running' && node.status !== 'needs_attention') return null;
    if (this.waiting.has(node.id) || (run.flow?.pending(node.id, 'question') ?? false)) return null;
    if (run.interject(node.id, texts.map((t) => tag('user', t)).join('\n\n')) !== 'sent') return null;
    const key = label(node);
    for (const text of texts) this.chat.push(chatMessage(key, text));
    return ok(`Node ${key} got your message during its current turn.`);
  }

  /**
   * A control for a child whose run is in flight waits until the loop has handled the run's result: until then the
   * stored status is the runner's, not the loop's (R10). Every control but resume stops the run first. The order is
   * kept: a message joins the waiting message only when that is the last control waiting (R11), and a pause right
   * after a pause is a double click.
   */
  private park(node: NodeRecord, q: Queued): void {
    const list = this.waiting.get(node.id) ?? [];
    const kind = q.action.kind;
    const last = list.at(-1);
    if (kind === 'message' && last?.action.kind === 'message') {
      last.texts.push(...q.texts);
      last.replies.push(...q.replies);
      return;
    }
    if (kind === 'pause' && last?.action.kind === 'pause') {
      for (const reply of q.replies) reply(refuse(`node ${label(node)} is being paused already`));
      return;
    }
    if (kind !== 'resume') this.run.pauseRun(node.id);
    list.push(q);
    this.waiting.set(node.id, list);
  }

  /**
   * A review node (§10) runs inside the run of the node it reviews, which the user controls instead. It takes the user's
   * message only into its review turn in flight (D3: `interject`); every other control is refused.
   */
  private toReview(node: NodeRecord, q: Queued): ControlReply {
    if (q.action.kind !== 'message') return refuse(REVIEW_NODE_ACT_ON_REVIEWED);
    if (node.status !== 'running' && node.status !== 'needs_attention') return refuse(REVIEW_NODE_MESSAGE_ONLY);
    if (this.run.interject(node.id, q.texts.map((t) => tag('user', t)).join('\n\n')) !== 'sent') return refuse(REVIEW_NODE_MESSAGE_ONLY);
    return ok(`Node ${label(node)} got your message during its current review.`);
  }

  /** A message waits for the master's turn in flight to end, or wakes the idle master at once (R10: no cut short). */
  private toMaster(q: Queued): ControlReply {
    const { run } = this;
    const a = q.action;
    if (a.kind !== 'message') {
      const verb = { pause: 'paused', resume: 'resumed', rerun: 'rerun', revert: 'reverted' }[a.kind];
      return refuse(`the master can't be ${verb}; cancel the task or message it instead`);
    }
    for (const text of q.texts) {
      this.inbox.push({ text: tag('user', text), user: true });
      recordMetric(run.db, { taskId: run.taskId, nodeId: run.masterId, kind: 'human_nudge' });
    }
    return ok(run.masterBusy ? 'The master gets your message when its current turn ends.' : 'The master is woken with your message.');
  }

  private toChild(node: NodeRecord, q: Queued, parked: boolean): Promise<ControlReply> | ControlReply {
    const a = q.action;
    switch (a.kind) {
      case 'pause': return parked && node.status === 'paused' ? ok(`Node ${label(node)} is paused.`) : refuse(this.pauseRefusal(node));
      case 'resume': return this.resume(node);
      case 'message': return this.message(node, q.texts);
      case 'rerun': return this.rerun(node, a.edits);
      case 'revert': return this.revert(node);
    }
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
    return this.continueChild(node, tag('user', 'Continue.')) ? ok(`Node ${label(node)} continues.`) : this.notContinued(node);
  }

  /**
   * The user's message(s), in order, as one continuation. A paused child, or one waiting for an answer, continues
   * with it (it answers the open question); a failed or done child is reopened with it, with fresh fix attempts (a
   * done one is merged again once its checks pass, D5); a child waiting for its merge gets it once merged.
   */
  private message(node: NodeRecord, texts: string[]): ControlReply {
    const { run } = this;
    const key = label(node);
    if (node.status === 'verifying') {
      this.afterMerge.set(node.id, [...(this.afterMerge.get(node.id) ?? []), ...texts]);
      return ok(`Node ${key} passed its checks and is being merged; it continues with your message once merged.`);
    }
    const why = this.between(node) ?? (node.status === 'canceled' ? `node ${key} was canceled; use rerun`
      : node.status === 'done' && node.readOnly ? `node ${key} is read-only and its worktree is gone; use rerun`
        : node.cwd === '' ? `node ${key} never got a worktree; use rerun` : null);
    if (why) return refuse(why);
    const question = run.flow?.answer(node.id, texts.join('\n\n')) ?? null;
    if (question === null) for (const text of texts) this.chat.push(chatMessage(key, text));
    else this.chat.push(chatAnswer(key, question, texts.join('\n\n')));
    const reopen = node.status === 'done' || node.status === 'failed';
    let current = node;
    if (reopen) {
      // The reports the master has not heard yet stay: what was merged was merged (R10).
      current = updateNode(run.db, node.id, { gateAttempts: 0, error: null });
      recordMetric(run.db, { taskId: run.taskId, nodeId: node.id, kind: 'reopen' });
    }
    if (!this.continueChild(current, texts.map((t) => tag('user', t)).join('\n\n'))) return this.notContinued(node);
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
    if (edits.role !== undefined && !getRole(this.run.db, edits.role)) return refuse(`role "${edits.role}" does not exist`);
    if (edits.doneCommands !== undefined) {
      const errors = doneCommandsErrors(`Node "${key}"`, node.readOnly, edits.doneCommands);
      if (errors.length > 0) return refuse(['The rerun was refused:', ...errors.map((e) => `- ${e}`)].join('\n'));
    }
    let old = node;
    if (!isTerminal(node.status)) {
      old = this.stop(node, 'replaced by a new version');
      void run.release(node.id); // D2: the old version has ended
    }
    const vendor = edits.vendor ?? old.vendor;
    const model = edits.model ?? (edits.vendor !== undefined && edits.vendor !== old.vendor ? run.models[edits.vendor] ?? null : old.model);
    const next = rerunChild(run.handlers!, old, {
      vendor, model, note: edits.note, doneCommands: edits.doneCommands, from: 'user', role: edits.role, brief: edits.brief,
    }, false);
    const changed = Object.keys(edits).filter((k) => k !== 'note');
    this.chat.push(`The user reran ${key} as version ${next.version}${changed.length > 0 ? ` (changed: ${changed.join(', ')})` : ''}.`);
    return ok(`Node ${key} runs again as version ${next.version}.`);
  }

  /**
   * Discards an unmerged child's work: it ends `canceled`, its worktree and branch are removed, the master is told.
   * A child waiting for its merge is taken out of the merge queue first; one whose merge conflict is being resolved
   * cannot be reverted.
   */
  private async revert(node: NodeRecord): Promise<ControlReply> {
    const { run } = this;
    const key = label(node);
    if (node.status === 'done') return refuse('already merged; use rerun');
    if (node.status === 'canceled') return refuse(`node ${key} is already canceled`);
    if (node.status === 'verifying') {
      if (run.dropMerge(node.id) === 'merging') return refuse('a merge of this node is in progress');
    } else {
      const why = this.between(node);
      if (why) return refuse(why);
    }
    const reverted = this.stop(node, REVERTED);
    await run.release(node.id); // D2: its session ends with it, and before its worktree goes
    const problems = await run.ws!.discard(node.id, node.branch);
    this.forgetReports(node.id);
    const all = listNodes(run.db, run.taskId);
    const doomed = new Set([node.id]);
    for (let grew = true; grew;) {
      grew = false;
      for (const n of all) if (n.parentId !== null && doomed.has(n.parentId) && !doomed.has(n.id)) { doomed.add(n.id); grew = true; }
    }
    run.quarantineMemory([...doomed]);
    run.reports.push(buildChildReport({ node: reverted, changedFiles: [], gate: null, error: REVERTED, status: 'canceled' }));
    this.chat.push(`The user reverted ${key}: its worktree and branch were removed and its work discarded.`);
    return ok(problems.length === 0 ? `Node ${key} is reverted: its worktree and branch are removed.`
      : `Node ${key} is reverted, but Trellis could not remove ${problems.join(' or ')}.`);
  }

  /**
   * A child between runs (paused, waiting for an answer, or reopened from failed or done) continues its session in
   * its own worktree with `prompt`, after any answer held for it. Without a session, it starts afresh with its brief.
   * False when nothing was started: the child already has a run (R10: never two). (Controls are refused while the
   * master finishes; an answer that comes then still continues its child, since that finish may be set aside, R11.)
   */
  private continueChild(node: NodeRecord, prompt?: string): boolean {
    if (this.run.inFlight(node.id)) return false;
    const text = joined(this.unsent.get(node.id), this.held.get(node.id), prompt);
    this.unsent.delete(node.id);
    this.held.delete(node.id);
    const running = node.status === 'running' ? node : transitionNode(this.run.db, node.id, 'running');
    return this.run.launch(running, running.sessionId ? { prompt: text, resume: true } : { prompt: joined(running.brief, text), resume: false });
  }

  private notContinued(node: NodeRecord): ControlReply {
    return refuse(`internal error: node ${label(node)} already has a run in flight`);
  }

  /**
   * The user's messages (`tagged`) went into the child's turn but never reached it: its run stopped (`status`) first.
   * The user is told, and the master hears it with the chat.
   */
  private notDelivered(node: NodeRecord, status: string, tagged: string[]): void {
    const key = label(node);
    this.run.notice(`Your message to node ${key} was not delivered because its run stopped (${status}).`);
    this.chat.push(chatUndelivered(key, status, tagged));
  }

  /** Ends a child out of its run (paused, waiting, failed, or waiting for its merge) as `canceled`, with its requests. */
  private stop(node: NodeRecord, error: string): NodeRecord {
    const { run } = this;
    run.flow?.withdraw(node.id);
    this.held.delete(node.id);
    this.afterMerge.delete(node.id);
    const unsent = this.unsent.get(node.id);
    this.unsent.delete(node.id);
    if (unsent !== undefined) this.notDelivered(node, 'canceled', [unsent]);
    const stopped = inTransaction(run.db, (): NodeRecord => {
      if (node.status === 'failed') transitionNode(run.db, node.id, 'running'); // failed ends only through running
      return transitionNode(run.db, node.id, 'canceled', { error });
    });
    endReviewNodes(run.db, node.id);
    return stopped;
  }

  /** Drops what the master has not heard yet about a reverted node: its canceled report replaces it. */
  private forgetReports(nodeId: string): void {
    const { reports } = this.run;
    for (let i = reports.length - 1; i >= 0; i--) if (reports[i]!.nodeId === nodeId) reports.splice(i, 1);
  }
}

import { canTransition, isTerminal } from '../core/stateMachine.js';
import type { McpEndpoint, NodeRecord, NodeStatus, ReviewFinding, TurnOutcome, Vendor } from '../core/types.js';
import { GATE_ENV } from '../gate/doneGate.js';
import { runCheck, type CheckResult } from '../gate/runCheck.js';
import {
  diffText, dropUnfinishedOperations, headCommit, headRef, ignoredEntries, isBuildArtefact, removeUntracked, resetHeadTo,
  restoreFiles, unfinishedOperations, worktreeStatus,
} from '../git/git.js';
import { PAUSE, type TurnExecutor, type TurnInput } from '../graph/nodeRunner.js';
import { briefTouchText, tag } from '../graph/prompts.js';
import type { WaitEdge, WaitGraph } from '../graph/waits.js';
import type { ToolReply } from '../mcp/toolServer.js';
import { redactSecrets } from '../memory/match.js';
import { capAutonomy } from '../roles/store.js';
import type { Role } from '../roles/types.js';
import { inTransaction } from '../store/changes.js';
import type { Db } from '../store/db.js';
import {
  addEdge, appendEvent, createNode, getNode, listNodes, recordMetric, setNodeSession, transitionNode,
} from '../store/repo.js';
import { REVIEW_NUDGE, renderReReviewPrompt, renderReviewFixPrompt, renderReviewPrompt, type ReviewDiff } from './prompts.js';
import { insertReview, listReviews } from './store.js';
import { evidenceCommandOk, validateSubmit, type ReviewSubmitArgs } from './submit.js';
import type { ReviewOutcome, ReviewRecord } from './types.js';

/** What the review runner needs from the run. */
export interface ReviewHost {
  db: Db; taskId: string; exec: TurnExecutor; waits: WaitGraph;
  limits: { checkTimeoutMs: number; turnTimeoutMs: number };
  /** The review node's MCP endpoint (toolset `reviewer`). */
  register(nodeId: string): McpEndpoint;
  unregister(nodeId: string): void;
  /** Closes the review node's session, if it has one. */
  release(nodeId: string): Promise<void>;
  /**
   * The shared-memory core block file, the event observer and the Codex approvals, as for any node; `promptPrefix` is the
   * core block that leads a Codex review node's first prompt (Plan 4 D6).
   */
  turnExtras(node: NodeRecord): Pick<TurnInput, 'systemPromptFile' | 'onEvent' | 'approve'> & { promptPrefix?: string };
  /**
   * Who reviews `w`: the vendor, model, effort and role of its review node, and `writablePaths`, the files `w` itself may
   * change (its role's), which the reviewer is told.
   */
  reviewerFor(w: NodeRecord): { vendor: Vendor; model: string | null; effort: string | null; role: Role; writablePaths: string[] };
  notice(t: string): void;
}

export type ReviewGateResult =
  | { status: 'pass'; rounds: number }
  /** The fix prompt for the reviewed node, already source-tagged. */
  | { status: 'flag'; evidence: string }
  | { status: 'error'; error: string }
  | { status: 'stopped' };

/** The patch text a review prompt shows at most; the stat is always shown in full. */
export const REVIEW_DIFF_CHARS = 30_000;
const NO_SUBMIT = 'the reviewer did not call review_submit, even after a reminder';
const HISTORY_CHANGED = "the reviewer changed the node's git history; the review was discarded";

interface Round { submitted: ReviewSubmitArgs | null }
/**
 * Where `w`'s worktree stands for the review: the ref HEAD named when it started (w's branch; null when detached), the
 * commit under review, and everything untracked then, ignored files included (none of it is ever taken for the reviewer's).
 */
interface Spot { cwd: string; home: string | null; commit: string; baseline: Set<string> }
class Stopped extends Error {}

const keyOf = (n: NodeRecord): string => n.key ?? n.id.slice(0, 8);

/** True when `file` or one of its directories (`a/`, `a/b/`) is in `paths`. */
function coveredBy(paths: Set<string>, file: string): boolean {
  if (paths.has(file)) return true;
  for (let i = file.indexOf('/'); i >= 0 && i < file.length - 1; i = file.indexOf('/', i + 1)) {
    if (paths.has(file.slice(0, i + 1))) return true;
  }
  return false;
}
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const modelOf = (vendor: string, model: string | null): string => `${vendor}:${model ?? 'default'}`;

/** The legal way from where a node is to `running` (a new node goes pending → approved → queued → running). */
const TO_RUNNING: Partial<Record<NodeStatus, NodeStatus[]>> = {
  pending: ['approved', 'queued', 'running'], approved: ['queued', 'running'], queued: ['running'], running: [],
};
function toRunning(db: Db, id: string): void {
  const cur = getNode(db, id)!.status;
  for (const s of TO_RUNNING[cur] ?? ['running']) transitionNode(db, id, s);
}
/** running → verifying; from elsewhere (needs_attention after a permission prompt) through running. */
function toVerifying(db: Db, id: string): void {
  if (getNode(db, id)!.status === 'verifying') return;
  toRunning(db, id);
  transitionNode(db, id, 'verifying');
}
/** running → verifying → done. */
function toDone(db: Db, id: string): void {
  if (getNode(db, id)!.status === 'done') return;
  toVerifying(db, id);
  transitionNode(db, id, 'done');
}
/**
 * To paused, canceled or failed, through running when there is no direct way (needs_attention → running → paused). A node
 * that is already finished, or has no legal way there (a pending node cannot pause), stays as it is.
 */
function toStopped(db: Db, id: string, to: 'paused' | 'canceled' | 'failed', error?: string): void {
  const cur = getNode(db, id)!.status;
  if (cur === to || isTerminal(cur)) return;
  if (!canTransition(cur, to)) {
    if (!canTransition(cur, 'running') || !canTransition('running', to)) return;
    transitionNode(db, id, 'running');
  }
  transitionNode(db, id, to, error === undefined ? undefined : { error });
}

/**
 * The cross-vendor review (§10, D11): a review node works in the reviewed node's worktree, may add failing tests as
 * evidence and submits its verdict with `review_submit`; the kernel undoes its changes to existing files and reruns each
 * red flag's command to confirm it. One review node per version of the reviewed node; later rounds resume its session.
 */
export class ReviewRunner {
  /** Review nodes with a round open, and what they submitted in it. */
  private readonly rounds = new Map<string, Round>();

  constructor(private readonly h: ReviewHost) {}

  /** `review_submit`: the first valid verdict of the caller's open round is taken; anything else is refused. */
  async submit(nodeId: string, a: unknown): Promise<ToolReply> {
    const round = this.rounds.get(nodeId);
    if (!round) return { ok: false, text: 'no review is in progress for you' };
    if (round.submitted) return { ok: false, text: 'review_submit was already called this round' };
    const v = validateSubmit(a);
    if (!v.ok) return { ok: false, text: `${v.error}. Fix it and call review_submit again.` };
    round.submitted = v.value;
    return { ok: true, text: 'Review received. End your turn now.' };
  }

  /**
   * Reviews `w`'s work up to `commit` (one round). Never rejects: trouble is an `error` result. Nothing changed since the
   * last review (or since `w` started) is a pass with no round.
   */
  async review(w: NodeRecord, commit: string, signal: AbortSignal): Promise<ReviewGateResult> {
    try {
      return await this.run(w, commit, signal);
    } catch (e) {
      return { status: 'error', error: `the review failed: ${errText(e)}` };
    }
  }

  /** The review node of this version of `w`, unless it was canceled (a canceled node cannot run again). */
  private reviewNodeOf(w: NodeRecord): NodeRecord | undefined {
    return listNodes(this.h.db, this.h.taskId).filter((n) => n.kind === 'review' && n.parentId === w.id && n.status !== 'canceled').at(-1);
  }

  private createReviewNode(w: NodeRecord, pick: ReturnType<ReviewHost['reviewerFor']>): NodeRecord {
    const { db, taskId } = this.h;
    return inTransaction(db, (): NodeRecord => {
      const r = createNode(db, {
        taskId, parentId: w.id, kind: 'review', role: pick.role.name, vendor: pick.vendor, model: pick.model, effort: pick.effort,
        brief: tag('kernel', `Review the finished work of node "${keyOf(w)}" (${w.title}) against its goal, in its working directory. Prove each serious defect with a failing done check; everything else is a comment. Submit the verdict with review_submit.`),
        cwd: w.cwd, key: `${keyOf(w)}-review`, title: `Review: ${w.title}`, depth: w.depth + 1, readOnly: true,
      });
      addEdge(db, { taskId, from: w.id, to: r.id, kind: 'review' });
      return r;
    });
  }

  private async run(w: NodeRecord, commit: string, signal: AbortSignal): Promise<ReviewGateResult> {
    const { db, taskId } = this.h;
    const last: ReviewRecord | undefined = listReviews(db, { reviewedNodeId: w.id }).at(-1);
    const since = last?.commit ?? w.baseCommit;
    if (!since) return { status: 'error', error: `node ${keyOf(w)} has no base commit to review against` };
    const changes = await diffText(w.cwd, since, commit, REVIEW_DIFF_CHARS);
    // Nothing changed is no review, unless the last round flagged: its confirmed failures are checked again (a node that
    // changed nothing does not pass unseen).
    if (changes.stat === '' && last?.outcome !== 'flag') return { status: 'pass', rounds: 0 };
    if (signal.aborted) return { status: 'stopped' };

    // The worktree must be exactly the commit under review, so undoing the reviewer's changes can never undo the node's.
    const before = await worktreeStatus(w.cwd);
    if (before.modified.length > 0 || before.deleted.length > 0 || (await headCommit(w.cwd)) !== commit) {
      return { status: 'error', error: 'the worktree changed before the review started' };
    }
    // Everything untracked before the review, ignored files included: nothing of it is ever taken for the reviewer's.
    const baseline = new Set([...before.untracked, ...(await ignoredEntries(w.cwd))]);
    const spot: Spot = { cwd: w.cwd, home: await headRef(w.cwd), commit, baseline };
    if (signal.aborted) return { status: 'stopped' };

    const pick = this.h.reviewerFor(w);
    const existing = this.reviewNodeOf(w);
    // A review node never waits on anyone, so this cannot close a cycle today; every new wait is checked all the same (D10).
    const cycle = this.h.waits.cycleWith({ from: w.id, to: existing?.id ?? `review:${w.id}`, kind: 'review' });
    if (cycle) {
      recordMetric(db, { taskId, nodeId: w.id, kind: 'wait_cycle', detail: { cycle } });
      this.h.notice(`Reviewing node "${keyOf(w)}" now would close a wait cycle, so it was not reviewed.`);
      return { status: 'error', error: 'the review would close a wait cycle' };
    }
    const r = existing ?? this.createReviewNode(w, pick);
    if (this.rounds.has(r.id)) return { status: 'error', error: `node ${keyOf(w)} is already being reviewed` };
    // Rounds are counted per review node: a later round resumes the same reviewer with its own last round; a reviewer that
    // is new (or never finished a round) gets round 1 and the first-round prompt, from w's base.
    const mine = listReviews(db, { reviewedNodeId: w.id }).filter((x) => x.reviewNodeId === r.id);
    const lastMine = mine.at(-1);
    const from = lastMine?.commit ?? w.baseCommit ?? since;
    const diff = from === since ? changes : await diffText(w.cwd, from, commit, REVIEW_DIFF_CHARS);
    const roundNo = mine.length + 1;
    const round: Round = { submitted: null };
    this.rounds.set(r.id, round);
    const edge: WaitEdge = { from: w.id, to: r.id, kind: 'review' };
    let undoWait: (() => void) | null = null;
    let registered = false;
    try {
      undoWait = this.h.waits.add(edge);
      const mcp = this.h.register(r.id);
      registered = true;
      toRunning(db, r.id);
      const outcome = await this.turns(w, r, commit, pick, lastMine, diff, mcp, signal, round);
      if (signal.aborted) throw new Stopped();
      this.rounds.delete(r.id); // a late review_submit is refused from here on
      return await this.conclude(w, r, roundNo, spot, round.submitted, outcome, signal);
    } catch (e) {
      if (e instanceof Stopped || signal.aborted) return await this.stop(w, r, spot, signal);
      await this.fail(w, r, spot, errText(e));
      throw e;
    } finally {
      // Each step on its own: one that fails neither skips the others nor turns a finished review into an error.
      this.rounds.delete(r.id);
      const tell = (what: string, e: unknown): void => {
        try { this.h.notice(`Trellis could not ${what} of review node ${keyOf(r)}: ${errText(e)}`); } catch { /* nothing left to tell */ }
      };
      try { undoWait?.(); } catch (e) { tell('withdraw the wait', e); }
      try { if (registered) this.h.unregister(r.id); } catch (e) { tell('close the tool endpoint', e); }
      try { await this.h.release(r.id); } catch (e) { tell('close the session', e); }
    }
  }

  /**
   * The reviewer's turn and, without a verdict, one reminder in the same session (none when the turn left no session to
   * resume: a fresh session would be asked for a verdict on work it never saw). Throws Stopped when stopped.
   */
  private async turns(w: NodeRecord, r: NodeRecord, commit: string, pick: ReturnType<ReviewHost['reviewerFor']>,
    last: ReviewRecord | undefined, diff: ReviewDiff, mcp: McpEndpoint, signal: AbortSignal, round: Round): Promise<TurnOutcome> {
    const { db } = this.h;
    const { promptPrefix, ...extras } = this.h.turnExtras(getNode(db, r.id)!);
    const autonomy = capAutonomy('edits', pick.role);
    const turn = async (prompt: string, resume: boolean): Promise<TurnOutcome> => {
      const node = getNode(db, r.id)!;
      const input: TurnInput = {
        node, prompt, resume, autonomy, mcp, allowCommands: w.doneCommands, noSubagents: true,
        timeoutMs: this.h.limits.turnTimeoutMs, signal, ...extras,
      };
      const outcome = await this.h.exec.run(input);
      if (outcome.sessionId && outcome.sessionId !== node.sessionId) setNodeSession(db, r.id, outcome.sessionId);
      if (outcome.canceled || signal.aborted) throw new Stopped();
      return outcome;
    };
    const again = last !== undefined;
    let prompt: string;
    if (last) {
      prompt = renderReReviewPrompt({
        workKey: keyOf(w), doneCommands: w.doneCommands, previous: last.findings, fromCommit: last.commit, toCommit: commit, diff,
      });
    } else {
      prompt = renderReviewPrompt({
        role: pick.role, workKey: keyOf(w), workTitle: w.title, goal: briefTouchText(w.brief, []),
        doneCommands: w.doneCommands, writablePaths: pick.writablePaths, diff, platform: process.platform,
      });
      if (promptPrefix) prompt = `${promptPrefix}\n\n${prompt}`;
    }
    const outcome = await turn(prompt, again);
    if (round.submitted || !getNode(db, r.id)!.sessionId) return outcome;
    return turn(tag('kernel', REVIEW_NUDGE), true);
  }

  /**
   * After the turns: a reviewer that moved the worktree's HEAD (a commit, checkout or reset) has it put back and its
   * review discarded. Otherwise undoes the reviewer's changes to existing files, reruns each red flag's command to
   * confirm it, undoes what those runs changed in turn, and records the round. Files added (by the reviewer or by the
   * runs) stay only when a red flag was confirmed.
   */
  private async conclude(w: NodeRecord, r: NodeRecord, roundNo: number, spot: Spot,
    submitted: ReviewSubmitArgs | null, outcome: TurnOutcome, signal: AbortSignal): Promise<ReviewGateResult> {
    const { db } = this.h;
    const { commit, baseline } = spot;
    if (await this.putBack(spot)) {
      const added = await this.tidy(w.cwd, baseline, true);
      this.h.notice(`Review node ${keyOf(r)} changed the git history of node ${keyOf(w)} (a commit, checkout or reset, or a merge, cherry-pick or rebase left unfinished). Trellis put the worktree back at ${commit.slice(0, 8)} and discarded the review.`);
      this.record(w, r, commit, roundNo, 'error', [], added, HISTORY_CHANGED);
      return { status: 'error', error: HISTORY_CHANGED };
    }
    let added = await this.tidy(w.cwd, baseline, false);
    if (!submitted) {
      await removeUntracked(w.cwd, added);
      const error = outcome.ok ? NO_SUBMIT : `${NO_SUBMIT} (its turn failed: ${outcome.error ?? 'unknown error'})`;
      this.record(w, r, commit, roundNo, 'error', [], added, error);
      return { status: 'error', error };
    }
    toVerifying(db, r.id);
    const findings = await this.verify(w, submitted, signal);
    // The evidence runs may have changed tracked files or added some (a snapshot update): undone and listed in turn.
    added = await this.tidy(w.cwd, baseline, false);
    const result: ReviewOutcome = findings.some((f) => f.confirmed) ? 'flag' : 'pass';
    if (result === 'pass') await removeUntracked(w.cwd, added);
    if (signal.aborted) throw new Stopped();
    this.record(w, r, commit, roundNo, result, findings, added, null);
    return result === 'flag'
      ? { status: 'flag', evidence: renderReviewFixPrompt(findings, added, keyOf(r)) }
      : { status: 'pass', rounds: roundNo };
  }

  /** Each red flag: confirmed when its command (a done check, maybe with plain arguments) fails in the worktree, else a comment. */
  private async verify(w: NodeRecord, submitted: ReviewSubmitArgs, signal: AbortSignal): Promise<ReviewFinding[]> {
    const runs = new Map<string, CheckResult>(); // one run per distinct command in a round
    const out: ReviewFinding[] = [];
    for (const f of submitted.findings) {
      if (f.severity !== 'red') { out.push({ ...f }); continue; }
      const downgrade = (why: string): void => { out.push({ ...f, severity: 'comment', downgraded: why }); };
      const command = f.command?.trim() ?? '';
      if (command === '') { downgrade('a red flag needs a command as evidence; it had no command'); continue; }
      if (!evidenceCommandOk(command, w.doneCommands)) {
        downgrade('the command is not one of the done checks (optionally followed by plain arguments without shell operators)');
        continue;
      }
      if (signal.aborted) throw new Stopped();
      let res = runs.get(command);
      if (!res) {
        res = await runCheck(command, w.cwd, { env: GATE_ENV, timeoutMs: this.h.limits.checkTimeoutMs, signal });
        if (res.canceled || signal.aborted) throw new Stopped();
        runs.set(command, res);
      }
      if (res.timedOut) downgrade(`the command timed out after ${this.h.limits.checkTimeoutMs} ms when the kernel ran it`);
      else if (res.exitCode === null) downgrade('the command could not be run');
      else if (res.exitCode === 0) downgrade('the command passed when the kernel ran it');
      else out.push({ ...f, command, confirmed: true, output: redactSecrets(res.outputTail) });
    }
    return out;
  }

  /** Stores the round, tells `w`'s conversation, counts it, and finishes the review node. */
  private record(w: NodeRecord, r: NodeRecord, commit: string, round: number, outcome: ReviewOutcome,
    findings: ReviewFinding[], added: string[], error: string | null): void {
    const { db, taskId } = this.h;
    const node = getNode(db, r.id) ?? r;
    const rec = insertReview(db, {
      taskId, reviewedNodeId: w.id, reviewNodeId: r.id, round, authorVendor: w.vendor, authorModel: w.model,
      reviewerVendor: node.vendor, reviewerModel: node.model, commit, outcome, findings, addedFiles: added, error,
    });
    appendEvent(db, w.id, {
      kind: 'review', reviewId: rec.id, round, outcome, reviewNodeId: r.id, findings, addedFiles: added, ...(error ? { error } : {}),
    });
    recordMetric(db, { taskId, nodeId: w.id, kind: 'review', detail: {
      reviewId: rec.id, round, outcome, author: modelOf(w.vendor, w.model), reviewer: modelOf(node.vendor, node.model),
      reds: findings.filter((f) => f.confirmed).length, comments: findings.filter((f) => f.severity === 'comment').length,
      addedFiles: added.length,
    } });
    toDone(db, r.id);
  }

  /**
   * Undoes the reviewer's changes to files HEAD has and returns the files it added (untracked now, and not untracked or
   * ignored before the review; build artefacts aside), removing them too when `removeAdded`. The untracked files are
   * listed only after the restore, so ignore files the reviewer edited are back as HEAD has them; and a file that was
   * there before the review, ignored or not, is never counted, whatever ignore rules the reviewer added.
   */
  private async tidy(cwd: string, baseline: Set<string>, removeAdded: boolean): Promise<string[]> {
    const changed = await worktreeStatus(cwd);
    await restoreFiles(cwd, [...changed.modified, ...changed.deleted]);
    const st = await worktreeStatus(cwd);
    const added = st.untracked.filter((f) => !coveredBy(baseline, f) && !isBuildArtefact(f));
    if (removeAdded) await removeUntracked(cwd, added);
    return added;
  }

  /**
   * True when the worktree's HEAD no longer stands where the review started (another commit, or off w's branch), or a git
   * operation is left unfinished there (a merge, cherry-pick, revert, rebase or am: the node's next commit would otherwise
   * record it, a merge with a parent the reviewer chose). The operation is dropped and HEAD put back, on `home` at the
   * commit under review, with the working tree left for `tidy` to undo. Throws when an operation could not be ended.
   */
  private async putBack(spot: Spot): Promise<boolean> {
    const ops = await unfinishedOperations(spot.cwd);
    if (ops.length === 0 && (await headRef(spot.cwd)) === spot.home && (await headCommit(spot.cwd)) === spot.commit) return false;
    if (ops.length > 0) await dropUnfinishedOperations(spot.cwd);
    await resetHeadTo(spot.cwd, spot.home, spot.commit);
    const left = await unfinishedOperations(spot.cwd);
    if (left.length > 0) throw new Error(`could not end the unfinished ${left.join(', ')} left in the worktree`);
    return true;
  }

  /** Stopped (paused or canceled with the run): the review node stops too and the worktree is left as it was. */
  private async stop(w: NodeRecord, r: NodeRecord, spot: Spot, signal: AbortSignal): Promise<ReviewGateResult> {
    try {
      toStopped(this.h.db, r.id, signal.reason === PAUSE ? 'paused' : 'canceled');
    } catch (e) {
      this.h.notice(`Trellis could not stop review node ${keyOf(r)}: ${errText(e)}`);
    }
    try {
      await this.putBack(spot);
      await this.tidy(w.cwd, spot.baseline, true);
    } catch (e) {
      this.h.notice(`Trellis could not undo the changes review node ${keyOf(r)} made in ${keyOf(w)}'s worktree: ${errText(e)}`);
    }
    return { status: 'stopped' };
  }

  /** Best effort after an internal error: the worktree is left as it was and the review node fails. */
  private async fail(w: NodeRecord, r: NodeRecord, spot: Spot, error: string): Promise<void> {
    await this.putBack(spot).catch(() => undefined);
    await this.tidy(w.cwd, spot.baseline, true).catch(() => undefined);
    try { toStopped(this.h.db, r.id, 'failed', error); } catch { /* secondary error: the review result reports the first */ }
  }
}

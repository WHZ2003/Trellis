import type {
  AgentAdapter, AgentEvent, Autonomy, McpEndpoint, NodeRecord, TurnOutcome, TurnRequest, Vendor,
} from '../core/types.js';
import { getAdapter } from '../adapters/registry.js';
import type { ApprovalAsk, InterjectResult } from '../adapters/session.js';
import { runGate, gateEvidence, type GateResult } from '../gate/doneGate.js';
import { commitAll, headCommit } from '../git/git.js';
import { runTurn } from '../proc/runTurn.js';
import type { Db } from '../store/db.js';
import {
  appendEvent, getNode, recordMetric, setNodeSession, transitionNode, updateNode,
} from '../store/repo.js';
import type { ReviewGateResult } from '../review/runner.js';
import { renderFixPrompt, renderReviewFixPrompt, tag } from './prompts.js';

export interface TurnInput {
  node: NodeRecord; prompt: string; resume: boolean; autonomy: Autonomy; mcp?: McpEndpoint;
  allowCommands: string[]; noSubagents: boolean; timeoutMs: number; signal: AbortSignal;
  approve?: ApproveFn;
  /** Claude only: a file appended to the system prompt (the shared-memory core block). */
  systemPromptFile?: string;
  /** Every event of this turn is passed to it after the executor persisted it (both executors); a throw is ignored. */
  onEvent?: (e: AgentEvent) => void;
}

/** Where a Codex node's vendor approvals go in an interactive run (D4) is `approve`; absent when headless. */
export type ApproveFn = (ask: ApprovalAsk, signal: AbortSignal) => Promise<boolean>;

/** Implementations persist events and the session id, and never reject. */
export interface TurnExecutor {
  run(input: TurnInput): Promise<TurnOutcome>;
  /** Sends the user's words into the node's turn in flight (D3); 'no_turn' (and nothing done) when there is none. */
  interject?(nodeId: string, text: string): InterjectResult;
  /**
   * Sends the kernel's text (shared memory) into the node's turn in flight; it is neither persisted as a prompt event nor
   * kept as undelivered. 'no_turn' when there is no turn or the node's session cannot take it.
   */
  steer?(nodeId: string, text: string): InterjectResult;
  /** Closes the node's persistent session, if any; idempotent, never rejects. */
  release?(nodeId: string): Promise<void>;
  /**
   * The texts interjected into the node's turns that never reached it, because those turns were stopped or failed first
   * (`TurnOutcome.undelivered`), in the order sent; returns them once (they are forgotten), [] when there are none.
   */
  takeUndelivered?(nodeId: string): string[];
}

/** Persists an event, records the session id and forwards it to onEvent; trouble here never affects the turn. */
export function persistEvent(
  db: Db, nodeId: string, e: AgentEvent, onEvent?: (nodeId: string, e: AgentEvent) => void,
): void {
  try {
    appendEvent(db, nodeId, e);
    if (e.kind === 'session_started') setNodeSession(db, nodeId, e.sessionId);
    onEvent?.(nodeId, e);
  } catch { /* persistence trouble must not kill the turn */ }
}

/** Maps a turn input to the CLI request minus the prompt (shared by the per-turn and session executors). */
export function turnRequestFor(input: TurnInput): Omit<TurnRequest, 'prompt'> {
  const { node } = input;
  const req: Omit<TurnRequest, 'prompt'> = {
    autonomy: input.autonomy, allowCommands: input.allowCommands, noSubagents: input.noSubagents,
  };
  if (node.model) req.model = node.model;
  if (node.effort) req.effort = node.effort;
  if (input.mcp) {
    req.mcp = input.mcp;
    // R9: a tool call may wait for a person for as long as the turn may last; never cut it off earlier.
    req.toolTimeoutMs = input.timeoutMs;
    // R1: Claude's permission prompts go to the human channel through the kernel's own MCP tool.
    if (node.vendor === 'claude') req.permissionTool = `mcp__${input.mcp.name}__permission`;
    if (node.vendor === 'claude' && input.mcp.hookUrl) req.hookUrl = input.mcp.hookUrl;
  }
  if (node.vendor === 'claude' && input.systemPromptFile) req.systemPromptFile = input.systemPromptFile;
  if (input.resume && node.sessionId) req.resumeSessionId = node.sessionId;
  return req;
}

export function createCliExecutor(deps: {
  db: Db; adapterFor?: (v: Vendor) => AgentAdapter; onEvent?: (nodeId: string, e: AgentEvent) => void;
}): TurnExecutor {
  const adapterFor = deps.adapterFor ?? getAdapter;
  const emit = (nodeId: string, e: AgentEvent): void => persistEvent(deps.db, nodeId, e, deps.onEvent);
  return {
    async run(input: TurnInput): Promise<TurnOutcome> {
      const { node } = input;
      /** Persists the event, then hands it to the turn's own consumer. */
      const emitTurn = (e: AgentEvent): void => {
        emit(node.id, e);
        try { input.onEvent?.(e); } catch { /* a faulty consumer must not break the turn */ }
      };
      try {
        const adapter = adapterFor(node.vendor as Vendor);
        emitTurn({ kind: 'prompt', text: input.prompt });
        const req: TurnRequest = { ...turnRequestFor(input), prompt: input.prompt };
        if (input.resume && !node.sessionId) {
          emitTurn({ kind: 'notice', level: 'warning', message: 'resume requested but the node has no session id; starting a fresh session' });
        }
        const spec = adapter.buildCommand(req, {});
        return await runTurn(spec, (l) => adapter.parseLine(l), {
          cwd: node.cwd, timeoutMs: input.timeoutMs, signal: input.signal,
          onEvent: emitTurn,
        });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err), exitCode: null, timedOut: false, canceled: false };
      }
    },
  };
}

/**
 * How the cross-vendor review of a writing node went (§10). `pass`: it passed after `rounds` rounds; `error`: it could
 * not be completed (`note` says why) and the node passed unreviewed; `skipped`: it was not reviewed (review off, or
 * nothing new to review).
 */
export interface NodeReview { outcome: 'pass' | 'error' | 'skipped'; rounds: number; note?: string }
/**
 * The check that failed last when the fix attempts ran out (§7.3: the parent gets all the evidence): the check commands
 * (the gate shows them too), the permission and ownership check, or the review (`reviewRounds`: the review rounds of
 * this run). `evidence` is what the node was last told to fix.
 */
export interface GateFailure { check: 'commands' | 'policy' | 'review'; evidence: string; reviewRounds?: number }

/**
 * `commit`: the kernel's commit, null when nothing was left to commit; `skipped`: build artefacts it left out.
 * `review`: the review of a writing node (absent for a read-only node). `failure`: on a failure because the fix attempts
 * ran out, the check that failed last and its evidence. `paused`: the user paused the node (it is `paused` and resumes in
 * the same session). `waiting`: the turn ended with a question to the user open (R9): the node is `waiting_input`, its
 * gate has not run.
 */
export type NodeRunResult =
  | { status: 'passed'; finalText: string; gate: GateResult; commit: string | null; skipped: string[]; review?: NodeReview }
  | { status: 'failed'; finalText?: string; gate: GateResult | null; error: string; failure?: GateFailure }
  | { status: 'canceled' }
  | { status: 'paused' }
  | { status: 'waiting' };

/** The abort reason that pauses a node instead of canceling it. */
export const PAUSE = 'pause';

type Cfg = { autonomy: Autonomy; mcp?: McpEndpoint; noSubagents: boolean; gateFixMax: number;
  checkTimeoutMs: number; turnTimeoutMs: number;
  /** Aborting it cancels the node, or pauses it when the reason is PAUSE. */
  signal: AbortSignal;
  /** R9: true while the node's question to the user is unanswered (or its answer not yet delivered). */
  awaitingAnswer?: () => boolean;
  /** D4: where the node's vendor approvals go (a Codex node in an interactive run); passed into each turn. */
  approve?: ApproveFn;
  /** Passed into each turn: the shared-memory core block file and the consumer of the turn's events. */
  systemPromptFile?: string;
  onEvent?: (e: AgentEvent) => void;
  /** Called after the check commands pass and before the commit; the evidence text (failure) or null (pass). */
  policy?: (node: NodeRecord) => Promise<string | null>;
  /**
   * Called after the commit, for a node that writes code only; `commit` is HEAD after the commit (the full SHA). A flag
   * goes back to the same session to fix, counted like a failed check; an error lets the node pass unreviewed.
   */
  review?: (node: NodeRecord, commit: string, signal: AbortSignal) => Promise<ReviewGateResult>;
  /**
   * Called after each turn: an error text fails the node at once, with no further check (D6: a node that leads a
   * sub-plan finished as failed in a fix turn of its gate).
   */
  giveUp?: () => string | null };
/** How a run starts: with a turn, or (`gateOnly`, D6) straight at the done gate, `finalText` standing for the turn's text. */
export type FirstStep = { prompt: string; resume: boolean } | { gateOnly: true; finalText: string };
type Finish = (to: 'canceled' | 'failed' | 'paused', error: string, gate: GateResult | null, finalText?: string,
  failure?: GateFailure) => NodeRunResult;

/**
 * Runs the node's turn(s) until its done gate passes, sending gate evidence back to the same session to fix; with
 * `gateOnly` it starts at the gate (D6). NEVER rejects: every failure (git, database, executor) becomes a `failed` result and a best-effort `failed`
 * node. A node already in a terminal state is not transitioned again; the result matches the stored status.
 * An abort with reason PAUSE before the gate passed stops the turn or the checks and leaves the node `paused`.
 */
export async function runNodeUntilGate(
  deps: { db: Db; exec: TurnExecutor },
  node: NodeRecord,
  first: FirstStep,
  cfg: Cfg,
): Promise<NodeRunResult> {
  const { db } = deps;
  const state: { gate: GateResult | null } = { gate: null };

  /** Moves the node to a terminal state unless it is already terminal; reports what the node ended up as. */
  const finish: Finish = (to, error, gate, finalText, failure) => {
    const cur = getNode(db, node.id);
    const failedResult = (err: string): NodeRunResult => ({
      status: 'failed', ...(finalText === undefined ? {} : { finalText }), gate, error: err, ...(failure ? { failure } : {}),
    });
    if (cur?.status === 'canceled') return { status: 'canceled' };
    if (cur?.status === 'failed' || cur?.status === 'done') return failedResult(cur.error ?? error);
    transitionNode(db, node.id, to, to === 'failed' ? { error } : undefined);
    return to === 'failed' ? failedResult(error) : { status: to };
  };

  try {
    return await loop(deps, node, first, cfg, state, finish);
  } catch (err) {
    const message = `internal error: ${err instanceof Error ? err.message : String(err)}`;
    try {
      return finish('failed', message, state.gate);
    } catch {
      return { status: 'failed', gate: state.gate, error: message };
    }
  }
}

async function loop(
  deps: { db: Db; exec: TurnExecutor },
  node: NodeRecord,
  first: FirstStep,
  cfg: Cfg,
  state: { gate: GateResult | null },
  finish: Finish,
): Promise<NodeRunResult> {
  const { db, exec } = deps;
  /** The text standing for the first turn's while the run starts at the gate; null once a turn is to run. */
  let gateOnly = 'gateOnly' in first ? first.finalText : null;
  let prompt = 'gateOnly' in first ? '' : first.prompt;
  let resume = 'gateOnly' in first || first.resume;
  /** The kernel's last commit in this run (a later round may have nothing left to commit) and every artefact left out. */
  let lastCommit: string | null = null;
  const skipped = new Set<string>();
  /** Review rounds that ended in a verdict in this run. */
  let reviewRounds = 0;
  /** Stopped from outside: paused by the user, or canceled with the run. */
  const stopped = (gate: GateResult | null): NodeRunResult =>
    finish(cfg.signal.reason === PAUSE ? 'paused' : 'canceled', '', gate);
  for (;;) {
    const current = getNode(db, node.id) ?? node;
    if (cfg.signal.aborted) return stopped(state.gate);
    let finalText: string | undefined;
    if (gateOnly !== null) {
      finalText = gateOnly;
      gateOnly = null;
    } else {
      const input: TurnInput = {
        node: current, prompt, resume, autonomy: current.readOnly ? 'read' : cfg.autonomy,
        allowCommands: current.doneCommands, noSubagents: cfg.noSubagents,
        timeoutMs: cfg.turnTimeoutMs, signal: cfg.signal,
      };
      if (cfg.mcp) input.mcp = cfg.mcp;
      if (cfg.approve) input.approve = cfg.approve;
      if (cfg.systemPromptFile) input.systemPromptFile = cfg.systemPromptFile;
      if (cfg.onEvent) input.onEvent = cfg.onEvent;
      const outcome = await exec.run(input);
      if (outcome.sessionId && outcome.sessionId !== current.sessionId) setNodeSession(db, node.id, outcome.sessionId);
      if (outcome.canceled || cfg.signal.aborted) return stopped(state.gate);
      const quit = cfg.giveUp?.();
      if (quit) return finish('failed', quit, null, outcome.finalText);
      if (!outcome.ok) {
        return finish('failed', outcome.error ?? (outcome.timedOut ? 'turn timed out' : 'turn failed'), null, outcome.finalText);
      }
      if (cfg.awaitingAnswer?.()) {
        transitionNode(db, node.id, 'waiting_input');
        return { status: 'waiting' };
      }
      finalText = outcome.finalText;
    }

    transitionNode(db, node.id, 'verifying');
    const gate = await runGate(current.doneCommands, current.cwd, { timeoutMs: cfg.checkTimeoutMs, signal: cfg.signal });
    state.gate = gate;
    if (cfg.signal.aborted || gate.checks.some((c) => c.canceled)) return stopped(gate);
    let evidence: string | null = null;
    let check: 'commands' | 'policy' | 'review' = 'commands';
    if (gate.passed && cfg.policy) {
      try {
        evidence = await cfg.policy(current);
      } catch (err) {
        return finish('failed', `permission check failed: ${err instanceof Error ? err.message : String(err)}`, gate, finalText);
      }
      if (cfg.signal.aborted) return stopped(gate);
      check = 'policy';
    }
    if (gate.passed && evidence === null) {
      let committed: { commit: string | null; skipped: string[] } = { commit: null, skipped: [] };
      if (!current.readOnly) {
        try {
          committed = await commitAll(current.cwd, `trellis(${current.key ?? current.id.slice(0, 8)}): ${current.title}`);
        } catch (err) {
          return finish('failed', `commit failed: ${err instanceof Error ? err.message : String(err)}`, gate, finalText);
        }
        lastCommit = committed.commit ?? lastCommit;
        for (const f of committed.skipped) skipped.add(f);
      }
      const passed = (review?: NodeReview): NodeRunResult => ({
        status: 'passed', finalText: finalText ?? '', gate, commit: lastCommit, skipped: [...skipped], ...(review ? { review } : {}),
      });
      if (current.readOnly) return passed();
      if (!cfg.review) return passed({ outcome: 'skipped', rounds: 0 });
      // Trouble reading HEAD or a review that throws is a review that could not be done: the node passes unreviewed (the
      // run tells the user from the result).
      let reviewed: ReviewGateResult;
      try {
        const commit = committed.commit ?? await headCommit(current.cwd);
        reviewed = await cfg.review(current, commit, cfg.signal);
      } catch (err) {
        reviewed = { status: 'error', error: `the review failed: ${err instanceof Error ? err.message : String(err)}` };
      }
      if (reviewed.status === 'stopped') return stopped(gate);
      // A review that ended stands, even when a stop came right after it: the work is committed and was reviewed.
      if (reviewed.status === 'error') return passed({ outcome: 'error', rounds: reviewRounds, note: reviewed.error });
      if (reviewed.status === 'pass') {
        // Nothing new to review (no round ran) is not a review.
        return passed(reviewed.rounds === 0
          ? { outcome: 'skipped', rounds: 0, note: 'there were no new changes to review' }
          : { outcome: 'pass', rounds: reviewed.rounds });
      }
      // A flag with a stop right after it: the node stops; once it goes on, its gate runs again and so does the review
      // (a flag is always reviewed again), so the problems come back to it then.
      if (cfg.signal.aborted) return stopped(gate);
      reviewRounds++;
      evidence = reviewed.evidence;
      check = 'review';
    }

    recordMetric(db, { taskId: node.taskId, nodeId: node.id, kind: 'gate_fail', detail: { check } });
    const attempts = getNode(db, node.id)?.gateAttempts ?? current.gateAttempts;
    if (attempts >= cfg.gateFixMax) {
      const failure: GateFailure = { check, evidence: evidence ?? gateEvidence(gate), ...(check === 'review' ? { reviewRounds } : {}) };
      return finish('failed', `gate failed after ${cfg.gateFixMax} fix attempts`, gate, finalText, failure);
    }
    updateNode(db, node.id, { gateAttempts: attempts + 1 });
    transitionNode(db, node.id, 'running');
    prompt = check === 'review' && evidence !== null
      ? tag('kernel', renderReviewFixPrompt(evidence, attempts + 1, cfg.gateFixMax))
      : tag('kernel', renderFixPrompt(evidence ?? gateEvidence(gate), attempts + 1, cfg.gateFixMax));
    resume = true;
  }
}

// Vendor-neutral persistent session (Plan 3b, D2): one long-lived official CLI process per graph node, taking one turn
// after another, with mid-turn interjection (D3) and protocol interrupts (D5). Implemented by claude/session.ts
// (stream-json) and codex/session.ts (app-server).
import type { AdapterContext, AgentEvent, TurnOutcome, TurnRequest } from '../core/types.js';
import type { ProcSpec } from '../proc/sessionProcess.js';

/** A vendor approval request put to the user (Codex command / file-change approvals, D4). */
export interface ApprovalAsk { kind: 'command' | 'file_change'; detail: string }

export interface SessionOpen {
  /** Everything but the prompt; a set `resumeSessionId` continues that session. */
  req: Omit<TurnRequest, 'prompt'>;
  ctx: AdapterContext;
  cwd: string;
  onEvent: (e: AgentEvent) => void;
  /** Interactive runs only: asks the user about a vendor approval request; true = allow. Absent = headless. */
  approve?: (ask: ApprovalAsk, signal: AbortSignal) => Promise<boolean>;
  /** Test seam: the command to start (default: built by the adapter's session command builder). */
  spec?: ProcSpec;
}

export type InterjectResult = 'sent' | 'no_turn';

export interface AgentSession {
  readonly sessionId: string | undefined;
  readonly alive: boolean;
  /** Runs one turn and resolves only once it and every message interjected into it are answered. Never rejects.
   *  An aborted signal interrupts through the protocol (D5) → outcome.canceled; the timeout → outcome.timedOut. A turn
   *  stopped or failed before it took in every interjection reports those texts as outcome.undelivered. */
  turn(prompt: string, opts: { timeoutMs: number; signal: AbortSignal }): Promise<TurnOutcome>;
  /**
   * While a turn() is in flight, sends the text into it and returns 'sent'; otherwise sends nothing and returns 'no_turn'.
   * `kernel`: the kernel's own text (shared memory). It is never reported undelivered and never starts or joins a follow-up
   * turn: if the turn ends before taking it in, it is dropped. Sessions that do not take kernel texts treat it as a normal
   * interjection.
   */
  interject(text: string, opts?: { kernel?: boolean }): InterjectResult;
  /** Ends the session: interrupts a turn in flight (it resolves canceled) and ends the process. Idempotent, never rejects. */
  close(): Promise<void>;
}

/** The session could not be opened (e.g. a failed handshake); the caller falls back to one process per turn (D1). */
export class SessionStartError extends Error {
  constructor(message?: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SessionStartError';
  }
}

/** After a protocol interrupt, how long to wait for the turn to end before killing the process tree (D5). */
export const INTERRUPT_GRACE_MS = 5_000;

// The turn lifecycle shared by the persistent Claude and Codex sessions (claude/session.ts, codex/session.ts), so both
// behave alike for the executor: one long-lived process; one turn() in flight at a time, resolved exactly once; the turn
// timeout and abort signal; a protocol interrupt with a kill of the process tree after INTERRUPT_GRACE_MS (D5); a process
// exit ending the turn in flight as failed with its stderr tail; close(). The vendor session supplies how a turn starts,
// how one is interrupted, and its own per-turn state (hooks below); it decides when a turn is done and calls finish().
import type { AgentEvent, TurnOutcome } from '../core/types.js';
import { startSessionProcess, type ProcExit, type ProcSpec, type SessionProcess } from '../proc/sessionProcess.js';
import { INTERRUPT_GRACE_MS } from './session.js';

export type TurnCompleted = Extract<AgentEvent, { kind: 'turn_completed' }>;

export const exitText = (e: ProcExit): string => e.spawnError ?? (e.stderrTail || `exited with code ${e.code}`);

/** What every turn in flight carries; a vendor session extends it with its own fields. */
export interface TurnBase {
  readonly timeoutMs: number;
  /** Why the turn is being stopped; set once, by abort, timeout or close(). */
  stop?: 'canceled' | 'timedOut';
  /** The vendor's turn_completed that decides the outcome (for Codex, that of the latest Codex turn). */
  lastCompleted?: TurnCompleted;
  lastAssistantText?: string;
  // Lifecycle bookkeeping, set by TurnLifecycle.turn().
  readonly resolve: (o: TurnOutcome) => void;
  readonly done: Promise<TurnOutcome>;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
  timer?: NodeJS.Timeout;
  graceTimer?: NodeJS.Timeout;
}

export interface LifecycleHooks<T extends TurnBase> {
  /** The session id that outcomes report. */
  sessionId(): string | undefined;
  /** The vendor's own fields of a new turn. */
  newTurn(): Omit<T, keyof TurnBase>;
  /** Sends what starts turn `t`. If that fails, something must still end `t`, e.g. the process exit or finish(). */
  start(t: T, prompt: string): void;
  /** Starts a protocol interrupt of `t`; returns false when there is none (the process tree is then killed at once). */
  interrupt(t: T): boolean;
  /**
   * The texts interjected into `t` that it has not taken in, in send order (asked as `t` ends, before onFinish). They
   * are reported as the outcome's `undelivered`.
   */
  undelivered?(t: T): string[];
  /** Clears the vendor's per-turn state as `t` ends, just before its turn() call resolves. */
  onFinish?(t: T): void;
  /** The process ended; runs before the turn in flight is finished with that exit. */
  onExit?(e: ProcExit): void;
}

export class TurnLifecycle<T extends TurnBase> {
  readonly proc: SessionProcess;
  private readonly onEvent: (e: AgentEvent) => void;
  private cur: T | undefined;
  private ended: ProcExit | undefined;
  private wasKilled = false;
  private wasClosed = false;
  private closing: Promise<void> | undefined;

  constructor(
    spec: ProcSpec,
    opts: { cwd: string; onLine: (line: string) => void; onEvent: (e: AgentEvent) => void },
    private readonly hooks: LifecycleHooks<T>,
  ) {
    this.onEvent = opts.onEvent;
    this.proc = startSessionProcess(spec, { cwd: opts.cwd, onLine: opts.onLine });
    void this.proc.exited.then((e) => {
      this.ended = e;
      try { hooks.onExit?.(e); } catch { /* the turn in flight must still end */ }
      const t = this.cur;
      if (t) this.finish(t, this.outcomeOf(t, { exitCode: e.code, ended: e }));
    });
  }

  /** The turn in flight, if any. */
  get current(): T | undefined { return this.cur; }
  get exit(): ProcExit | undefined { return this.ended; }
  get killed(): boolean { return this.wasKilled; }
  get closed(): boolean { return this.wasClosed; }
  get alive(): boolean { return !this.wasClosed && !this.wasKilled && this.ended === undefined && this.proc.alive; }

  /** Forwards an event to the consumer (whose exceptions are ignored), remembering the turn's latest assistant text. */
  emit(e: AgentEvent): void {
    const t = this.cur;
    if (t && e.kind === 'assistant_text') t.lastAssistantText = e.text;
    try { this.onEvent(e); } catch { /* a faulty consumer must not break the session */ }
  }

  /** The outcome of `t` from its stop reason, its turn_completed, an error text, or how the process ended. */
  outcomeOf(t: T, end: { exitCode?: number | null; ended?: ProcExit; error?: string } = {}): TurnOutcome {
    const c = t.lastCompleted;
    const ok = end.ended === undefined && end.error === undefined && t.stop === undefined && c?.ok === true;
    const out: TurnOutcome = { ok, exitCode: end.exitCode ?? null, timedOut: t.stop === 'timedOut', canceled: t.stop === 'canceled' };
    const sessionId = this.hooks.sessionId();
    if (sessionId !== undefined) out.sessionId = sessionId;
    const finalText = c?.resultText ?? t.lastAssistantText;
    if (finalText !== undefined) out.finalText = finalText;
    if (!ok) {
      if (t.stop === 'timedOut') out.error = `timed out after ${t.timeoutMs}ms`;
      else if (t.stop === 'canceled') out.error = 'canceled';
      else if (end.error !== undefined) out.error = end.error;
      else if (c && !c.ok && c.error) out.error = c.error;
      else if (end.ended) out.error = exitText(end.ended);
      else out.error = 'unknown_error';
    }
    return out;
  }

  failed(error: string, exitCode: number | null = null): TurnOutcome {
    const sessionId = this.hooks.sessionId();
    return { ok: false, error, exitCode, timedOut: false, canceled: false, ...(sessionId !== undefined ? { sessionId } : {}) };
  }

  /**
   * Resolves `t`'s turn() call with `outcome`, plus the interjections `t` never took in (`undelivered`, only when there
   * are any: a turn that ends normally has taken in every one); does nothing unless `t` is the turn in flight (so it
   * resolves once).
   */
  finish(t: T, outcome: TurnOutcome): void {
    if (this.cur !== t) return;
    this.cur = undefined;
    if (t.timer) clearTimeout(t.timer);
    if (t.graceTimer) clearTimeout(t.graceTimer);
    t.signal.removeEventListener('abort', t.onAbort);
    let undelivered: string[] = [];
    try { undelivered = this.hooks.undelivered?.(t) ?? []; } catch { /* the turn must still resolve */ }
    this.hooks.onFinish?.(t);
    t.resolve(undelivered.length > 0 ? { ...outcome, undelivered } : outcome);
  }

  /** Kills the process tree; the exit then resolves the turn in flight. */
  kill(): void {
    this.wasKilled = true;
    this.proc.kill();
  }

  /** D5: interrupt through the protocol and kill the process tree if `t` has not ended INTERRUPT_GRACE_MS later. */
  stop(t: T, reason: 'canceled' | 'timedOut'): void {
    if (this.cur !== t || t.stop) return;
    t.stop = reason;
    if (t.timer) clearTimeout(t.timer);
    if (this.wasKilled || !this.hooks.interrupt(t)) { this.kill(); return; }
    t.graceTimer = setTimeout(() => this.kill(), INTERRUPT_GRACE_MS);
  }

  /** AgentSession.turn(): runs one turn; resolves exactly once and never rejects. */
  turn(prompt: string, opts: { timeoutMs: number; signal: AbortSignal }): Promise<TurnOutcome> {
    if (this.cur) return Promise.resolve(this.failed('a turn is already in flight'));
    if (this.wasClosed) return Promise.resolve(this.failed('session closed'));
    // A dead (or killed, still exiting) process: fail with how it ended.
    if (this.ended || this.wasKilled || !this.proc.alive) return this.proc.exited.then((e) => this.failed(exitText(e), e.code));
    if (opts.signal.aborted) return Promise.resolve({ ...this.failed('canceled'), canceled: true });
    let resolve!: (o: TurnOutcome) => void;
    const done = new Promise<TurnOutcome>((r) => { resolve = r; });
    const t: T = { ...this.hooks.newTurn(), resolve, done, timeoutMs: opts.timeoutMs, signal: opts.signal,
      onAbort: () => this.stop(t, 'canceled') } as unknown as T;
    this.cur = t;
    t.timer = setTimeout(() => this.stop(t, 'timedOut'), opts.timeoutMs);
    opts.signal.addEventListener('abort', t.onAbort, { once: true });
    this.hooks.start(t, prompt);
    return done;
  }

  /** The turn in flight when it can still take an interjection (not stopping, process up); otherwise undefined. */
  interjectable(): T | undefined {
    const t = this.cur;
    if (!t || t.stop || this.wasClosed || this.wasKilled || this.ended || !this.proc.alive) return undefined;
    return t;
  }

  /** AgentSession.close(): interrupts a turn in flight (it resolves canceled), then ends the process. Idempotent. */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.wasClosed = true;
    this.closing = (async () => {
      const t = this.cur;
      if (t) { this.stop(t, 'canceled'); await t.done; }
      await this.proc.close();
    })().catch(() => undefined);
    return this.closing;
  }

  /** Ends a session that never opened: no turn can start; resolves once the process is gone. */
  abandon(graceMs: number): Promise<ProcExit> {
    this.wasClosed = true;
    return this.proc.close(graceMs);
  }
}

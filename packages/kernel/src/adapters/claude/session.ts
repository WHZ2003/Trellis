// Persistent Claude Code session over stream-json (Plan 3b, D2/D3/D5): one long-lived `claude -p` per node.
// Verified live 2026-12-02 against Claude Code 2.1.325 (Windows 11), command from buildClaudeSessionCommand:
// - Multi-turn: while stdin stays open, each line
//   {"type":"user","uuid":"<uuid>","message":{"role":"user","content":[{"type":"text","text":"…"}]}}
//   starts a turn, which prints system/init (with `session_id` and `capabilities`), its events, and one `result`
//   carrying `subtype`, `is_error`, `result`, `total_cost_usd`, `queued_turn_count` and `result_index`.
// - With --replay-user-messages every user message is echoed back as {"type":"user","uuid":<same uuid>,"isReplay":true,…}
//   once a turn takes it in.
// - A user message written while the turn runs a tool, or before the model starts answering, joins that same turn:
//   the answer follows it and there is only one `result`. A message the running turn cannot take is run as a queued
//   turn after it (the earlier `result` reports queued_turn_count > 0; this case is not verified live). A message
//   written just as a result goes out may not be counted there yet, so the turn also stays open until every message
//   we sent has been echoed.
// - Interrupt: writing {"type":"control_request","request_id":"<id>","request":{"subtype":"interrupt"}} is answered by
//   {"type":"control_response","response":{"subtype":"success","request_id":"<id>","response":{"still_queued":[]}}};
//   the turn then ends with a `result` of subtype error_during_execution / is_error true (after an echoed user text
//   "[Request interrupted by user]") and the process stays usable for the next message. We always add
//   `cancel_queued: true` (capability interrupt_cancel_queued_v1 drops still-queued messages; others ignore it).
// - 2.1.325 advertises interrupt_receipt_v1, interrupt_cancel_queued_v1 and msg_lifecycle_v1 among its capabilities.
//   Without interrupt_receipt_v1, or if the turn does not end within INTERRUPT_GRACE_MS, the process tree is killed.
// - Closing stdin makes the process exit with code 0.
// Claude permission prompts go through the kernel's MCP `permission` tool (command.ts), so SessionOpen.approve is unused.
import { randomUUID } from 'node:crypto';
import type { AgentEvent, TurnOutcome } from '../../core/types.js';
import { startSessionProcess, type ProcExit } from '../../proc/sessionProcess.js';
import { INTERRUPT_GRACE_MS, SessionStartError, type AgentSession, type SessionOpen } from '../session.js';
import { buildClaudeSessionCommand } from './command.js';
import { parseClaudeLine } from './parse.js';

const INTERRUPT_CAPABILITY = 'interrupt_receipt_v1';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

interface Turn {
  resolve: (o: TurnOutcome) => void;
  done: Promise<TurnOutcome>;
  timeoutMs: number;
  signal: AbortSignal;
  onAbort: () => void;
  timer?: NodeJS.Timeout;
  graceTimer?: NodeJS.Timeout;
  /** Why the turn is being stopped; set once, by abort, timeout or close(). */
  stop?: 'canceled' | 'timedOut';
  interruptId?: string;
  lastCompleted?: Extract<AgentEvent, { kind: 'turn_completed' }>;
  lastAssistantText?: string;
}

function readCapabilities(v: unknown): Set<string> {
  if (Array.isArray(v)) return new Set(v.filter((c): c is string => typeof c === 'string'));
  if (isObj(v)) return new Set(Object.keys(v).filter((k) => v[k] !== false && v[k] != null));
  return new Set();
}

const exitText = (e: ProcExit): string => e.spawnError ?? (e.stderrTail || `exited with code ${e.code}`);

/** Starts the process and resolves at once: Claude has no handshake before the first message (Ruling P1), so a CLI that
 *  cannot start surfaces as the first turn's failed outcome. Rejects (SessionStartError) only if starting throws. */
export async function openClaudeSession(o: SessionOpen): Promise<AgentSession> {
  try {
    return createClaudeSession(o);
  } catch (err) {
    throw new SessionStartError(`Claude session could not start: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function createClaudeSession(o: SessionOpen): AgentSession {
  let sessionId: string | undefined;
  let capabilities = new Set<string>();
  /** User messages sent but not yet echoed back (taken into a turn) by the CLI. */
  const unechoed = new Set<string>();
  let current: Turn | undefined;
  let exit: ProcExit | undefined;
  let killed = false;
  let closed = false;
  let closing: Promise<void> | undefined;
  let interrupts = 0;

  const emit = (e: AgentEvent) => {
    if (e.kind === 'session_started') sessionId = e.sessionId;
    const t = current;
    if (t && e.kind === 'assistant_text') t.lastAssistantText = e.text;
    else if (t && e.kind === 'turn_completed') t.lastCompleted = e;
    try { o.onEvent(e); } catch { /* a faulty consumer must not break the session */ }
  };

  const outcomeOf = (t: Turn, exitCode: number | null, ended?: ProcExit): TurnOutcome => {
    const c = t.lastCompleted;
    const ok = ended === undefined && t.stop === undefined && c?.ok === true;
    const out: TurnOutcome = { ok, exitCode, timedOut: t.stop === 'timedOut', canceled: t.stop === 'canceled' };
    if (sessionId !== undefined) out.sessionId = sessionId;
    const finalText = c?.resultText ?? t.lastAssistantText;
    if (finalText !== undefined) out.finalText = finalText;
    if (!ok) {
      if (t.stop === 'timedOut') out.error = `timed out after ${t.timeoutMs}ms`;
      else if (t.stop === 'canceled') out.error = 'canceled';
      else if (c && !c.ok && c.error) out.error = c.error;
      else if (ended) out.error = exitText(ended);
      else out.error = 'unknown_error';
    }
    return out;
  };

  const failed = (error: string, exitCode: number | null = null): TurnOutcome => ({
    ok: false, error, exitCode, timedOut: false, canceled: false, ...(sessionId !== undefined ? { sessionId } : {}),
  });

  const finish = (t: Turn, outcome: TurnOutcome) => {
    if (current !== t) return;
    current = undefined;
    if (t.timer) clearTimeout(t.timer);
    if (t.graceTimer) clearTimeout(t.graceTimer);
    t.signal.removeEventListener('abort', t.onAbort);
    // After an interrupt with cancel_queued the CLI never echoes the messages it dropped.
    unechoed.clear();
    t.resolve(outcome);
  };

  const kill = () => {
    killed = true;
    proc.kill(); // the exit handler then resolves the turn in flight
  };

  /** Interrupt through the protocol when the CLI acknowledges interrupts (D5); otherwise kill the process tree. */
  const stop = (t: Turn, reason: 'canceled' | 'timedOut') => {
    if (current !== t || t.stop) return;
    t.stop = reason;
    if (t.timer) clearTimeout(t.timer);
    if (!capabilities.has(INTERRUPT_CAPABILITY) || killed) { kill(); return; }
    const id = `trellis-int-${++interrupts}`;
    t.interruptId = id;
    const sent = proc.writeLine(JSON.stringify({
      type: 'control_request', request_id: id, request: { subtype: 'interrupt', cancel_queued: true },
    }));
    if (!sent) { kill(); return; }
    t.graceTimer = setTimeout(kill, INTERRUPT_GRACE_MS);
  };

  const send = (text: string): boolean => {
    const uuid = randomUUID();
    unechoed.add(uuid);
    const ok = proc.writeLine(JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text }] } }));
    if (!ok) unechoed.delete(uuid);
    return ok;
  };

  const onControlResponse = (msg: Obj) => {
    const t = current;
    const r = isObj(msg.response) ? msg.response : undefined;
    if (!t || !r || t.interruptId === undefined || r.request_id !== t.interruptId) return;
    if (r.subtype !== 'success') kill(); // the CLI refused the interrupt
    // On success keep waiting (up to the grace timer) for the turn's `result`.
  };

  const onResult = (msg: Obj) => {
    const t = current;
    if (!t) return;
    // An interrupted turn ends with its next result; queued messages were canceled with it.
    if (t.stop) { finish(t, outcomeOf(t, null)); return; }
    const queued = typeof msg.queued_turn_count === 'number' ? msg.queued_turn_count : 0;
    if (queued === 0 && unechoed.size === 0) finish(t, outcomeOf(t, null));
  };

  const onLine = (line: string) => {
    let msg: Obj | undefined;
    try {
      const v: unknown = JSON.parse(line);
      if (isObj(v)) msg = v;
    } catch { /* not JSON: the parser reports it as raw_unparsed */ }
    if (msg?.type === 'control_response') { onControlResponse(msg); return; }
    if (msg?.type === 'user' && msg.isReplay === true && typeof msg.uuid === 'string') unechoed.delete(msg.uuid);
    if (msg?.type === 'system' && msg.subtype === 'init') capabilities = readCapabilities(msg.capabilities);
    let events: AgentEvent[];
    try { events = parseClaudeLine(line); } catch { events = [{ kind: 'raw_unparsed', line }]; }
    for (const e of events) emit(e);
    if (msg?.type === 'result') onResult(msg);
  };

  const spec = o.spec ?? buildClaudeSessionCommand(o.req, o.ctx);
  const proc = startSessionProcess(spec, { cwd: o.cwd, onLine });
  void proc.exited.then((e) => {
    exit = e;
    const t = current;
    if (t) finish(t, outcomeOf(t, e.code, e));
  });

  return {
    get sessionId() { return sessionId; },
    get alive() { return !closed && !killed && exit === undefined && proc.alive; },

    turn(prompt: string, opts: { timeoutMs: number; signal: AbortSignal }): Promise<TurnOutcome> {
      if (current) return Promise.resolve(failed('a turn is already in flight'));
      if (closed) return Promise.resolve(failed('session closed'));
      // A dead (or killed, still exiting) process: fail with how it ended.
      if (exit || killed) return proc.exited.then((e) => failed(exitText(e), e.code));
      if (opts.signal.aborted) return Promise.resolve({ ...failed('canceled'), canceled: true });
      let resolve!: (o: TurnOutcome) => void;
      const done = new Promise<TurnOutcome>((r) => { resolve = r; });
      const t: Turn = { resolve, done, timeoutMs: opts.timeoutMs, signal: opts.signal, onAbort: () => stop(t, 'canceled') };
      current = t;
      t.timer = setTimeout(() => stop(t, 'timedOut'), opts.timeoutMs);
      opts.signal.addEventListener('abort', t.onAbort, { once: true });
      // If the write fails the process is gone or going; its exit resolves this turn as failed.
      send(prompt);
      return done;
    },

    interject(text: string) {
      const t = current;
      if (!t || t.stop || closed || killed || exit) return 'no_turn';
      return send(text) ? 'sent' : 'no_turn';
    },

    close(): Promise<void> {
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        const t = current;
        if (t) { stop(t, 'canceled'); await t.done; }
        await proc.close();
      })().catch(() => undefined);
      return closing;
    },
  };
}

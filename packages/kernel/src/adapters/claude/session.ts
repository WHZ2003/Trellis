// Persistent Claude Code session over stream-json (Plan 3b, D2/D3/D5): one long-lived `claude -p` per node.
// Verified live 2026-12-02 against Claude Code 2.1.325 (Windows 11), command from buildClaudeSessionCommand:
// - Multi-turn: while stdin stays open, each line
//   {"type":"user","uuid":"<uuid>","message":{"role":"user","content":[{"type":"text","text":"…"}]}}
//   starts a turn, which prints system/init (with `session_id` and `capabilities`), its events, and one `result`
//   carrying `subtype`, `is_error`, `result`, `total_cost_usd`, `queued_turn_count` and `result_index`. Since
//   system/init comes with every turn, a persistent session records a `session_started` event per turn (the same
//   session id each time); it is not a restart.
// - With --replay-user-messages every user message is echoed back as {"type":"user","uuid":<same uuid>,"isReplay":true,…}
//   once a turn takes it in.
// - A user message written while the turn runs a tool, or before the model starts answering, joins that same turn:
//   the answer follows it and there is only one `result`. A message the running turn cannot take is run as a queued
//   turn after it (the earlier `result` reports queued_turn_count > 0; this case is not verified live). A message
//   written just as a result goes out may not be counted there yet, so the turn also stays open until every message
//   we sent has been echoed.
// - Not seen live, guarded anyway (F2): should a CLI stop echoing (the flag dropped, or the echo's shape or uuid
//   changed), a turn waiting for echoes would only end at its timeout. So when this turn's `result` comes (after this
//   turn's system/init) with the prompt that started it still unechoed, the session stops tracking echoes for the rest
//   of its life, says so once with a warning notice, and from then on ends a turn at a result with queued_turn_count 0
//   alone; a stopped turn then reports no interjection as undelivered (it cannot tell which were taken in).
// - Interrupt: writing {"type":"control_request","request_id":"<id>","request":{"subtype":"interrupt"}} is answered by
//   {"type":"control_response","response":{"subtype":"success","request_id":"<id>","response":{"still_queued":[]}}};
//   the turn then ends with a `result` of subtype error_during_execution / is_error true (after an echoed user text
//   "[Request interrupted by user]") and the process stays usable for the next message. We always add
//   `cancel_queued: true` (capability interrupt_cancel_queued_v1 drops still-queued messages; others ignore it).
// - 2.1.325 advertises interrupt_receipt_v1, interrupt_cancel_queued_v1 and msg_lifecycle_v1 among its capabilities.
//   Without interrupt_receipt_v1, or if the turn does not end within INTERRUPT_GRACE_MS, the process tree is killed.
// - Closing stdin makes the process exit with code 0.
// Claude permission prompts go through the kernel's MCP `permission` tool (command.ts), so SessionOpen.approve is unused.
// The turn lifecycle (timeout, abort, interrupt grace and kill, process exit, close) is shared with the Codex session in
// ../turnLifecycle.ts; this file supplies sending, the interrupt and when a turn is done.
import { randomUUID } from 'node:crypto';
import type { AgentEvent } from '../../core/types.js';
import { SessionStartError, type AgentSession, type SessionOpen } from '../session.js';
import { TurnLifecycle, type TurnBase } from '../turnLifecycle.js';
import { buildClaudeSessionCommand } from './command.js';
import { parseClaudeLine } from './parse.js';

const INTERRUPT_CAPABILITY = 'interrupt_receipt_v1';
const NO_ECHO_NOTICE = 'Claude CLI did not echo stdin messages; interjections are tracked less precisely';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

interface Turn extends TurnBase {
  interruptId?: string;
  /** The uuid of the user message that started this turn, once written. */
  promptUuid?: string;
  /** This turn's system/init has come: the CLI has taken the turn's prompt in. */
  initSeen?: boolean;
}

function readCapabilities(v: unknown): Set<string> {
  if (Array.isArray(v)) return new Set(v.filter((c): c is string => typeof c === 'string'));
  if (isObj(v)) return new Set(Object.keys(v).filter((k) => v[k] !== false && v[k] != null));
  return new Set();
}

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
  /** User messages sent but not yet echoed back (taken into a turn) by the CLI, by uuid: the text of an interjection,
   *  undefined for the prompt that started the turn. Empty for good once `echoes` is false. */
  const unechoed = new Map<string, string | undefined>();
  /** False once this CLI turned out not to echo the messages it takes in (F2, see the header). */
  let echoes = true;
  let interrupts = 0;

  const emit = (e: AgentEvent) => {
    if (e.kind === 'session_started') sessionId = e.sessionId;
    const t = life.current;
    if (t && e.kind === 'turn_completed') t.lastCompleted = e;
    life.emit(e); // also keeps the turn's latest assistant text
  };

  /** Writes a user message; returns its uuid, or undefined when the write failed. */
  const send = (text: string, interjection: boolean): string | undefined => {
    const uuid = randomUUID();
    if (echoes) unechoed.set(uuid, interjection ? text : undefined);
    const ok = life.proc.writeLine(JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text }] } }));
    if (!ok) unechoed.delete(uuid);
    return ok ? uuid : undefined;
  };

  const onControlResponse = (msg: Obj) => {
    const t = life.current;
    const r = isObj(msg.response) ? msg.response : undefined;
    if (!t || !r || t.interruptId === undefined || r.request_id !== t.interruptId) return;
    if (r.subtype !== 'success') life.kill(); // the CLI refused the interrupt
    // On success keep waiting (up to the grace timer) for the turn's `result`.
  };

  const onResult = (msg: Obj) => {
    const t = life.current;
    if (!t) return;
    // An interrupted turn ends with its next result; queued messages were canceled with it.
    if (t.stop) { life.finish(t, life.outcomeOf(t)); return; }
    // F2: this turn's own result (its system/init came first, so not a stale one) with the turn's prompt never echoed:
    // this CLI does not echo. Stop waiting for echoes, now and for the rest of the session.
    if (echoes && t.initSeen && t.promptUuid !== undefined && unechoed.has(t.promptUuid)) {
      echoes = false;
      unechoed.clear();
      emit({ kind: 'notice', level: 'warning', message: NO_ECHO_NOTICE });
    }
    const queued = typeof msg.queued_turn_count === 'number' ? msg.queued_turn_count : 0;
    if (queued === 0 && unechoed.size === 0) life.finish(t, life.outcomeOf(t));
  };

  const onLine = (line: string) => {
    let msg: Obj | undefined;
    try {
      const v: unknown = JSON.parse(line);
      if (isObj(v)) msg = v;
    } catch { /* not JSON: the parser reports it as raw_unparsed */ }
    if (msg?.type === 'control_response') { onControlResponse(msg); return; }
    if (msg?.type === 'user' && msg.isReplay === true && typeof msg.uuid === 'string') unechoed.delete(msg.uuid);
    if (msg?.type === 'system' && msg.subtype === 'init') {
      capabilities = readCapabilities(msg.capabilities);
      const t = life.current;
      if (t) t.initSeen = true;
    }
    let events: AgentEvent[];
    try { events = parseClaudeLine(line); } catch { events = [{ kind: 'raw_unparsed', line }]; }
    for (const e of events) emit(e);
    if (msg?.type === 'result') onResult(msg);
  };

  const life: TurnLifecycle<Turn> = new TurnLifecycle<Turn>(
    o.spec ?? buildClaudeSessionCommand(o.req, o.ctx),
    { cwd: o.cwd, onLine, onEvent: o.onEvent },
    {
      sessionId: () => sessionId,
      newTurn: () => ({}),
      // If the write fails the process is gone or going; its exit resolves this turn as failed.
      start: (t, prompt) => {
        const uuid = send(prompt, false);
        if (uuid !== undefined) t.promptUuid = uuid;
      },
      // Interrupt through the protocol only when the CLI acknowledges interrupts (D5); otherwise the tree is killed.
      interrupt: (t) => {
        if (!capabilities.has(INTERRUPT_CAPABILITY)) return false;
        const id = `trellis-int-${++interrupts}`;
        t.interruptId = id;
        return life.proc.writeLine(JSON.stringify({
          type: 'control_request', request_id: id, request: { subtype: 'interrupt', cancel_queued: true },
        }));
      },
      // A turn ends with messages unechoed only when it was stopped or failed: the interjections among them never reached
      // the model (cancel_queued dropped them, or the process is gone), so they are reported back, in the order sent.
      // Without echoes (F2) nothing is tracked, so nothing is reported.
      undelivered: () => [...unechoed.values()].filter((text): text is string => text !== undefined),
      // After an interrupt with cancel_queued the CLI never echoes the messages it dropped.
      onFinish: () => { unechoed.clear(); },
    },
  );

  return {
    get sessionId() { return sessionId; },
    get alive() { return life.alive; },
    turn: (prompt, opts) => life.turn(prompt, opts),
    // The kernel steers only Codex nodes (Claude gets shared memory through its hooks), so a kernel text is treated
    // like any other interjection here.
    interject: (text, _opts) => (life.interjectable() && send(text, true) !== undefined ? 'sent' : 'no_turn'),
    close: () => life.close(),
  };
}

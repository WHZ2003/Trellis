// Persistent Codex session over `codex app-server` (Plan 3b, D2/D3/D4/D5): one long-lived app-server per node.
// Verified live 2026-12-02 against codex-cli 0.172.0 (Windows 11), command from buildCodexAppServerCommand
// (`app-server` is still marked [experimental] in --help; D1 falls back to one `codex exec` per turn if it fails):
// - JSON-RPC 2.0 without the "jsonrpc" field, one JSON object per line (appServer.ts). Handshake: `initialize
//   {clientInfo:{name,title,version}}`, whose result holds userAgent, codexHome and platformFamily, then the notification
//   `initialized`. The result is dropped unread: codexHome names the Codex home directory and must not be stored or logged.
// - `thread/start {cwd, sandbox, approvalPolicy, model?}` returns {thread:{id,…}, model, …}; `thread/resume {threadId, …same}`
//   reopens a thread by id.
// - `turn/start {threadId, input:[{type:"text",text,text_elements:[]}]}` returns {turn:{id,status:"inProgress"}}, then
//   `turn/started`, `item/started` / `item/completed` (userMessage, agentMessage, reasoning, commandExecution, fileChange,
//   mcpToolCall), `thread/tokenUsage/updated {turnId, tokenUsage:{total,last}}` and finally
//   `turn/completed {turn:{id, status:"completed"|"interrupted"|"failed", error:{message}|null}}`.
// - `turn/steer {threadId, expectedTurnId, input, clientUserMessageId}` returns {turnId}; the text shows up as a userMessage
//   item in the same turn and the model follows it.
// - `turn/interrupt {threadId, turnId}` returns {} and the turn then completes with status "interrupted".
// - Server requests `item/commandExecution/requestApproval {command, cwd, reason, …}` and
//   `item/fileChange/requestApproval {reason, grantRoot, …}` are answered {decision:"accept"|"decline"|"cancel"}; a declined
//   item ends with status "declined", and "cancel" also interrupts the turn (0.172.0 schema).
// - Closing stdin makes the app-server exit with code 0.
// Verified live 2026-12-02 by test/live/codexSession.live.test.ts (codex-cli 0.172.0, Windows 11, default model):
// - The steered text's userMessage item carries `clientId` equal to the `clientUserMessageId` we sent (other userMessage
//   items have clientId null), so taken-in interjections are matched by clientId; no text matching is needed.
// - `thread/resume` in a new app-server process reopens the thread with its history. On resume the server re-sends a
//   `thread/tokenUsage/updated` for the thread's previous turn before any new turn (appServerEvents.ts handles it).
// - The turn/start response arrived before `turn/started` every time (6 of 6); both orders are handled anyway.
// - With workspace-write + on-request, a command run with escalated permissions asks item/commandExecution/requestApproval
//   whose `command` is the full shell invocation (on Windows `"…powershell.exe" -Command '…'`), `cwd` the thread cwd and
//   `reason` the model's justification; "accept" runs it, "decline" makes the model report it as rejected.
// - turn/interrupt 1 s into a turn ended it as "interrupted" and the next turn on the same process ran normally.
// Turn completion and the outcome come from `turn/completed` of the turn id we started; appServerEvents.ts maps the same
// notifications to AgentEvents. Notifications that name another thread (e.g. a sub-agent's) are ignored.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AgentEvent, Autonomy, TurnOutcome } from '../../core/types.js';
import { startSessionProcess, type ProcExit } from '../../proc/sessionProcess.js';
import { INTERRUPT_GRACE_MS, SessionStartError, type AgentSession, type ApprovalAsk, type SessionOpen } from '../session.js';
import { AppServerClient, NOT_SUPPORTED, RpcError } from './appServer.js';
import { CodexEventMapper } from './appServerEvents.js';
import { buildCodexAppServerCommand } from './command.js';

export const APP_SERVER_INIT_TIMEOUT_MS = 30_000;
/** The user's own MCP servers start while the thread opens, which can be slow. */
export const THREAD_OPEN_TIMEOUT_MS = 60_000;
export const RPC_TIMEOUT_MS = 30_000;
/** When opening fails: how long the app-server may take to exit after stdin closes before its tree is killed. */
const START_FAIL_GRACE_MS = 2_000;

type Obj = Record<string, unknown>;
type TurnCompleted = Extract<AgentEvent, { kind: 'turn_completed' }>;
type Decision = { decision: 'accept' | 'decline' | 'cancel' };
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const exitText = (e: ProcExit): string => e.spawnError ?? (e.stderrTail || `exited with code ${e.code}`);
const textInput = (text: string) => [{ type: 'text', text, text_elements: [] }];

/** D4: interactive edit nodes ask before leaving the sandbox; headless runs, read-only and full nodes never ask. */
export function codexThreadPolicy(autonomy: Autonomy, interactive: boolean):
  { sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'; approvalPolicy: 'on-request' | 'never' } {
  if (autonomy === 'read') return { sandbox: 'read-only', approvalPolicy: 'never' };
  if (autonomy === 'full') return { sandbox: 'danger-full-access', approvalPolicy: 'never' };
  return { sandbox: 'workspace-write', approvalPolicy: interactive ? 'on-request' : 'never' };
}

let version: string | undefined;
/** The kernel's package version for clientInfo; package.json is three levels up from both src/ and dist/. */
function kernelVersion(): string {
  if (version !== undefined) return version;
  version = '0.0.0';
  try {
    const pkg: unknown = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
    if (isObj(pkg) && typeof pkg.version === 'string') version = pkg.version;
  } catch { /* keep the fallback */ }
  return version;
}

/** Starts the app-server, does the handshake and opens (or resumes) the thread. On any failure or timeout the process
 *  is ended and this rejects with SessionStartError carrying the RPC error or the stderr tail. */
export async function openCodexSession(o: SessionOpen): Promise<AgentSession> {
  let s: ReturnType<typeof createCodexSession>;
  try {
    s = createCodexSession(o);
  } catch (err) {
    throw new SessionStartError(`Codex app-server could not start: ${message(err)}`);
  }
  try {
    await s.open();
  } catch (err) {
    const ended = await s.abandon();
    const reason = ended.spawnError ?? message(err);
    const tail = ended.spawnError === undefined && ended.stderrTail && !reason.includes(ended.stderrTail)
      ? `; stderr: ${ended.stderrTail}` : '';
    throw new SessionStartError(`Codex app-server could not start: ${reason}${tail}`);
  }
  return s.session;
}

/** An interjected text the running turn has not taken in yet. */
interface Pending { id: string; text: string; steered: boolean }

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
  /** The Codex turn running now; undefined while its turn/start is unanswered. */
  turnId?: string;
  /** A turn/completed that arrived before we knew the id of our turn. */
  early?: { id: string; completed?: TurnCompleted };
  /** turn_completed of the latest Codex turn of this turn() call (a follow-up turn resets it). */
  lastCompleted?: TurnCompleted;
  lastAssistantText?: string;
  /** Approval questions put to the user and not answered yet; aborted when the turn stops or ends. */
  approvals: Set<AbortController>;
}

function createCodexSession(o: SessionOpen) {
  const mapper = new CodexEventMapper();
  let threadId: string | undefined;
  let current: Turn | undefined;
  let pending: Pending[] = [];
  let exit: ProcExit | undefined;
  let killed = false;
  let closed = false;
  let closing: Promise<void> | undefined;

  const emit = (e: AgentEvent) => {
    const t = current;
    if (t && e.kind === 'assistant_text') t.lastAssistantText = e.text;
    try { o.onEvent(e); } catch { /* a faulty consumer must not break the session */ }
  };

  const outcomeOf = (t: Turn, end: { exitCode?: number | null; ended?: ProcExit; error?: string } = {}): TurnOutcome => {
    const c = t.lastCompleted;
    const ok = end.ended === undefined && end.error === undefined && t.stop === undefined && c?.ok === true;
    const out: TurnOutcome = { ok, exitCode: end.exitCode ?? null, timedOut: t.stop === 'timedOut', canceled: t.stop === 'canceled' };
    if (threadId !== undefined) out.sessionId = threadId;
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
  };

  const failed = (error: string, exitCode: number | null = null): TurnOutcome => ({
    ok: false, error, exitCode, timedOut: false, canceled: false, ...(threadId !== undefined ? { sessionId: threadId } : {}),
  });

  const finish = (t: Turn, outcome: TurnOutcome) => {
    if (current !== t) return;
    current = undefined;
    if (t.timer) clearTimeout(t.timer);
    if (t.graceTimer) clearTimeout(t.graceTimer);
    t.signal.removeEventListener('abort', t.onAbort);
    for (const ac of t.approvals) ac.abort();
    t.approvals.clear();
    // Interjections a stopped or failed turn never took in are dropped with it, as with Claude's cancel_queued.
    pending = [];
    t.resolve(outcome);
  };

  const kill = () => {
    killed = true;
    proc.kill(); // the exit handler then resolves the turn in flight
  };

  const interrupt = (t: Turn) => {
    // A refused interrupt (the turn may have just ended) needs nothing more: the grace timer kills the process if the
    // turn does not complete in time.
    client.request('turn/interrupt', { threadId, turnId: t.turnId }, RPC_TIMEOUT_MS).catch(() => undefined);
  };

  /** D5: interrupt through the protocol, wait up to INTERRUPT_GRACE_MS for turn/completed, else kill the process tree. */
  const stop = (t: Turn, reason: 'canceled' | 'timedOut') => {
    if (current !== t || t.stop) return;
    t.stop = reason;
    if (t.timer) clearTimeout(t.timer);
    if (killed) return; // already exiting; the exit handler resolves the turn
    t.graceTimer = setTimeout(kill, INTERRUPT_GRACE_MS);
    if (t.turnId !== undefined) interrupt(t); // otherwise once turn/start answers
    for (const ac of t.approvals) ac.abort(); // a pending approval is answered `cancel`
  };

  const steer = (t: Turn, p: Pending) => {
    p.steered = true;
    client.request('turn/steer', {
      threadId, expectedTurnId: t.turnId, input: textInput(p.text), clientUserMessageId: p.id,
    }, RPC_TIMEOUT_MS).catch(() => undefined); // refused (e.g. the turn just ended): it stays pending → follow-up turn
  };

  /** A Codex turn of `t` ended: finish `t`, or start a follow-up turn with the interjections it did not take in. */
  const codexTurnEnded = (t: Turn, completed: TurnCompleted | undefined) => {
    t.lastCompleted = completed;
    if (!t.stop && pending.length > 0) {
      const text = pending.map((p) => p.text).join('\n\n');
      pending = [];
      startCodexTurn(t, text);
      return;
    }
    finish(t, outcomeOf(t));
  };

  const turnKnown = (t: Turn, id: string) => {
    t.turnId = id;
    const early = t.early;
    t.early = undefined;
    if (early?.id === id) { codexTurnEnded(t, early.completed); return; }
    if (t.stop) { interrupt(t); return; }
    for (const p of pending) if (!p.steered) steer(t, p);
  };

  function startCodexTurn(t: Turn, text: string) {
    t.turnId = undefined;
    t.early = undefined;
    t.lastCompleted = undefined;
    client.request<unknown>('turn/start', { threadId, input: textInput(text) }, RPC_TIMEOUT_MS).then(
      (res) => {
        if (current !== t || t.turnId !== undefined) return; // done, or the id came with turn/started
        const id = isObj(res) && isObj(res.turn) ? str(res.turn.id) : undefined;
        if (id === undefined) finish(t, outcomeOf(t, { error: 'turn/start returned no turn id' }));
        else turnKnown(t, id);
      },
      (err: unknown) => { if (current === t) finish(t, outcomeOf(t, { error: `turn/start failed: ${message(err)}` })); },
    );
  }

  const onNotification = (method: string, params: unknown) => {
    const p = isObj(params) ? params : {};
    if (threadId !== undefined && typeof p.threadId === 'string' && p.threadId !== threadId) return;
    const events = mapper.map(method, params);
    for (const e of events) emit(e);
    const t = current;
    if (!t) return;
    if (method === 'item/started' || method === 'item/completed') {
      // An interjection is taken in once a userMessage item echoes its clientUserMessageId as clientId.
      const item = isObj(p.item) ? p.item : undefined;
      const clientId = item?.type === 'userMessage' ? str(item.clientId) : undefined;
      if (clientId !== undefined) pending = pending.filter((x) => x.id !== clientId);
    } else if (method === 'turn/started') {
      const id = isObj(p.turn) ? str(p.turn.id) : undefined;
      if (id !== undefined && t.turnId === undefined) turnKnown(t, id);
    } else if (method === 'turn/completed') {
      const id = isObj(p.turn) ? str(p.turn.id) : undefined;
      if (id === undefined) return;
      const completed = events.find((e): e is TurnCompleted => e.kind === 'turn_completed');
      if (t.turnId === undefined) t.early = { id, completed };
      else if (id === t.turnId) codexTurnEnded(t, completed);
    }
  };

  const askApproval = async (ask: ApprovalAsk): Promise<Decision> => {
    const approve = o.approve;
    if (!approve) return { decision: 'decline' }; // headless (D4): never ask
    const t = current;
    if (!t || t.stop) return { decision: 'cancel' };
    const ac = new AbortController();
    t.approvals.add(ac);
    const answer = await Promise.race([
      Promise.resolve().then(() => approve(ask, ac.signal)).then((v) => v === true, () => false),
      new Promise<'aborted'>((resolve) => ac.signal.addEventListener('abort', () => resolve('aborted'), { once: true })),
    ]);
    t.approvals.delete(ac);
    if (answer === 'aborted' || ac.signal.aborted) return { decision: 'cancel' };
    return { decision: answer ? 'accept' : 'decline' };
  };

  const onServerRequest = (method: string, params: unknown): Promise<unknown> => {
    const p = isObj(params) ? params : {};
    const reason = str(p.reason) ? ` — ${str(p.reason)}` : '';
    switch (method) {
      case 'item/commandExecution/requestApproval':
        return askApproval({ kind: 'command', detail: `Codex command: \`${str(p.command) ?? ''}\` in ${str(p.cwd) ?? o.cwd}${reason}` });
      case 'item/fileChange/requestApproval': {
        const root = str(p.grantRoot) ? ` under ${str(p.grantRoot)}` : '';
        return askApproval({ kind: 'file_change', detail: `Codex file changes${root}${reason}` });
      }
      case 'item/permissions/requestApproval': return Promise.resolve({ permissions: {}, scope: 'turn' });
      case 'item/tool/requestUserInput': return Promise.resolve({ answers: {} });
      case 'mcpServer/elicitation/request': return Promise.resolve({ action: 'decline', content: null });
      // Credential refresh, attestation, dynamic tool calls, legacy approvals and anything new: never handled.
      default: return Promise.reject(new RpcError(NOT_SUPPORTED, 'not supported by Trellis'));
    }
  };

  const client = new AppServerClient((line) => {
    if (proc.writeLine(line)) return true;
    throw new Error('codex app-server is not running');
  }, { onNotification, onServerRequest });

  const onLine = (line: string) => {
    if (!client.handleLine(line)) emit({ kind: 'raw_unparsed', line });
  };

  const spec = o.spec ?? buildCodexAppServerCommand(o.req, o.ctx);
  const proc = startSessionProcess(spec, { cwd: o.cwd, onLine });
  void proc.exited.then((e) => {
    exit = e;
    client.failAll(exitText(e));
    const t = current;
    if (t) finish(t, outcomeOf(t, { exitCode: e.code, ended: e }));
  });

  const open = async (): Promise<void> => {
    await client.request('initialize', { clientInfo: { name: 'trellis', title: 'Trellis', version: kernelVersion() } },
      APP_SERVER_INIT_TIMEOUT_MS); // the result is not kept (see the header)
    client.notify('initialized');
    const policy = codexThreadPolicy(o.req.autonomy, o.approve !== undefined);
    const params: Obj = { cwd: o.cwd, sandbox: policy.sandbox, approvalPolicy: policy.approvalPolicy };
    if (o.req.model) params.model = o.req.model;
    const resume = o.req.resumeSessionId;
    const method = resume !== undefined ? 'thread/resume' : 'thread/start';
    const res = await client.request<unknown>(method, resume !== undefined ? { threadId: resume, ...params } : params,
      THREAD_OPEN_TIMEOUT_MS);
    const id = isObj(res) && isObj(res.thread) ? str(res.thread.id) : undefined;
    if (id === undefined) throw new Error(`${method} returned no thread id`);
    threadId = id;
    const model = isObj(res) ? str(res.model) : undefined;
    emit({ kind: 'session_started', sessionId: id, ...(model !== undefined ? { model } : {}) });
  };

  const abandon = (): Promise<ProcExit> => {
    closed = true;
    client.failAll('session not opened');
    return proc.close(START_FAIL_GRACE_MS);
  };

  const session: AgentSession = {
    get sessionId() { return threadId; },
    get alive() { return !closed && !killed && exit === undefined && proc.alive; },

    turn(prompt: string, opts: { timeoutMs: number; signal: AbortSignal }): Promise<TurnOutcome> {
      if (current) return Promise.resolve(failed('a turn is already in flight'));
      if (closed) return Promise.resolve(failed('session closed'));
      // A dead (or killed, still exiting) process: fail with how it ended.
      if (exit || killed || !proc.alive) return proc.exited.then((e) => failed(exitText(e), e.code));
      if (opts.signal.aborted) return Promise.resolve({ ...failed('canceled'), canceled: true });
      let resolve!: (o: TurnOutcome) => void;
      const done = new Promise<TurnOutcome>((r) => { resolve = r; });
      const t: Turn = { resolve, done, timeoutMs: opts.timeoutMs, signal: opts.signal, onAbort: () => stop(t, 'canceled'),
        approvals: new Set() };
      current = t;
      t.timer = setTimeout(() => stop(t, 'timedOut'), opts.timeoutMs);
      opts.signal.addEventListener('abort', t.onAbort, { once: true });
      startCodexTurn(t, prompt);
      return done;
    },

    interject(text: string) {
      const t = current;
      if (!t || t.stop || closed || killed || exit || !proc.alive) return 'no_turn';
      const p: Pending = { id: randomUUID(), text, steered: false };
      pending.push(p);
      if (t.turnId !== undefined) steer(t, p); // otherwise once the turn id is known
      return 'sent';
    },

    close(): Promise<void> {
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        const t = current;
        if (t) { stop(t, 'canceled'); await t.done; }
        await proc.close();
        client.failAll('session closed');
      })().catch(() => undefined);
      return closing;
    },
  };

  return { session, open, abandon };
}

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
//   item ends with status "declined", and "cancel" also interrupts the turn (0.172.0 schema). Per the same schema (not
//   seen live) a command approval's `command` may be null, and one for network access carries
//   `networkApprovalContext {host, protocol}`; the user's permission card names what is asked either way.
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
// The turn lifecycle (timeout, abort, interrupt grace and kill, process exit, close) is shared with the Claude session in
// ../turnLifecycle.ts; this file supplies the handshake, starting and steering turns, the interrupt and the approvals.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Autonomy } from '../../core/types.js';
import type { ProcExit } from '../../proc/sessionProcess.js';
import { SessionStartError, type AgentSession, type ApprovalAsk, type SessionOpen } from '../session.js';
import { exitText, TurnLifecycle, type TurnBase, type TurnCompleted } from '../turnLifecycle.js';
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
type Decision = { decision: 'accept' | 'decline' | 'cancel' };
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const textInput = (text: string) => [{ type: 'text', text, text_elements: [] }];

/**
 * D4: what an `item/commandExecution/requestApproval` asks, as the user's permission card shows it. Its `command` may be
 * null (never shown as an empty command), and a network access request names the host and protocol it wants.
 */
function commandApprovalDetail(p: Obj, cwd: string): string {
  const raw = str(p.command);
  const command = raw !== undefined && raw.trim() !== '' ? raw : undefined;
  const tail = ` in ${str(p.cwd) ?? cwd}${str(p.reason) ? ` — ${str(p.reason)}` : ''}`;
  const net = isObj(p.networkApprovalContext) ? p.networkApprovalContext : undefined;
  if (net) {
    const host = str(net.host) ?? 'an unnamed host';
    const target = str(net.protocol) ? `${str(net.protocol)}://${host}` : host;
    return `Codex network access: ${target}${command ? ` (command: \`${command}\`)` : ''}${tail}`;
  }
  return command ? `Codex command: \`${command}\`${tail}` : `Codex request (command)${tail}`;
}

/** D4: interactive edit nodes ask before leaving the sandbox; headless runs, read-only and full nodes never ask. */
export function codexThreadPolicy(autonomy: Autonomy, interactive: boolean):
  { sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'; approvalPolicy: 'on-request' | 'never' } {
  if (autonomy === 'read') return { sandbox: 'read-only', approvalPolicy: 'never' };
  if (autonomy === 'full') return { sandbox: 'danger-full-access', approvalPolicy: 'never' };
  return { sandbox: 'workspace-write', approvalPolicy: interactive ? 'on-request' : 'never' };
}

let version: string | undefined;
/** The kernel's package version for clientInfo; package.json is three levels up from both src/ and dist/. */
export function kernelVersion(): string {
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

/** An interjected text the running turn has not taken in yet; `kernel`: the kernel's own text (never undelivered, never a follow-up). */
interface Pending { id: string; text: string; steered: boolean; kernel: boolean }

interface Turn extends TurnBase {
  /** The Codex turn running now; undefined while its turn/start is unanswered. */
  turnId?: string;
  /**
   * Interjections moved into a follow-up turn whose turn/start is not answered yet (M4): they count as delivered only
   * once that turn's id is known, and are reported undelivered if it never starts (refused, or the app-server exits).
   */
  followUp?: Pending[];
  /** A turn/completed that arrived before we knew the id of our turn. */
  early?: { id: string; completed?: TurnCompleted };
  /** Approval questions put to the user and not answered yet; aborted when the turn stops or ends. */
  approvals: Set<AbortController>;
}

function createCodexSession(o: SessionOpen) {
  const mapper = new CodexEventMapper();
  let threadId: string | undefined;
  let pending: Pending[] = [];

  const sendInterrupt = (t: Turn) => {
    // A refused interrupt (the turn may have just ended) needs nothing more: the grace timer kills the process if the
    // turn does not complete in time.
    client.request('turn/interrupt', { threadId, turnId: t.turnId }, RPC_TIMEOUT_MS).catch(() => undefined);
  };

  const steer = (t: Turn, p: Pending) => {
    p.steered = true;
    client.request('turn/steer', {
      threadId, expectedTurnId: t.turnId, input: textInput(p.text), clientUserMessageId: p.id,
    }, RPC_TIMEOUT_MS).catch(() => undefined); // refused (e.g. the turn just ended): it stays pending → follow-up turn
  };

  /**
   * A Codex turn of `t` ended: finish `t`, or start a follow-up turn with the user's interjections it did not take in.
   * The kernel's texts it did not take in are dropped: they never start or join a follow-up turn.
   */
  const codexTurnEnded = (t: Turn, completed: TurnCompleted | undefined) => {
    t.lastCompleted = completed;
    const user = pending.filter((p) => !p.kernel);
    if (!t.stop && user.length > 0) {
      const text = user.map((p) => p.text).join('\n\n');
      t.followUp = user;
      pending = [];
      startCodexTurn(t, text);
      return;
    }
    life.finish(t, life.outcomeOf(t));
  };

  const turnKnown = (t: Turn, id: string) => {
    t.turnId = id;
    t.followUp = undefined; // the follow-up turn started with them
    const early = t.early;
    t.early = undefined;
    if (early?.id === id) { codexTurnEnded(t, early.completed); return; }
    if (t.stop) { sendInterrupt(t); return; }
    for (const p of pending) if (!p.steered) steer(t, p);
  };

  function startCodexTurn(t: Turn, text: string) {
    t.turnId = undefined;
    t.early = undefined;
    t.lastCompleted = undefined;
    client.request<unknown>('turn/start', { threadId, input: textInput(text), ...(o.req.effort ? { effort: o.req.effort } : {}) }, RPC_TIMEOUT_MS).then(
      (res) => {
        if (life.current !== t || t.turnId !== undefined) return; // done, or the id came with turn/started
        const id = isObj(res) && isObj(res.turn) ? str(res.turn.id) : undefined;
        if (id === undefined) life.finish(t, life.outcomeOf(t, { error: 'turn/start returned no turn id' }));
        else turnKnown(t, id);
      },
      (err: unknown) => { if (life.current === t) life.finish(t, life.outcomeOf(t, { error: `turn/start failed: ${message(err)}` })); },
    );
  }

  const onNotification = (method: string, params: unknown) => {
    const p = isObj(params) ? params : {};
    if (threadId !== undefined && typeof p.threadId === 'string' && p.threadId !== threadId) return;
    const events = mapper.map(method, params);
    for (const e of events) life.emit(e);
    const t = life.current;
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
    const t = life.current;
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
    switch (method) {
      case 'item/commandExecution/requestApproval':
        return askApproval({ kind: 'command', detail: commandApprovalDetail(p, o.cwd) });
      case 'item/fileChange/requestApproval': {
        const root = str(p.grantRoot) ? ` under ${str(p.grantRoot)}` : '';
        const reason = str(p.reason) ? ` — ${str(p.reason)}` : '';
        return askApproval({ kind: 'file_change', detail: `Codex file changes${root}${reason}` });
      }
      case 'item/permissions/requestApproval': return Promise.resolve({ permissions: {}, scope: 'turn' });
      case 'item/tool/requestUserInput': return Promise.resolve({ answers: {} });
      case 'mcpServer/elicitation/request': return Promise.resolve({ action: 'decline', content: null });
      // Credential refresh, attestation, dynamic tool calls, legacy approvals and anything new: never handled.
      default: return Promise.reject(new RpcError(NOT_SUPPORTED, 'not supported by Trellis'));
    }
  };

  const onLine = (line: string) => {
    if (!client.handleLine(line)) life.emit({ kind: 'raw_unparsed', line });
  };

  const life: TurnLifecycle<Turn> = new TurnLifecycle<Turn>(
    o.spec ?? buildCodexAppServerCommand(o.req, o.ctx),
    { cwd: o.cwd, onLine, onEvent: o.onEvent },
    {
      sessionId: () => threadId,
      newTurn: () => ({ approvals: new Set<AbortController>() }),
      start: (t, prompt) => startCodexTurn(t, prompt),
      // turn/interrupt goes out now, or once turn/start answers; a pending approval is answered `cancel`.
      interrupt: (t) => {
        if (t.turnId !== undefined) sendInterrupt(t);
        for (const ac of t.approvals) ac.abort();
        return true;
      },
      // Interjections are left pending at the end only when the turn was stopped or failed (otherwise they start a
      // follow-up turn): they never reached the model and are reported back, in the order sent. So are those moved into
      // a follow-up turn that never started (they were sent before the ones still pending). The kernel's texts are not.
      undelivered: (t) => [...(t.followUp ?? []), ...pending].filter((p) => !p.kernel).map((p) => p.text),
      onFinish: (t) => {
        for (const ac of t.approvals) ac.abort();
        t.approvals.clear();
        t.followUp = undefined;
        pending = []; // reported as undelivered just before
      },
      onExit: (e) => client.failAll(exitText(e)),
    },
  );

  const client = new AppServerClient((line) => {
    if (life.proc.writeLine(line)) return true;
    throw new Error('codex app-server is not running');
  }, { onNotification, onServerRequest });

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
    life.emit({ kind: 'session_started', sessionId: id, ...(model !== undefined ? { model } : {}) });
  };

  const abandon = (): Promise<ProcExit> => {
    client.failAll('session not opened');
    return life.abandon(START_FAIL_GRACE_MS);
  };

  const session: AgentSession = {
    get sessionId() { return threadId; },
    get alive() { return life.alive; },
    turn: (prompt, opts) => life.turn(prompt, opts),
    interject(text: string, opts?: { kernel?: boolean }) {
      const t = life.interjectable();
      if (!t) return 'no_turn';
      const p: Pending = { id: randomUUID(), text, steered: false, kernel: opts?.kernel === true };
      pending.push(p);
      if (t.turnId !== undefined) steer(t, p); // otherwise once the turn id is known
      return 'sent';
    },
    close: () => life.close(),
  };

  return { session, open, abandon };
}

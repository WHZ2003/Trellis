// One-shot read-only fork of a Codex thread (Plan 5, verified live 2026-12-03 on codex-cli 0.172.0): a fresh `codex app-server`,
// `initialize` (the result is dropped unread: it names the Codex home) + `initialized`, then
// `thread/fork {threadId, ephemeral:true, excludeTurns:true, cwd, sandbox:"read-only", approvalPolicy:"never"}` (`ephemeral` alone
// is refused: it needs `excludeTurns:true`), which returns {thread:{id}} of the copy; `turn/start` on that id runs the question.
// The original thread is not affected. The process always ends with the fork.
import type { AgentEvent } from '../../core/types.js';
import { startSessionProcess, type ProcExit } from '../../proc/sessionProcess.js';
import { failedFork, type ForkRequest, type ForkResult } from '../fork.js';
import { AppServerClient } from './appServer.js';
import { CodexEventMapper } from './appServerEvents.js';
import { buildCodexAppServerCommand } from './command.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const INIT_TIMEOUT_MS = 30_000;
const CLOSE_GRACE_MS = 2_000;

const exitText = (e: ProcExit): string =>
  e.spawnError ?? (e.stderrTail !== '' ? `codex app-server exited: ${e.stderrTail}` : `codex app-server exited (code ${String(e.code)})`);

export async function forkCodexTurn(r: ForkRequest, o?: { command?: { file: string; args: string[] } }): Promise<ForkResult> {
  if (r.signal?.aborted) return failedFork('canceled');
  const built = buildCodexAppServerCommand({ autonomy: 'read', noSubagents: true }, {});
  const spec = o?.command ? { ...built, ...o.command } : built;
  const mapper = new CodexEventMapper();
  const texts: string[] = [];
  let usage = { inputTokens: 0, outputTokens: 0 };
  let completed: Extract<AgentEvent, { kind: 'turn_completed' }> | undefined;
  let lastError: string | undefined;
  let forkId: string | undefined;
  let turnId: string | undefined;
  let stopping = false;
  let settle!: (res: ForkResult) => void;
  const result = new Promise<ForkResult>((resolve) => { settle = resolve; });
  let turnDone!: () => void;
  const turnFinished = new Promise<void>((resolve) => { turnDone = resolve; });

  const onNotification = (method: string, params: unknown): void => {
    const p = isObj(params) ? params : {};
    if (forkId === undefined || (str(p.threadId) ?? forkId) !== forkId) return; // only the fork's thread
    if (method === 'turn/started' && isObj(p.turn)) turnId = str(p.turn.id) ?? turnId;
    for (const e of mapper.map(method, params)) {
      if (e.kind === 'assistant_text') texts.push(e.text);
      else if (e.kind === 'usage') usage = { inputTokens: e.inputTokens, outputTokens: e.outputTokens };
      else if (e.kind === 'notice' && e.level === 'error') lastError = e.message;
      else if (e.kind === 'turn_completed') completed = e;
    }
    if (method === 'turn/completed') turnDone();
  };
  // Approvals and anything else the server asks of us: decline.
  const onServerRequest = (): Promise<unknown> => Promise.resolve({ decision: 'decline' });

  const proc = startSessionProcess(spec, { cwd: r.cwd, onLine: (line) => { client.handleLine(line); } });
  const client = new AppServerClient((line) => {
    if (proc.writeLine(line)) return true;
    throw new Error('codex app-server is not running');
  }, { onNotification, onServerRequest });

  void proc.exited.then((e) => { client.failAll(exitText(e)); if (!stopping) settle(failedFork(exitText(e))); });

  const stop = (reason: string): void => {
    if (stopping) return;
    stopping = true;
    if (forkId !== undefined && turnId !== undefined) {
      client.request('turn/interrupt', { threadId: forkId, turnId }, CLOSE_GRACE_MS).catch(() => undefined);
    }
    settle(failedFork(reason)); // the process is ended below, before forkCodexTurn returns
  };
  const timer = setTimeout(() => stop(`timed out after ${r.timeoutMs}ms`), r.timeoutMs);
  const onAbort = (): void => stop('canceled');
  r.signal?.addEventListener('abort', onAbort, { once: true });

  const flow = async (): Promise<ForkResult> => {
    const t = Math.max(1000, r.timeoutMs);
    await client.request('initialize', { clientInfo: { name: 'trellis', title: 'Trellis', version: '0.0.0' } },
      Math.min(t, INIT_TIMEOUT_MS)); // the result is not kept (it names the Codex home)
    client.notify('initialized');
    const params: Obj = { threadId: r.sessionId, ephemeral: true, excludeTurns: true, cwd: r.cwd, sandbox: 'read-only',
      approvalPolicy: 'never' };
    if (r.model) params.model = r.model;
    const res = await client.request<unknown>('thread/fork', params, t);
    const id = isObj(res) && isObj(res.thread) ? str(res.thread.id) : undefined;
    if (id === undefined) throw new Error('thread/fork returned no thread id');
    forkId = id;
    const started = await client.request<unknown>('turn/start',
      { threadId: id, input: [{ type: 'text', text: r.prompt, text_elements: [] }] }, t);
    if (isObj(started) && isObj(started.turn)) turnId = str(started.turn.id) ?? turnId;
    await turnFinished;
    const done = completed;
    if (done !== undefined && !done.ok) {
      return { ...failedFork(done.error ?? lastError ?? 'the fork turn failed'), inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
    }
    return { ok: true, text: texts.join('\n\n'), costUsd: null, ...usage };
  };
  flow().then(settle, (e: unknown) => settle(failedFork(errText(e))));

  try {
    return await result;
  } finally {
    clearTimeout(timer);
    r.signal?.removeEventListener('abort', onAbort);
    stopping = true;
    await proc.close(CLOSE_GRACE_MS);
  }
}

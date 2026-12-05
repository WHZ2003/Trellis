// Per-node session pool (Plan 3b, D1/D2/D3): keeps one persistent CLI session per graph node and implements the graph's
// TurnExecutor on top of it. A node whose session cannot start runs one process per turn from then on (the fallback).
import { openClaudeSession } from '../adapters/claude/session.js';
import { openCodexSession } from '../adapters/codex/session.js';
import { SessionStartError, type AgentSession, type InterjectResult, type SessionOpen } from '../adapters/session.js';
import type { AgentEvent, TurnOutcome, TurnRequest, Vendor } from '../core/types.js';
import type { Db } from '../store/db.js';
import { createCliExecutor, persistEvent, turnRequestFor, type TurnExecutor, type TurnInput } from './nodeRunner.js';

/** An idle session (no turn in flight) is closed after this long; the next turn reopens it with resume (D2). */
export const SESSION_IDLE_MS = 5 * 60_000;
/**
 * At most this many live sessions stay idle (F3); when a turn ends with more, the least recently used idle ones are
 * closed at once (reopened with resume when their node continues). Sessions with a turn in flight are never closed.
 */
export const SESSION_MAX_IDLE = 4;

/**
 * `busy` counts turns in flight; the idle timer only runs at zero. `spawn` is the fingerprint of the request the
 * session was started with (see `spawnKey`). `lastUsed` orders the sessions by when their last turn ended.
 */
interface Entry {
  session: AgentSession; vendor: Vendor; busy: number; spawn: string; lastUsed: number; timer?: NodeJS.Timeout;
  /** The `onEvent` of the turn in flight; the session's events go there after they are persisted. */
  turnEvent?: (e: AgentEvent) => void;
}

function defaultOpen(vendor: Vendor, o: SessionOpen): Promise<AgentSession> {
  return vendor === 'codex' ? openCodexSession(o) : openClaudeSession(o);
}

/**
 * What a session's process was started with and cannot change while it lives (F1): the kernel MCP endpoint (a node
 * gets a new URL each time its run starts; the old one is unregistered when the run ends), autonomy, model, allowed
 * commands, sub-agents, the permission tool, the MCP tool timeout, and whether vendor approvals go to the user (the
 * Codex thread's approval policy). A run whose fingerprint differs gets a new session, resumed from the node's.
 */
function spawnKey(req: Omit<TurnRequest, 'prompt'>, interactive: boolean): string {
  return JSON.stringify([req.mcp?.name ?? null, req.mcp?.url ?? null, req.autonomy, req.model ?? null, req.effort ?? null, req.allowCommands ?? [],
    req.noSubagents ?? false, req.permissionTool ?? null, req.toolTimeoutMs ?? null, interactive,
    req.hookUrl ?? null, req.systemPromptFile ?? null]);
}

export function createSessionExecutor(deps: {
  db: Db;
  onEvent?: (nodeId: string, e: AgentEvent) => void;
  openSession?: (vendor: Vendor, o: SessionOpen) => Promise<AgentSession>;
  fallback?: TurnExecutor;
  idleMs?: number;
  maxIdle?: number;
}): Required<TurnExecutor> {
  const { db } = deps;
  const open = deps.openSession ?? defaultOpen;
  const fallback = deps.fallback ?? createCliExecutor({ db, ...(deps.onEvent ? { onEvent: deps.onEvent } : {}) });
  const idleMs = deps.idleMs ?? SESSION_IDLE_MS;
  const maxIdle = Math.max(0, deps.maxIdle ?? SESSION_MAX_IDLE);
  const pool = new Map<string, Entry>();
  /** Counts turn ends, for `Entry.lastUsed`. */
  let clock = 0;
  /** Nodes whose persistent session could not start: one process per turn for the rest of the run. */
  const perTurn = new Set<string>();
  /** Per node: interjections that stopped or failed turns never took in, in send order, until takeUndelivered. */
  const undelivered = new Map<string, string[]>();
  const emit = (nodeId: string, e: AgentEvent): void => persistEvent(db, nodeId, e, deps.onEvent);

  // Opening and closing a node's session are serialized per node, so at most one live session per node exists at any
  // time: an open waits for a pending close (no two processes on one conversation), a second open finds the first's
  // entry, and a release queued behind a pending open closes what that open produced.
  const tails = new Map<string, Promise<unknown>>();
  function serial<T>(nodeId: string, fn: () => Promise<T>): Promise<T> {
    const run = (tails.get(nodeId) ?? Promise.resolve()).then(fn);
    const tail = run.catch(() => undefined);
    tails.set(nodeId, tail);
    void tail.then(() => { if (tails.get(nodeId) === tail) tails.delete(nodeId); });
    return run;
  }

  const clearTimer = (entry: Entry): void => {
    if (entry.timer) { clearTimeout(entry.timer); delete entry.timer; }
  };
  const safeClose = async (session: AgentSession): Promise<void> => {
    try { await session.close(); } catch { /* close never rejects; belt and braces */ }
  };
  /** Removes the node's entry from the pool and closes it; call inside `serial`. */
  async function closeEntry(nodeId: string, entry: Entry): Promise<void> {
    if (pool.get(nodeId) === entry) pool.delete(nodeId);
    clearTimer(entry);
    await safeClose(entry.session);
  }

  /**
   * Returns the node's live session with a turn registered on it (so it is not idle-closed), opening one if needed. A
   * live session started with a different request (`spawnKey`, F1) is closed first and reopened with resume.
   */
  function acquire(input: TurnInput): Promise<Entry> {
    const { node } = input;
    return serial(node.id, async () => {
      const req = turnRequestFor(input);
      const spawn = spawnKey(req, input.approve !== undefined);
      const existing = pool.get(node.id);
      if (existing) {
        if (existing.session.alive && existing.spawn === spawn) { clearTimer(existing); existing.busy++; return existing; }
        await closeEntry(node.id, existing);
      }
      // The session path intentionally resumes from the node's stored session id: callers only pass `resume: false`
      // when the node has none (orchestrator, stepIn, runNodeUntilGate), so ignoring `input.resume` is safe.
      delete req.resumeSessionId;
      if (node.sessionId) req.resumeSessionId = node.sessionId;
      let entryRef: Entry | undefined;
      const o: SessionOpen = {
        req, ctx: {}, cwd: node.cwd,
        onEvent: (e) => {
          emit(node.id, e);
          try { entryRef?.turnEvent?.(e); } catch { /* a faulty consumer must not break the session */ }
        },
      };
      if (input.approve) o.approve = input.approve;
      const vendor = node.vendor as Vendor;
      const entry: Entry = { session: await open(vendor, o), vendor, busy: 1, spawn, lastUsed: clock };
      entryRef = entry;
      pool.set(node.id, entry);
      return entry;
    });
  }

  /** Closes the node's session through its serial chain if it is still `entry` and idle by then; never rejects. */
  function closeIfIdle(nodeId: string, entry: Entry): void {
    void serial(nodeId, async () => {
      if (pool.get(nodeId) === entry && entry.busy === 0) await closeEntry(nodeId, entry);
    }).catch(() => undefined);
  }

  /**
   * F3: keeps at most `maxIdle` live sessions idle by closing the least recently used of the others now. A session whose
   * close is already queued still counts until it is gone: picked again, nothing more happens; if a release is pending
   * for a newer one, one session more than needed may close early (it reopens with resume).
   */
  function capIdle(): void {
    const idle = [...pool].filter(([, e]) => e.busy === 0 && e.session.alive).sort(([, x], [, y]) => x.lastUsed - y.lastUsed);
    for (const [nodeId, entry] of idle.slice(0, Math.max(0, idle.length - maxIdle))) {
      clearTimer(entry);
      closeIfIdle(nodeId, entry);
    }
  }

  function turnDone(nodeId: string, entry: Entry): void {
    entry.busy--;
    if (entry.busy > 0 || pool.get(nodeId) !== entry) return;
    entry.lastUsed = ++clock;
    clearTimer(entry);
    entry.timer = setTimeout(() => {
      delete entry.timer;
      closeIfIdle(nodeId, entry);
    }, idleMs);
    entry.timer.unref?.();
    capIdle();
  }

  return {
    async run(input: TurnInput): Promise<TurnOutcome> {
      const { node } = input;
      if (perTurn.has(node.id)) return fallback.run(input);
      try {
        let entry: Entry;
        try {
          entry = await acquire(input);
        } catch (err) {
          if (!(err instanceof SessionStartError)) throw err;
          perTurn.add(node.id);
          emit(node.id, {
            kind: 'notice', level: 'warning',
            message: `persistent session could not start (${err.message}); this node runs one process per turn from now on`,
          });
          return await fallback.run(input);
        }
        try {
          if (input.onEvent) entry.turnEvent = input.onEvent; else delete entry.turnEvent;
          const prompt: AgentEvent = { kind: 'prompt', text: input.prompt };
          emit(node.id, prompt);
          try { entry.turnEvent?.(prompt); } catch { /* a faulty consumer must not break the turn */ }
          const outcome = await entry.session.turn(input.prompt, { timeoutMs: input.timeoutMs, signal: input.signal });
          if (outcome.undelivered?.length) undelivered.set(node.id, [...(undelivered.get(node.id) ?? []), ...outcome.undelivered]);
          return outcome;
        } finally {
          if (entry.turnEvent === input.onEvent) delete entry.turnEvent;
          turnDone(node.id, entry);
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err), exitCode: null, timedOut: false, canceled: false };
      }
    },

    interject(nodeId: string, text: string): InterjectResult {
      const entry = pool.get(nodeId);
      if (!entry || perTurn.has(nodeId) || !entry.session.alive) return 'no_turn';
      let sent: InterjectResult;
      try { sent = entry.session.interject(text); } catch { return 'no_turn'; }
      if (sent !== 'sent') return 'no_turn';
      const note: AgentEvent = { kind: 'prompt', text, interjected: true };
      emit(nodeId, note);
      try { entry.turnEvent?.(note); } catch { /* a faulty consumer must not break the turn */ }
      return 'sent';
    },

    // Only a Codex session takes the kernel's text mid-turn (Claude nodes get shared memory through their hooks). Unlike
    // interject, nothing is persisted here (the memory service records its own memory_injected event) and a text the
    // turn never took in is dropped by the session, never kept as undelivered.
    steer(nodeId: string, text: string): InterjectResult {
      const entry = pool.get(nodeId);
      if (!entry || entry.vendor !== 'codex' || entry.busy === 0 || perTurn.has(nodeId) || !entry.session.alive) return 'no_turn';
      try {
        return entry.session.interject(text, { kernel: true }) === 'sent' ? 'sent' : 'no_turn';
      } catch {
        return 'no_turn';
      }
    },

    takeUndelivered(nodeId: string): string[] {
      const texts = undelivered.get(nodeId) ?? [];
      undelivered.delete(nodeId);
      return texts;
    },

    async release(nodeId: string): Promise<void> {
      try {
        await serial(nodeId, async () => {
          const entry = pool.get(nodeId);
          if (entry) await closeEntry(nodeId, entry);
        });
      } catch { /* never rejects */ }
    },
  };
}

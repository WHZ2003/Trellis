// Per-node session pool (Plan 3b, D1/D2/D3): keeps one persistent CLI session per graph node and implements the graph's
// TurnExecutor on top of it. A node whose session cannot start runs one process per turn from then on (the fallback).
import { openClaudeSession } from '../adapters/claude/session.js';
import { openCodexSession } from '../adapters/codex/session.js';
import { SessionStartError, type AgentSession, type InterjectResult, type SessionOpen } from '../adapters/session.js';
import type { AgentEvent, TurnOutcome, Vendor } from '../core/types.js';
import type { Db } from '../store/db.js';
import { createCliExecutor, persistEvent, turnRequestFor, type TurnExecutor, type TurnInput } from './nodeRunner.js';

/** An idle session (no turn in flight) is closed after this long; the next turn reopens it with resume (D2). */
export const SESSION_IDLE_MS = 5 * 60_000;

interface Entry { session: AgentSession; timer?: NodeJS.Timeout }

function defaultOpen(vendor: Vendor, o: SessionOpen): Promise<AgentSession> {
  return vendor === 'codex' ? openCodexSession(o) : openClaudeSession(o);
}

export function createSessionExecutor(deps: {
  db: Db;
  onEvent?: (nodeId: string, e: AgentEvent) => void;
  openSession?: (vendor: Vendor, o: SessionOpen) => Promise<AgentSession>;
  fallback?: TurnExecutor;
  idleMs?: number;
}): Required<TurnExecutor> {
  const { db } = deps;
  const open = deps.openSession ?? defaultOpen;
  const fallback = deps.fallback ?? createCliExecutor({ db, ...(deps.onEvent ? { onEvent: deps.onEvent } : {}) });
  const idleMs = deps.idleMs ?? SESSION_IDLE_MS;
  const pool = new Map<string, Entry>();
  /** Nodes whose persistent session could not start: one process per turn for the rest of the run. */
  const perTurn = new Set<string>();
  const emit = (nodeId: string, e: AgentEvent): void => persistEvent(db, nodeId, e, deps.onEvent);

  const clearTimer = (entry: Entry): void => {
    if (entry.timer) { clearTimeout(entry.timer); delete entry.timer; }
  };
  const safeClose = async (session: AgentSession): Promise<void> => {
    try { await session.close(); } catch { /* close never rejects; belt and braces */ }
  };

  async function sessionFor(input: TurnInput): Promise<AgentSession> {
    const { node } = input;
    const existing = pool.get(node.id);
    if (existing) {
      clearTimer(existing);
      if (existing.session.alive) return existing.session;
      pool.delete(node.id);
      await safeClose(existing.session);
    }
    const req = turnRequestFor(input);
    delete req.resumeSessionId;
    if (node.sessionId) req.resumeSessionId = node.sessionId;
    const o: SessionOpen = { req, ctx: {}, cwd: node.cwd, onEvent: (e) => emit(node.id, e) };
    if (input.approve) o.approve = input.approve;
    const session = await open(node.vendor as Vendor, o);
    pool.set(node.id, { session });
    return session;
  }

  function startIdle(nodeId: string, entry: Entry): void {
    clearTimer(entry);
    entry.timer = setTimeout(() => {
      delete entry.timer;
      if (pool.get(nodeId) === entry) pool.delete(nodeId);
      void safeClose(entry.session);
    }, idleMs);
    entry.timer.unref?.();
  }

  return {
    async run(input: TurnInput): Promise<TurnOutcome> {
      const { node } = input;
      if (perTurn.has(node.id)) return fallback.run(input);
      try {
        let session: AgentSession;
        try {
          session = await sessionFor(input);
        } catch (err) {
          if (!(err instanceof SessionStartError)) throw err;
          perTurn.add(node.id);
          emit(node.id, {
            kind: 'notice', level: 'warning',
            message: `persistent session could not start (${err.message}); this node runs one process per turn from now on`,
          });
          return await fallback.run(input);
        }
        emit(node.id, { kind: 'prompt', text: input.prompt });
        try {
          return await session.turn(input.prompt, { timeoutMs: input.timeoutMs, signal: input.signal });
        } finally {
          const entry = pool.get(node.id);
          if (entry && entry.session === session) startIdle(node.id, entry);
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
      emit(nodeId, { kind: 'prompt', text, interjected: true });
      return 'sent';
    },

    async release(nodeId: string): Promise<void> {
      const entry = pool.get(nodeId);
      if (!entry) return;
      pool.delete(nodeId);
      clearTimer(entry);
      await safeClose(entry.session);
    },
  };
}

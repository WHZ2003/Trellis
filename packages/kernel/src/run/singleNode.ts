import type { Db } from '../store/db.js';
import type { AgentAdapter, AgentEvent, Autonomy, NodeMetrics, RunMode, TurnOutcome } from '../core/types.js';
import { appendEvent, createNode, createTask, listEvents, setNodeSession, setTaskStatus, transitionNode } from '../store/repo.js';
import { runTurn } from '../proc/runTurn.js';
import { computeNodeMetrics } from './metrics.js';

export interface SingleRunInput {
  db: Db; adapter: AgentAdapter; repoPath: string; taskTitle: string; taskText: string; mode: RunMode;
  model?: string; autonomy: Autonomy; configDir?: string; extraEnv?: Record<string, string | undefined>;
  timeoutMs: number; signal?: AbortSignal; onEvent?: (e: AgentEvent) => void;
}
export interface SingleRunResult { taskId: string; nodeId: string; status: 'done' | 'failed' | 'canceled';
  metrics: NodeMetrics; finalText?: string; error?: string }

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function runSingleNode(input: SingleRunInput): Promise<SingleRunResult> {
  const { db, adapter } = input;
  const task = createTask(db, { title: input.taskTitle, description: input.taskText, repoPath: input.repoPath, mode: input.mode });
  const node = createNode(db, { taskId: task.id, parentId: null, role: 'general-engineer', vendor: adapter.vendor,
    model: input.model ?? null, brief: input.taskText, cwd: input.repoPath });
  // Single-node runs have no plan approval: auto-approve (headless mode).
  transitionNode(db, node.id, 'approved');
  transitionNode(db, node.id, 'queued');
  transitionNode(db, node.id, 'running');

  const seen: AgentEvent[] = [];
  let persistError: string | undefined;
  const startedAt = Date.now();

  let outcome: TurnOutcome;
  try {
    const req: { prompt: string; model?: string; autonomy: Autonomy } = { prompt: input.taskText, autonomy: input.autonomy };
    if (input.model !== undefined) req.model = input.model;
    const ctx: { configDir?: string; extraEnv?: Record<string, string | undefined> } = {};
    if (input.configDir !== undefined) ctx.configDir = input.configDir;
    if (input.extraEnv !== undefined) ctx.extraEnv = input.extraEnv;
    outcome = await runTurn(adapter.buildCommand(req, ctx), (l) => adapter.parseLine(l), {
      cwd: input.repoPath, timeoutMs: input.timeoutMs, ...(input.signal ? { signal: input.signal } : {}),
      onEvent: (e) => {
        // runTurn swallows exceptions from onEvent, so remember the first persistence failure ourselves.
        if (persistError === undefined) {
          try {
            appendEvent(db, node.id, e);
            seen.push(e);
            if (e.kind === 'session_started') setNodeSession(db, node.id, e.sessionId);
          } catch (err) {
            persistError = `failed to persist event: ${errMsg(err)}`;
          }
        }
        input.onEvent?.(e);
      },
    });
  } catch (err) {
    outcome = { ok: false, error: errMsg(err), exitCode: null, timedOut: false, canceled: false };
  }
  const endedAt = Date.now();

  let events: AgentEvent[];
  try { events = listEvents(db, node.id).map((s) => s.event); } catch { events = seen; }
  const metrics = computeNodeMetrics(events, startedAt, endedAt);

  let status: SingleRunResult['status'];
  let error: string | undefined;
  if (persistError !== undefined) { status = 'failed'; error = persistError; }
  else if (outcome.ok) status = 'done';
  else if (outcome.canceled) status = 'canceled';
  else { status = 'failed'; error = outcome.error ?? 'run failed'; }

  try {
    if (status === 'done') {
      transitionNode(db, node.id, 'verifying'); // completion gate is a no-op in Plan 1
      transitionNode(db, node.id, 'done');
      setTaskStatus(db, task.id, 'done');
    } else if (status === 'canceled') {
      transitionNode(db, node.id, 'canceled');
      setTaskStatus(db, task.id, 'canceled');
    } else {
      transitionNode(db, node.id, 'failed', { error: error ?? 'run failed' });
      setTaskStatus(db, task.id, 'failed', error);
    }
  } catch (err) {
    status = 'failed';
    error = `${error ? error + '; ' : ''}failed to record final state: ${errMsg(err)}`;
  }

  const result: SingleRunResult = { taskId: task.id, nodeId: node.id, status, metrics };
  if (outcome.finalText !== undefined) result.finalText = outcome.finalText;
  if (error !== undefined) result.error = error;
  return result;
}

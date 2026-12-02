import type {
  AgentAdapter, AgentEvent, Autonomy, McpEndpoint, NodeRecord, TurnOutcome, TurnRequest, Vendor,
} from '../core/types.js';
import { getAdapter } from '../adapters/registry.js';
import { runGate, gateEvidence, type GateResult } from '../gate/doneGate.js';
import { commitAll } from '../git/git.js';
import { runTurn } from '../proc/runTurn.js';
import type { Db } from '../store/db.js';
import {
  appendEvent, getNode, recordMetric, setNodeSession, transitionNode, updateNode,
} from '../store/repo.js';
import { renderFixPrompt, tag } from './prompts.js';

export interface TurnInput {
  node: NodeRecord; prompt: string; resume: boolean; autonomy: Autonomy; mcp?: McpEndpoint;
  allowCommands: string[]; noSubagents: boolean; timeoutMs: number; signal: AbortSignal;
}

/** Implementations persist events and the session id, and never reject. */
export interface TurnExecutor { run(input: TurnInput): Promise<TurnOutcome> }

export function createCliExecutor(deps: {
  db: Db; adapterFor?: (v: Vendor) => AgentAdapter; onEvent?: (nodeId: string, e: AgentEvent) => void;
}): TurnExecutor {
  const adapterFor = deps.adapterFor ?? getAdapter;
  const emit = (nodeId: string, e: AgentEvent): void => {
    try {
      appendEvent(deps.db, nodeId, e);
      if (e.kind === 'session_started') setNodeSession(deps.db, nodeId, e.sessionId);
      deps.onEvent?.(nodeId, e);
    } catch { /* persistence trouble must not kill the turn */ }
  };
  return {
    async run(input: TurnInput): Promise<TurnOutcome> {
      const { node } = input;
      try {
        const adapter = adapterFor(node.vendor as Vendor);
        const req: TurnRequest = {
          prompt: input.prompt, autonomy: input.autonomy, allowCommands: input.allowCommands,
          noSubagents: input.noSubagents,
        };
        if (node.model) req.model = node.model;
        if (input.mcp) req.mcp = input.mcp;
        if (input.resume) {
          if (node.sessionId) req.resumeSessionId = node.sessionId;
          else emit(node.id, { kind: 'notice', level: 'warning', message: 'resume requested but the node has no session id; starting a fresh session' });
        }
        const spec = adapter.buildCommand(req, {});
        return await runTurn(spec, (l) => adapter.parseLine(l), {
          cwd: node.cwd, timeoutMs: input.timeoutMs, signal: input.signal, onEvent: (e) => emit(node.id, e),
        });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err), exitCode: null, timedOut: false, canceled: false };
      }
    },
  };
}

export type NodeRunResult =
  | { status: 'passed'; finalText: string; gate: GateResult; commit: string | null }
  | { status: 'failed'; finalText?: string; gate: GateResult | null; error: string }
  | { status: 'canceled' };

export async function runNodeUntilGate(
  deps: { db: Db; exec: TurnExecutor },
  node: NodeRecord,
  first: { prompt: string; resume: boolean },
  cfg: { autonomy: Autonomy; mcp?: McpEndpoint; noSubagents: boolean; gateFixMax: number;
    checkTimeoutMs: number; turnTimeoutMs: number; signal: AbortSignal },
): Promise<NodeRunResult> {
  const { db, exec } = deps;
  const canceled = (): NodeRunResult => { transitionNode(db, node.id, 'canceled'); return { status: 'canceled' }; };
  const fail = (error: string, gate: GateResult | null, finalText?: string): NodeRunResult => {
    transitionNode(db, node.id, 'failed', { error });
    return finalText === undefined ? { status: 'failed', gate, error } : { status: 'failed', finalText, gate, error };
  };

  let prompt = first.prompt;
  let resume = first.resume;
  for (;;) {
    const current = getNode(db, node.id) ?? node;
    if (cfg.signal.aborted) return canceled();
    const input: TurnInput = {
      node: current, prompt, resume, autonomy: current.readOnly ? 'read' : cfg.autonomy,
      allowCommands: current.doneCommands, noSubagents: cfg.noSubagents,
      timeoutMs: cfg.turnTimeoutMs, signal: cfg.signal,
    };
    if (cfg.mcp) input.mcp = cfg.mcp;
    const outcome = await exec.run(input);
    if (outcome.sessionId && outcome.sessionId !== current.sessionId) setNodeSession(db, node.id, outcome.sessionId);
    if (outcome.canceled || cfg.signal.aborted) return canceled();
    if (!outcome.ok) {
      return fail(outcome.error ?? (outcome.timedOut ? 'turn timed out' : 'turn failed'), null, outcome.finalText);
    }

    transitionNode(db, node.id, 'verifying');
    const gate = await runGate(current.doneCommands, current.cwd, { timeoutMs: cfg.checkTimeoutMs, signal: cfg.signal });
    if (cfg.signal.aborted || gate.checks.some((c) => c.canceled)) return canceled();
    if (gate.passed) {
      const commit = current.readOnly ? null
        : await commitAll(current.cwd, `trellis(${current.key ?? current.id.slice(0, 8)}): ${current.title}`);
      return { status: 'passed', finalText: outcome.finalText ?? '', gate, commit };
    }

    recordMetric(db, { taskId: node.taskId, nodeId: node.id, kind: 'gate_fail' });
    const attempts = getNode(db, node.id)?.gateAttempts ?? current.gateAttempts;
    if (attempts >= cfg.gateFixMax) {
      return fail(`gate failed after ${cfg.gateFixMax} fix attempts`, gate, outcome.finalText);
    }
    updateNode(db, node.id, { gateAttempts: attempts + 1 });
    transitionNode(db, node.id, 'running');
    prompt = tag('kernel', renderFixPrompt(gateEvidence(gate), attempts + 1, cfg.gateFixMax));
    resume = true;
  }
}

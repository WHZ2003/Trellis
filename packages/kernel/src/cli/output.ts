import fs from 'node:fs';
import path from 'node:path';
import type { AgentEvent, Autonomy, RunMode } from '../core/types.js';
import type { SingleRunResult } from '../run/singleNode.js';

/** One progress line for an agent event (stderr). */
export function summarize(e: AgentEvent): string {
  switch (e.kind) {
    case 'session_started': return `session started${e.model ? ` (${e.model})` : ''}`;
    case 'assistant_text': return `text: ${e.text.replace(/\s+/g, ' ').slice(0, 100)}`;
    case 'tool_call': return `tool: ${e.name}`;
    case 'tool_result': return `tool result${e.isError ? ' (error)' : ''}`;
    case 'file_change': return `file ${e.op}: ${e.path}`;
    case 'usage': return `usage: in=${e.inputTokens} out=${e.outputTokens}`;
    case 'notice': return `${e.level}: ${e.message.slice(0, 200)}`;
    case 'turn_completed': return `turn completed (${e.ok ? 'ok' : 'failed'})`;
    case 'raw_unparsed': return 'unparsed output line';
    case 'prompt': return 'prompt sent';
    case 'channel': return `channel ${e.dir} ${e.peer}: ${e.outcome}`;
    case 'review': return `review round ${e.round}: ${e.outcome}`;
    case 'memory_injected': return `memory injected (${e.via}): ${e.entries.map((x) => x.id).join(', ')}`;
  }
}

/** The metrics JSON goes to `out` when given, else to stdout. */
export function writeMetrics(metrics: unknown, out: string | undefined): void {
  const json = JSON.stringify(metrics, null, 2) + '\n';
  if (out !== undefined) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, json, 'utf8');
  } else process.stdout.write(json);
}

export interface MetricsJson { taskId: string; nodeId: string; mode: RunMode; status: 'done' | 'failed' | 'canceled';
  durationMs: number; inputTokens: number; outputTokens: number; cachedInputTokens: number; costUsd: number | null;
  toolCalls: number; fileChanges: number; humanNudges: number; error: string | null }

export function toMetricsJson(r: SingleRunResult, mode: RunMode): MetricsJson {
  const m = r.metrics;
  return { taskId: r.taskId, nodeId: r.nodeId, mode, status: r.status, durationMs: m.durationMs,
    inputTokens: m.inputTokens, outputTokens: m.outputTokens, cachedInputTokens: m.cachedInputTokens,
    costUsd: m.costUsd, toolCalls: m.toolCalls, fileChanges: m.fileChanges, humanNudges: 0, error: r.error ?? null };
}

export function exitCodeFor(status: 'done' | 'failed' | 'canceled'): number {
  return status === 'done' ? 0 : status === 'failed' ? 1 : 130;
}

/** Graph mode: like exitCodeFor, but a done task that was not merged into the target (branches kept) exits 3. */
export function graphExitCode(r: { status: 'done' | 'failed' | 'canceled'; mergedToTarget: boolean }): number {
  return r.status === 'done' && !r.mergedToTarget ? 3 : exitCodeFor(r.status);
}

export function autonomyWarning(a: Autonomy, platform: NodeJS.Platform): string | undefined {
  if (a === 'full' && platform === 'win32') {
    return 'warning: --autonomy full on native Windows has no OS-level sandbox; use WSL2 for unattended full-autonomy runs.';
  }
  return undefined;
}

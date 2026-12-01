import type { Autonomy, RunMode } from '../core/types.js';
import type { SingleRunResult } from '../run/singleNode.js';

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

export function autonomyWarning(a: Autonomy, platform: NodeJS.Platform): string | undefined {
  if (a === 'full' && platform === 'win32') {
    return 'warning: --autonomy full on native Windows has no OS-level sandbox; use WSL2 for unattended full-autonomy runs.';
  }
  return undefined;
}

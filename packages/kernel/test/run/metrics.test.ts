import { expect, test } from 'vitest';
import { computeNodeMetrics } from '../../src/run/metrics.js';
import type { AgentEvent } from '../../src/core/types.js';

test('sums usage across turns and counts tools and file changes', () => {
  const ev: AgentEvent[] = [
    { kind: 'tool_call', id: '1', name: 'Write', input: {} }, { kind: 'file_change', path: 'a', op: 'edit' },
    { kind: 'usage', inputTokens: 10, outputTokens: 5, cachedInputTokens: 2, costUsd: 0.5 },
    { kind: 'turn_completed', ok: true },
    { kind: 'usage', inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd: 0.25 },
    { kind: 'turn_completed', ok: true }];
  expect(computeNodeMetrics(ev, 1000, 4000)).toEqual({ durationMs: 3000, turns: 2, inputTokens: 11, outputTokens: 6,
    cachedInputTokens: 2, costUsd: 0.75, toolCalls: 1, fileChanges: 1 });
});
test('prompt events are ignored', () => {
  expect(computeNodeMetrics([{ kind: 'prompt', text: 'p' }], 0, 5)).toEqual(computeNodeMetrics([], 0, 5));
});
test('costUsd is null when no usage carries cost', () => {
  expect(computeNodeMetrics([{ kind: 'usage', inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd: null }], 0, 1).costUsd).toBeNull();
});

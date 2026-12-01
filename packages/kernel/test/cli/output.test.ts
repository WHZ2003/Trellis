import { expect, test } from 'vitest';
import { autonomyWarning, exitCodeFor, toMetricsJson } from '../../src/cli/output.js';
import type { SingleRunResult } from '../../src/run/singleNode.js';

const result: SingleRunResult = { taskId: 't1', nodeId: 'n1', status: 'done',
  metrics: { durationMs: 5, turns: 1, inputTokens: 1, outputTokens: 2, cachedInputTokens: 3, costUsd: null, toolCalls: 4, fileChanges: 5 } };

test('metrics json shape', () => {
  expect(Object.keys(toMetricsJson(result, 'single-claude')).sort()).toEqual(['cachedInputTokens', 'costUsd', 'durationMs', 'error',
    'fileChanges', 'humanNudges', 'inputTokens', 'mode', 'nodeId', 'outputTokens', 'status', 'taskId', 'toolCalls']);
  expect(toMetricsJson(result, 'single-claude').humanNudges).toBe(0);
  expect(toMetricsJson(result, 'single-claude').error).toBeNull();
  expect(toMetricsJson({ ...result, status: 'failed', error: 'boom' }, 'single-codex').error).toBe('boom');
});
test('exit codes', () => { expect([exitCodeFor('done'), exitCodeFor('failed'), exitCodeFor('canceled')]).toEqual([0, 1, 130]); });
test('full autonomy warns on Windows only', () => {
  expect(autonomyWarning('full', 'win32')).toMatch(/WSL2/); expect(autonomyWarning('full', 'linux')).toBeUndefined(); expect(autonomyWarning('edits', 'win32')).toBeUndefined();
});

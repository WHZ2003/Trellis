import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { USAGE } from '../../src/cli/args.js';
import { autonomyWarning, exitCodeFor, graphExitCode, summarize, toMetricsJson, writeMetrics } from '../../src/cli/output.js';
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
test('graph exit codes: a done task that was not merged into the target exits 3', () => {
  expect(graphExitCode({ status: 'done', mergedToTarget: true })).toBe(0);
  expect(graphExitCode({ status: 'done', mergedToTarget: false })).toBe(3);
  expect(graphExitCode({ status: 'failed', mergedToTarget: false })).toBe(1);
  expect(graphExitCode({ status: 'canceled', mergedToTarget: false })).toBe(130);
});
test('usage documents every exit code', () => {
  for (const line of ['0 done (merged)', '1 failed', '2 usage error', '3 done but not merged into the target (branches kept)', '130 canceled']) {
    expect(USAGE).toContain(line);
  }
});
test('summarize gives one short line per event', () => {
  expect(summarize({ kind: 'tool_call', id: '1', name: 'mcp__trellis__plan_submit', input: {} })).toBe('tool: mcp__trellis__plan_submit');
  expect(summarize({ kind: 'assistant_text', text: 'a\n\nb' })).toBe('text: a b');
  expect(summarize({ kind: 'turn_completed', ok: false })).toBe('turn completed (failed)');
});
test('writeMetrics writes pretty JSON to a new nested --out path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis 输出 '));
  try {
    const out = path.join(dir, 'a b', 'm.json');
    writeMetrics({ status: 'done' }, out);
    expect(fs.readFileSync(out, 'utf8')).toBe('{\n  "status": "done"\n}\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('full autonomy warns on Windows only', () => {
  expect(autonomyWarning('full', 'win32')).toMatch(/WSL2/); expect(autonomyWarning('full', 'linux')).toBeUndefined(); expect(autonomyWarning('edits', 'win32')).toBeUndefined();
});

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CodexEventMapper } from '../../../src/adapters/codex/appServerEvents.js';
import type { AgentEvent } from '../../../src/core/types.js';

const fixture = readFileSync(fileURLToPath(new URL('../../fixtures/codex/app-server-turn.jsonl', import.meta.url)), 'utf8')
  .split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: unknown });

const run = (m: CodexEventMapper, msgs: { method: string; params: unknown }[]): AgentEvent[] =>
  msgs.flatMap((x) => m.map(x.method, x.params));
const usage = (total: number[], last: number[]) => ({ method: 'thread/tokenUsage/updated', params: { threadId: 't', turnId: 'u',
  tokenUsage: {
    total: { inputTokens: total[0], outputTokens: total[1], cachedInputTokens: total[2] },
    last: { inputTokens: last[0], outputTokens: last[1], cachedInputTokens: last[2] } } } });
const started = { method: 'turn/started', params: { turn: { id: 'u', status: 'inProgress' } } };
const done = (status: string, error: unknown = null) => ({ method: 'turn/completed', params: { turn: { id: 'u', status, error } } });

describe('CodexEventMapper', () => {
  it('maps the recorded turn to the expected events', () => {
    expect(run(new CodexEventMapper(), fixture)).toEqual([
      { kind: 'assistant_text', text: "I'll create the files." },
      { kind: 'tool_call', id: 'item_2', name: 'shell', input: { command: 'ls' } },
      { kind: 'tool_result', toolCallId: 'item_2', isError: false, output: 'a.txt\n' },
      { kind: 'tool_call', id: 'item_3', name: 'apply_patch', input: { paths: ['hello.txt', 'a.txt'] } },
      { kind: 'tool_result', toolCallId: 'item_3', isError: false, output: '' },
      { kind: 'file_change', path: 'hello.txt', op: 'create_or_overwrite' },
      { kind: 'file_change', path: 'a.txt', op: 'edit' },
      { kind: 'tool_call', id: 'item_4', name: 'mcp:trellis/ask_human', input: { q: 'ok?' } },
      { kind: 'tool_result', toolCallId: 'item_4', isError: false,
        output: JSON.stringify({ content: [{ type: 'text', text: 'yes' }] }) },
      { kind: 'assistant_text', text: 'Done.' },
      { kind: 'usage', inputTokens: 250, outputTokens: 30, cachedInputTokens: 100, costUsd: null },
      { kind: 'turn_completed', ok: true, resultText: 'Done.' },
    ]);
  });

  it('usage of a second turn is the difference of totals', () => {
    const m = new CodexEventMapper();
    run(m, [started, usage([250, 30, 100], [250, 30, 100]), done('completed')]);
    const ev = run(m, [started, usage([400, 45, 160], [150, 15, 60]), usage([600, 70, 260], [200, 25, 100]), done('completed')]);
    expect(ev[0]).toEqual({ kind: 'usage', inputTokens: 350, outputTokens: 40, cachedInputTokens: 160, costUsd: null });
  });

  it('an interrupted turn completes with ok false and error "interrupted"', () => {
    const m = new CodexEventMapper();
    expect(run(m, [started, done('interrupted')])).toEqual([
      { kind: 'usage', inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: null },
      { kind: 'turn_completed', ok: false, error: 'interrupted' },
    ]);
    const failed = run(m, [started, done('failed', { message: 'quota' })]);
    expect(failed[1]).toEqual({ kind: 'turn_completed', ok: false, error: 'quota' });
  });

  it('delta and unknown notifications map to nothing', () => {
    const m = new CodexEventMapper();
    expect(m.map('item/agentMessage/delta', { delta: 'x' })).toEqual([]);
    expect(m.map('item/commandExecution/outputDelta', {})).toEqual([]);
    expect(m.map('mcpServer/startupStatus/updated', {})).toEqual([]);
    expect(m.map('something/new', null)).toEqual([]);
    expect(m.map('item/completed', 'garbage')).toEqual([]);
    expect(() => m.map('item/completed', { item: { type: 'fileChange', changes: [null, 5] } })).not.toThrow();
  });

  it('maps errors, warnings and failed items', () => {
    const m = new CodexEventMapper();
    expect(m.map('error', { error: { message: 'bad' }, willRetry: true })).toEqual([]);
    expect(m.map('error', { error: { message: 'bad' }, willRetry: false }))
      .toEqual([{ kind: 'notice', level: 'error', message: 'bad' }]);
    expect(m.map('warning', { message: 'w' })).toEqual([{ kind: 'notice', level: 'warning', message: 'w' }]);
    expect(m.map('configWarning', { summary: 's', details: 'd' }))
      .toEqual([{ kind: 'notice', level: 'warning', message: 's: d' }]);
    expect(m.map('deprecationNotice', { summary: 'old' })).toEqual([{ kind: 'notice', level: 'warning', message: 'old' }]);
    expect(m.map('item/completed', { item: { type: 'commandExecution', id: 'c', status: 'declined', exitCode: null } }))
      .toEqual([{ kind: 'tool_result', toolCallId: 'c', isError: true, output: '' }]);
    expect(m.map('item/completed', { item: { type: 'fileChange', id: 'f', status: 'declined',
      changes: [{ path: 'x', kind: { type: 'delete' } }] } })).toEqual([
      { kind: 'tool_call', id: 'f', name: 'apply_patch', input: { paths: ['x'] } },
      { kind: 'tool_result', toolCallId: 'f', isError: true, output: '' }]);
    expect(m.map('item/completed', { item: { type: 'mcpToolCall', id: 'm', status: 'failed', error: { message: 'e' } } }))
      .toEqual([{ kind: 'tool_result', toolCallId: 'm', isError: true, output: '{"message":"e"}' }]);
  });
});

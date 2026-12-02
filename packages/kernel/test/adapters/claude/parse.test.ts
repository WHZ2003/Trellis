import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { parseClaudeLine } from '../../../src/adapters/claude/parse.js';

const j = (o: unknown) => JSON.stringify(o);
const asst = (content: unknown[], extra: object = {}) =>
  j({ type: 'assistant', message: { role: 'assistant', content }, ...extra });

describe('parseClaudeLine', () => {
  test('system/init -> session_started', () => {
    expect(parseClaudeLine(j({ type: 'system', subtype: 'init', session_id: 's-1', model: 'claude-x', tools: [] })))
      .toEqual([{ kind: 'session_started', sessionId: 's-1', model: 'claude-x' }]);
  });
  test('assistant text block, with and without parent_tool_use_id', () => {
    expect(parseClaudeLine(asst([{ type: 'text', text: 'hello' }], { parent_tool_use_id: null })))
      .toEqual([{ kind: 'assistant_text', text: 'hello' }]);
    expect(parseClaudeLine(asst([{ type: 'text', text: 'hi' }], { parent_tool_use_id: 'toolu_1' })))
      .toEqual([{ kind: 'assistant_text', text: 'hi', parentToolUseId: 'toolu_1' }]);
  });
  test('Write tool_use -> tool_call + file_change create_or_overwrite', () => {
    const input = { file_path: '/w/hello.txt', content: 'hi' };
    expect(parseClaudeLine(asst([{ type: 'tool_use', id: 'toolu_w', name: 'Write', input }])))
      .toEqual([
        { kind: 'tool_call', id: 'toolu_w', name: 'Write', input },
        { kind: 'file_change', op: 'create_or_overwrite', path: '/w/hello.txt' },
      ]);
  });
  test.each(['Edit', 'MultiEdit', 'NotebookEdit'])('%s tool_use -> file_change edit', (name) => {
    const input = { file_path: '/w/a.ts' };
    expect(parseClaudeLine(asst([{ type: 'tool_use', id: 't', name, input }]))).toEqual([
      { kind: 'tool_call', id: 't', name, input },
      { kind: 'file_change', op: 'edit', path: '/w/a.ts' },
    ]);
  });
  test('non-file tool_use yields only tool_call', () => {
    expect(parseClaudeLine(asst([{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'ls' } }])))
      .toEqual([{ kind: 'tool_call', id: 't', name: 'Bash', input: { command: 'ls' } }]);
  });
  test('tool_result with string content; isError defaults false', () => {
    const line = j({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_w', content: 'File created' }] } });
    expect(parseClaudeLine(line)).toEqual([{ kind: 'tool_result', toolCallId: 'toolu_w', isError: false, output: 'File created' }]);
  });
  test('tool_result with array-of-text content and is_error', () => {
    const line = j({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', is_error: true,
      content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }] } });
    expect(parseClaudeLine(line)).toEqual([{ kind: 'tool_result', toolCallId: 't2', isError: true, output: 'ab' }]);
  });
  test('result success -> exactly one usage + turn_completed ok', () => {
    const ev = parseClaudeLine(j({ type: 'result', subtype: 'success', is_error: false, result: 'DONE', total_cost_usd: 0.0123,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: 1 } }));
    expect(ev).toEqual([
      { kind: 'usage', inputTokens: 18, outputTokens: 5, cachedInputTokens: 7, costUsd: 0.0123 }, // 10 + 7 read + 1 created
      { kind: 'turn_completed', ok: true, resultText: 'DONE' },
    ]);
  });
  test('result without cache/cost fields defaults to 0 / null', () => {
    const ev = parseClaudeLine(j({ type: 'result', subtype: 'success', is_error: false, result: 'x', usage: { input_tokens: 1, output_tokens: 2 } }));
    expect(ev[0]).toEqual({ kind: 'usage', inputTokens: 1, outputTokens: 2, cachedInputTokens: 0, costUsd: null });
  });
  test('error result maps to failed turn', () => {
    expect(parseClaudeLine(j({ type: 'result', subtype: 'error_during_execution', is_error: true, usage: {} })).at(-1))
      .toMatchObject({ kind: 'turn_completed', ok: false, error: expect.stringContaining('error_during_execution') });
  });
  test('observed auth failure (subtype success, is_error true) is a failed turn with the result text', () => {
    const text = 'Failed to authenticate: OAuth session expired and could not be refreshed';
    const ev = parseClaudeLine(j({ type: 'result', subtype: 'success', is_error: true, result: text, total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 } }));
    expect(ev.at(-1)).toEqual({ kind: 'turn_completed', ok: false, resultText: text, error: text });
  });
  test('subagent messages keep parent_tool_use_id', () => {
    const line = j({ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { content: [{ type: 'text', text: 'hi' }] } });
    expect(parseClaudeLine(line)).toEqual([{ kind: 'assistant_text', text: 'hi', parentToolUseId: 'toolu_1' }]);
  });
  test('never throws on junk', () => {
    expect(parseClaudeLine('not json')).toEqual([{ kind: 'raw_unparsed', line: 'not json' }]);
    expect(parseClaudeLine('{}')).toEqual([{ kind: 'raw_unparsed', line: '{}' }]);
    expect(parseClaudeLine('null')).toEqual([{ kind: 'raw_unparsed', line: 'null' }]);
    expect(parseClaudeLine(j({ type: 'assistant', message: null }))).toEqual([]);
  });
});

describe('real CLI 2.1.325 behaviour', () => {
  test('fixture: session, Write call + file change + result, DONE, usage, successful turn, no raw noise', () => {
    const lines = readFileSync(new URL('../../fixtures/claude/tool-run.jsonl', import.meta.url), 'utf8').split('\n').filter(Boolean);
    const events = lines.flatMap((l) => parseClaudeLine(l));
    expect(events.some((e) => e.kind === 'raw_unparsed')).toBe(false);
    expect(events[0]).toMatchObject({ kind: 'session_started', sessionId: expect.stringMatching(/\S+/), model: expect.stringMatching(/\S+/) });
    const call = events.find((e) => e.kind === 'tool_call' && e.name === 'Write') as any;
    expect(call).toBeDefined();
    expect(events).toContainEqual(expect.objectContaining({ kind: 'file_change', op: 'create_or_overwrite', path: expect.stringMatching(/hello\.txt$/) }));
    expect(events).toContainEqual(expect.objectContaining({ kind: 'tool_result', toolCallId: call.id, isError: false }));
    expect(events).toContainEqual(expect.objectContaining({ kind: 'assistant_text', text: 'DONE' }));
    const usage = events.filter((e) => e.kind === 'usage');
    expect(usage).toEqual([{ kind: 'usage', inputTokens: 52792, outputTokens: 152, cachedInputTokens: 25357, costUsd: 0.2275754 }]);
    expect(events.at(-1)).toMatchObject({ kind: 'turn_completed', ok: true, resultText: 'DONE' });
  });
  test('system subtypes other than init (e.g. commands_changed) and rate_limit_event produce no events', () => {
    expect(parseClaudeLine(j({ type: 'system', subtype: 'commands_changed', commands: [], session_id: 's' }))).toEqual([]);
    expect(parseClaudeLine(j({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }))).toEqual([]);
  });
  test('system/init without session_id is raw_unparsed', () => {
    const line = j({ type: 'system', subtype: 'init' });
    expect(parseClaudeLine(line)).toEqual([{ kind: 'raw_unparsed', line }]);
  });
  test('resumed session: costUsd is the per-run cost, not the cumulative total_cost_usd', () => {
    const ev = parseClaudeLine(j({ type: 'result', subtype: 'success', is_error: false, result: 'DONE', total_cost_usd: 0.2376816,
      usage: { input_tokens: 2, output_tokens: 5, cache_read_input_tokens: 27431, cache_creation_input_tokens: 564 },
      modelUsage: { 'claude-opus-5-5': { costUSD: 0.2376816 } },
      model_usage_since_last_result: { 'claude-opus-5-5': { costUSD: 0.0101062 } } }));
    expect(ev[0]).toMatchObject({ kind: 'usage', costUsd: 0.0101062 });
  });
});

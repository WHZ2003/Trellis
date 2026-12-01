import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { parseCodexLine } from '../../../src/adapters/codex/parse.js';

const p = (o: unknown) => parseCodexLine(JSON.stringify(o));

test('turn.failed maps to failed turn', () => {
  expect(p({ type: 'turn.failed', error: { message: 'rate limited' } }))
    .toEqual([{ kind: 'turn_completed', ok: false, error: 'rate limited' }]);
});
test('top-level error is a notice, not the end of the turn', () => {
  expect(p({ type: 'error', message: 'reconnecting' }))
    .toEqual([{ kind: 'notice', level: 'error', message: 'reconnecting' }]);
});
test('file_change kinds map to ops', () => {
  const line = JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'file_change', changes: [{ path: 'a', kind: 'add' }, { path: 'b', kind: 'update' }, { path: 'c', kind: 'delete' }] } });
  expect(parseCodexLine(line).filter((e) => e.kind === 'file_change').map((e: any) => e.op)).toEqual(['create_or_overwrite','edit','delete']);
});
test('completed file_change also emits one apply_patch tool_call before the file_change events', () => {
  const ev = p({ type: 'item.completed', item: { id: 'f1', type: 'file_change', status: 'completed', changes: [{ path: 'a', kind: 'add' }, { path: 'b', kind: 'update' }] } });
  expect(ev).toEqual([
    { kind: 'tool_call', id: 'f1', name: 'apply_patch', input: { paths: ['a', 'b'] } },
    { kind: 'file_change', path: 'a', op: 'create_or_overwrite' },
    { kind: 'file_change', path: 'b', op: 'edit' },
  ]);
});
test('failed file_change emits tool_call + error tool_result but no file_change', () => {
  const ev = p({ type: 'item.completed', item: { id: 'f2', type: 'file_change', status: 'failed', changes: [{ path: 'a', kind: 'add' }] } });
  expect(ev).toEqual([
    { kind: 'tool_call', id: 'f2', name: 'apply_patch', input: { paths: ['a'] } },
    { kind: 'tool_result', toolCallId: 'f2', isError: true, output: '' },
  ]);
});
test('item.updated is ignored for any item type', () => {
  for (const t of ['agent_message', 'command_execution', 'file_change', 'todo_list', 'mystery']) {
    expect(p({ type: 'item.updated', item: { id: 'u', type: t } })).toEqual([]);
  }
});
test('never throws on junk', () => {
  expect(parseCodexLine('not json')).toEqual([{ kind: 'raw_unparsed', line: 'not json' }]);
});
test('non-object JSON values are raw_unparsed', () => {
  for (const v of ['null', '42', '[1]']) expect(parseCodexLine(v)).toEqual([{ kind: 'raw_unparsed', line: v }]);
});
test('unknown type is raw_unparsed', () => {
  expect(p({ type: 'mystery' })).toEqual([{ kind: 'raw_unparsed', line: JSON.stringify({ type: 'mystery' }) }]);
});
test('thread.started -> session_started', () => {
  expect(p({ type: 'thread.started', thread_id: 't-1' })).toEqual([{ kind: 'session_started', sessionId: 't-1' }]);
});
test('agent_message -> assistant_text', () => {
  expect(p({ type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'DONE' } }))
    .toEqual([{ kind: 'assistant_text', text: 'DONE' }]);
});
test('command_execution started/completed -> shell tool_call/tool_result', () => {
  expect(p({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'cat hello.txt' } }))
    .toEqual([{ kind: 'tool_call', id: 'c1', name: 'shell', input: { command: 'cat hello.txt' } }]);
  expect(p({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'x', aggregated_output: 'hi\n', exit_code: 0 } }))
    .toEqual([{ kind: 'tool_result', toolCallId: 'c1', isError: false, output: 'hi\n' }]);
  expect(p({ type: 'item.completed', item: { id: 'c2', type: 'command_execution', exit_code: 2 } }))
    .toEqual([{ kind: 'tool_result', toolCallId: 'c2', isError: true, output: '' }]);
});
test('mcp_tool_call started/completed', () => {
  expect(p({ type: 'item.started', item: { id: 'x', type: 'mcp_tool_call', server: 'srv', tool: 'do', arguments: { a: 1 } } }))
    .toEqual([{ kind: 'tool_call', id: 'x', name: 'mcp:srv/do', input: { a: 1 } }]);
  const done = p({ type: 'item.completed', item: { id: 'x', type: 'mcp_tool_call', server: 'srv', tool: 'do', status: 'completed' } });
  expect(done).toHaveLength(1);
  expect(done[0]).toMatchObject({ kind: 'tool_result', toolCallId: 'x', isError: false });
  const failed = p({ type: 'item.completed', item: { id: 'y', type: 'mcp_tool_call', server: 's', tool: 't', status: 'failed' } });
  expect(failed[0]).toMatchObject({ kind: 'tool_result', toolCallId: 'y', isError: true });
});
test('reasoning / todo_list / web_search items are ignored', () => {
  for (const t of ['reasoning', 'todo_list', 'web_search']) {
    expect(p({ type: 'item.completed', item: { id: 'i', type: t } })).toEqual([]);
    expect(p({ type: 'item.started', item: { id: 'i', type: t } })).toEqual([]);
  }
});
test('turn.completed -> usage + ok turn', () => {
  expect(p({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 3, cached_input_tokens: 4 } })).toEqual([
    { kind: 'usage', inputTokens: 10, outputTokens: 3, cachedInputTokens: 4, costUsd: null },
    { kind: 'turn_completed', ok: true },
  ]);
  expect(p({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } })[0])
    .toMatchObject({ cachedInputTokens: 0 });
});
test('fixture: session, file change, shell call+result, message, successful turn with usage', () => {
  const lines = readFileSync(new URL('../../fixtures/codex/tool-run.jsonl', import.meta.url), 'utf8').split('\n').filter(Boolean);
  const events = lines.flatMap((l) => parseCodexLine(l));
  expect(events.some((e) => e.kind === 'raw_unparsed')).toBe(false);
  expect(events[0]).toMatchObject({ kind: 'session_started', sessionId: expect.stringMatching(/\S+/) });
  expect(events).toContainEqual(expect.objectContaining({ kind: 'file_change', op: 'create_or_overwrite', path: expect.stringMatching(/hello\.txt$/) }));
  expect(events.filter((e) => e.kind === 'file_change')).toHaveLength(1);
  expect(events.filter((e) => e.kind === 'tool_call' && e.name === 'apply_patch')).toHaveLength(1);
  const call = events.find((e) => e.kind === 'tool_call' && e.name === 'shell') as any;
  expect(events).toContainEqual(expect.objectContaining({ kind: 'tool_result', toolCallId: call.id, isError: false, output: 'hi\r\n' }));
  expect(events).toContainEqual(expect.objectContaining({ kind: 'assistant_text', text: 'DONE' }));
  expect(events).toContainEqual(expect.objectContaining({ kind: 'usage', inputTokens: 52932, outputTokens: 126, cachedInputTokens: 45056, costUsd: null }));
  expect(events.at(-1)).toMatchObject({ kind: 'turn_completed', ok: true });
});
test('turn.started is ignored', () => {
  expect(p({ type: 'turn.started' })).toEqual([]);
});

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { AgentEvent, EventsPage, StoredEvent } from '@trellis/api';
import { ChangeBusProvider, createChangeBus } from '../src/api/changeBus';
import { Conversation } from '../src/panel/Conversation';
import { groupConversation, OUTPUT_LIMIT, type ConversationItem } from '../src/panel/groupConversation';
import { S } from '../src/strings';

afterEach(cleanup);

const ev = (seq: number, event: AgentEvent): StoredEvent => ({ seq, at: '2026-01-01T00:00:00Z', event });
const text = (seq: number, t: string, parentToolUseId?: string): StoredEvent =>
  ev(seq, { kind: 'assistant_text', text: t, ...(parentToolUseId ? { parentToolUseId } : {}) });

test('groupConversation pairs a tool call with its result into one item', () => {
  const items = groupConversation([
    ev(1, { kind: 'tool_call', id: 'c1', name: 'Bash', input: { command: 'ls' } }),
    text(2, 'between'),
    ev(3, { kind: 'tool_result', toolCallId: 'c1', isError: false, output: 'a.txt' }),
  ]);
  expect(items).toHaveLength(2);
  const tool = items[0] as Extract<ConversationItem, { type: 'tool' }>;
  expect(tool.type).toBe('tool');
  expect(tool.name).toBe('Bash');
  expect(tool.result).toMatchObject({ isError: false, preview: 'a.txt', truncated: false });
  expect(items[1]).toMatchObject({ type: 'text', text: 'between' });
});

test('a tool call without a result yet has result null; an orphan result becomes its own item', () => {
  const items = groupConversation([
    ev(5, { kind: 'tool_call', id: 'c1', name: 'Read', input: {} }),
    ev(6, { kind: 'tool_result', toolCallId: 'gone', isError: true, output: 'boom' }),
  ]);
  expect(items[0]).toMatchObject({ type: 'tool', id: 'c1', result: null });
  expect(items[1]).toMatchObject({ type: 'tool', name: null, result: { isError: true, preview: 'boom' } });
});

test('events with a parentToolUseId nest under their parent tool call', () => {
  const items = groupConversation([
    ev(1, { kind: 'tool_call', id: 'task1', name: 'Task', input: {} }),
    ev(2, { kind: 'tool_call', id: 'inner', name: 'Grep', input: {}, parentToolUseId: 'task1' }),
    text(3, 'sub says hi', 'task1'),
    ev(4, { kind: 'tool_result', toolCallId: 'inner', isError: false, output: 'x', parentToolUseId: 'task1' }),
    ev(5, { kind: 'tool_result', toolCallId: 'task1', isError: false, output: 'done' }),
  ]);
  expect(items).toHaveLength(1);
  const parent = items[0] as Extract<ConversationItem, { type: 'tool' }>;
  expect(parent.children).toHaveLength(2);
  expect(parent.children[0]).toMatchObject({ type: 'tool', name: 'Grep', result: { preview: 'x' } });
  expect(parent.children[1]).toMatchObject({ type: 'text', text: 'sub says hi' });
  expect(parent.result?.preview).toBe('done');
});

test('a child whose parent is unknown stays at the top level', () => {
  const items = groupConversation([text(1, 'orphan child', 'missing')]);
  expect(items).toEqual([expect.objectContaining({ type: 'text', text: 'orphan child' })]);
});

test('long tool output is cut to the limit but keeps the full text', () => {
  const long = 'x'.repeat(OUTPUT_LIMIT + 500);
  const [tool] = groupConversation([
    ev(1, { kind: 'tool_call', id: 'c', name: 'Bash', input: {} }),
    ev(2, { kind: 'tool_result', toolCallId: 'c', isError: false, output: long }),
  ]) as Extract<ConversationItem, { type: 'tool' }>[];
  expect(tool?.result?.truncated).toBe(true);
  expect(tool?.result?.preview).toHaveLength(OUTPUT_LIMIT);
  expect(tool?.result?.full).toBe(long);
});

test('prompt source tags become a source and are stripped from the text', () => {
  const items = groupConversation([
    ev(1, { kind: 'prompt', text: '[from: user] 请继续' }),
    ev(2, { kind: 'prompt', text: '[from: parent]\n做A' }),
    ev(3, { kind: 'prompt', text: '[from: kernel] 提醒' }),
    ev(4, { kind: 'prompt', text: '[from: node build-ui] 结果如下' }),
    ev(5, { kind: 'prompt', text: '没有标签' }),
  ]);
  expect(items.map((i) => (i.type === 'prompt' ? i.source : 'x'))).toEqual([
    { kind: 'user' }, { kind: 'parent' }, { kind: 'kernel' }, { kind: 'node', key: 'build-ui' }, null,
  ]);
  expect(items.map((i) => (i.type === 'prompt' ? i.text : ''))).toEqual(['请继续', '做A', '提醒', '结果如下', '没有标签']);
});

test('file changes, usage and notices are system rows; a failed turn too; session_started and raw lines are hidden', () => {
  const items = groupConversation([
    ev(1, { kind: 'session_started', sessionId: 's' }),
    ev(2, { kind: 'file_change', path: 'a.ts', op: 'edit' }),
    ev(3, { kind: 'usage', inputTokens: 1, outputTokens: 2, cachedInputTokens: 0, costUsd: 0.01 }),
    ev(4, { kind: 'notice', level: 'warning', message: 'w' }),
    ev(5, { kind: 'raw_unparsed', line: '???' }),
    ev(6, { kind: 'turn_completed', ok: true }),
    ev(7, { kind: 'turn_completed', ok: false, error: 'bad' }),
  ]);
  expect(items.map((i) => i.type)).toEqual(['system', 'system', 'system', 'system']);
});

const page = (events: StoredEvent[], nextAfter: number | null): EventsPage => ({ events, nextAfter });
/** The element once it is on the page (opening a <details> renders its contents after the toggle event). */
const appears = (root: HTMLElement, selector: string): Promise<HTMLElement> => waitFor(() => {
  const el = root.querySelector(selector);
  if (!el) throw new Error(`${selector} is not on the page yet`);
  return el as HTMLElement;
});
const many = (from: number, to: number): StoredEvent[] => Array.from({ length: to - from + 1 }, (_, i) => text(from + i, `msg ${from + i}`));

/** A fake API holding `total` events; pages like the service: `after` forward, `before` (or neither) backward from the tail. */
function fakeApi(total: number) {
  const all = many(1, total);
  const getEvents = vi.fn(async (_id: string, after?: number, limit = 100, before?: number): Promise<EventsPage> => {
    if (after !== undefined) {
      const rest = all.filter((e) => e.seq > after);
      const events = rest.slice(0, limit);
      return page(events, rest.length > limit ? events[events.length - 1]!.seq : null);
    }
    const older = all.filter((e) => before === undefined || e.seq < before);
    const events = older.slice(-limit);
    return { events, nextAfter: null, prevBefore: older.length > limit ? events[0]!.seq : null };
  });
  return { api: { getEvents }, all };
}

test('opening loads only the tail: the first request is the 500-event tail, with no full-history walk', async () => {
  const { api } = fakeApi(3000);
  const { container } = render(<Conversation api={api} nodeId="n1" />);
  await screen.findByText('msg 3000');
  expect(api.getEvents.mock.calls).toEqual([['n1', undefined, 500]]);
  expect(container.querySelectorAll('.conv-text')).toHaveLength(500);
  expect(screen.queryByText('msg 2500')).toBeNull();
  expect(screen.getByText('msg 2501')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: S.conversation.loadOlder }));
  await waitFor(() => expect(container.querySelectorAll('.conv-text')).toHaveLength(1000));
  expect(api.getEvents.mock.calls[1]).toEqual(['n1', undefined, 500, 2501]);
  expect(screen.getByText('msg 2001')).toBeTruthy();
});

test('scrolling to the top loads the earlier page too; no button when nothing is earlier', async () => {
  const { api } = fakeApi(700);
  const { container } = render(<Conversation api={api} nodeId="n1" />);
  await screen.findByText('msg 700');
  const list = container.querySelector('.conversation') as HTMLElement;
  fireEvent.scroll(list, { target: { scrollTop: 0 } });
  await waitFor(() => expect(container.querySelectorAll('.conv-text')).toHaveLength(700));
  expect(api.getEvents.mock.calls[1]).toEqual(['n1', undefined, 500, 201]);
  expect(screen.queryByRole('button', { name: S.conversation.loadOlder })).toBeNull();
});

test('a change message for the node appends with an after cursor; other nodes are ignored', async () => {
  const { api, all } = fakeApi(3);
  const bus = createChangeBus();
  render(<ChangeBusProvider bus={bus}><Conversation api={api} nodeId="n1" /></ChangeBusProvider>);
  await screen.findByText('msg 3');
  all.push(text(4, 'msg 4'));
  const before = api.getEvents.mock.calls.length;
  act(() => bus.emit({ type: 'change', taskId: 't', nodeId: 'other', kind: 'event' }));
  expect(api.getEvents.mock.calls.length).toBe(before);
  act(() => bus.emit({ type: 'change', taskId: 't', nodeId: 'n1', kind: 'event' }));
  await screen.findByText('msg 4');
  expect(api.getEvents.mock.calls.at(-1)?.[1]).toBe(3); // after the last seq it already has
  expect(screen.getAllByText(/^msg \d$/)).toHaveLength(4);
});

test('memory stays bounded: a refresh that leaves more than 1000 events drops the oldest, which show earlier can fetch again', async () => {
  const { api, all } = fakeApi(900);
  const bus = createChangeBus();
  const { container } = render(<ChangeBusProvider bus={bus}><Conversation api={api} nodeId="n1" /></ChangeBusProvider>);
  await screen.findByText('msg 900');
  expect(container.querySelectorAll('.conv-text')).toHaveLength(500);
  fireEvent.click(screen.getByRole('button', { name: S.conversation.loadOlder }));
  await waitFor(() => expect(container.querySelectorAll('.conv-text')).toHaveLength(900));
  all.push(...many(901, 1100));
  act(() => bus.emit({ type: 'change', taskId: 't', nodeId: 'n1', kind: 'event' }));
  await screen.findByText('msg 1100');
  expect(container.querySelectorAll('.conv-text')).toHaveLength(1000);
  expect(screen.queryByText('msg 100')).toBeNull();
  expect(screen.getByText('msg 101')).toBeTruthy();
  expect(screen.getByRole('button', { name: S.conversation.loadOlder })).toBeTruthy();
});

test('tool rows are collapsed until opened; long output shows the start and an expand button', async () => {
  const long = 'y'.repeat(OUTPUT_LIMIT + 10);
  const api = { getEvents: async () => page([
    ev(1, { kind: 'tool_call', id: 'c', name: 'Bash', input: { command: 'echo' } }),
    ev(2, { kind: 'tool_result', toolCallId: 'c', isError: false, output: long }),
  ], null) };
  const { container } = render(<Conversation api={api} nodeId="n1" />);
  const summary = await screen.findByText(S.conversation.tool('Bash'));
  const details = summary.closest('details') as HTMLDetailsElement;
  expect(details.open).toBe(false);
  fireEvent.click(summary);
  const out = await appears(container, '.tool-output');
  expect(out.textContent).toHaveLength(OUTPUT_LIMIT);
  fireEvent.click(screen.getByRole('button', { name: S.conversation.expand }));
  expect((container.querySelector('.tool-output') as HTMLElement).textContent).toHaveLength(OUTPUT_LIMIT + 10);
});

test('F7: a huge tool input shows only its start with the truncated note, and nothing of a closed tool row is rendered', async () => {
  const content = 'z'.repeat(OUTPUT_LIMIT * 50);
  const api = { getEvents: async () => page([
    ev(1, { kind: 'tool_call', id: 'c', name: 'Write', input: { file_path: 'big.txt', content } }),
    ev(2, { kind: 'tool_result', toolCallId: 'c', isError: false, output: 'ok' }),
  ], null) };
  const { container } = render(<Conversation api={api} nodeId="n1" />);
  const summary = await screen.findByText(S.conversation.tool('Write'));
  expect(container.querySelector('.tool-input')).toBeNull();
  expect(container.querySelector('.tool-output')).toBeNull();

  fireEvent.click(summary);
  const input = await appears(container, '.tool-input');
  expect(input.textContent).toHaveLength(OUTPUT_LIMIT);
  const full = JSON.stringify({ file_path: 'big.txt', content }, null, 2);
  expect(screen.getByText(S.conversation.truncatedNote(OUTPUT_LIMIT, full.length))).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: S.conversation.expand }));
  expect((container.querySelector('.tool-input') as HTMLElement).textContent).toHaveLength(full.length);

  fireEvent.click(summary); // closed again: its contents leave the page
  await waitFor(() => expect(container.querySelector('.tool-input')).toBeNull());
});

test('prompt rows show a labelled source badge and never the raw tag', async () => {
  const api = { getEvents: async () => page([
    ev(1, { kind: 'prompt', text: '[from: user] 你好' }),
    ev(2, { kind: 'prompt', text: '[from: node abc] 结果' }),
  ], null) };
  render(<Conversation api={api} nodeId="n1" />);
  await screen.findByText('你好');
  expect(screen.getByText(S.source.user)).toBeTruthy();
  expect(screen.getByText(S.source.node('abc'))).toBeTruthy();
  expect(screen.queryByText(/\[from:/)).toBeNull();
});

test('load failure is shown', async () => {
  const api = { getEvents: async (): Promise<EventsPage> => { throw new Error('nope'); } };
  render(<Conversation api={api} nodeId="n1" />);
  expect((await screen.findByRole('alert')).textContent).toContain('nope');
});

test('an interjected prompt shows the 插话 marker; a normal prompt does not', async () => {
  const events = [
    ev(1, { kind: 'prompt', text: '[from: user] 开始' }),
    ev(2, { kind: 'prompt', text: '[from: user] 加一行', interjected: true }),
  ];
  expect(groupConversation(events).map((i) => (i as { interjected?: boolean }).interjected)).toEqual([false, true]);
  const api = { getEvents: vi.fn(async (): Promise<EventsPage> => ({ events, nextAfter: null, prevBefore: null })) };
  const { container } = render(<Conversation api={api} nodeId="n1" />);
  await screen.findByText('加一行');
  expect(S.conversation.interjected).toBe('插话');
  expect(screen.getAllByText(S.conversation.interjected)).toHaveLength(1);
  const prompts = container.querySelectorAll('.conv-prompt');
  expect(prompts[0]!.textContent).not.toContain(S.conversation.interjected);
  expect(prompts[1]!.textContent).toContain(S.conversation.interjected);
});

// ---- shared memory: correction cards, 记下来, memory_injected ----
import type { CardDraft, MemoryCard } from '@trellis/api';

const mcard = (id: string, over: Partial<MemoryCard> = {}): MemoryCard => ({
  id, taskId: 't1', nodeId: 'n1', userText: '', anchorSeq: null, source: 'auto', status: 'proposed',
  draft: { wrong: `w-${id}`, right: 'r', paths: [], symbols: [], keywords: [], scope: 'project' } as CardDraft, entryId: null, error: null,
  createdAt: '', resolvedAt: null, ...over,
});
const userPrompt = (seq: number, t: string) => ev(seq, { kind: 'prompt', text: `[from: user] ${t}` });
const pageApi = (events: StoredEvent[]) => ({
  getEvents: vi.fn(async (): Promise<EventsPage> => ({ events, nextAfter: null })),
  saveCard: vi.fn(), ignoreCard: vi.fn(),
});

test('Conversation places a card under the user message whose text it quotes, or under its anchor', async () => {
  const events = [userPrompt(1, '别用 var'), text(2, 'ok'), userPrompt(3, '别用 var 啊'), text(4, 'again'), userPrompt(5, '另一条')];
  const cards = [
    mcard('quote', { userText: '别用 var' }), // last user prompt containing it: seq 3
    mcard('anch', { userText: '别用 var', anchorSeq: 1 }), // anchor wins: seq 1
    mcard('lost', { userText: '查无此文' }), // end of the conversation
  ];
  const { container } = render(<Conversation api={pageApi(events)} nodeId="n1" cards={cards} onRemember={vi.fn()} />);
  await screen.findByText('另一条');
  const order = Array.from(container.querySelectorAll('.conv-prompt, .correction-card')).map((el) =>
    el.classList.contains('correction-card') ? (el.querySelector('textarea') as HTMLTextAreaElement).value : (el.querySelector('.conv-body')!.textContent));
  expect(order).toEqual(['别用 var', 'w-anch', '别用 var 啊', 'w-quote', '另一条', 'w-lost']);
});

test('every user message has 记下来, which calls rememberMessage with its seq', async () => {
  const events = [userPrompt(1, '别用 var'), ev(2, { kind: 'prompt', text: '[from: parent] 子任务' }), userPrompt(7, '再说一遍')];
  const onRemember = vi.fn();
  render(<Conversation api={pageApi(events)} nodeId="n1" cards={[]} onRemember={onRemember} />);
  await screen.findByText('再说一遍');
  const buttons = screen.getAllByRole('button', { name: S.conversation.remember });
  expect(buttons).toHaveLength(2);
  fireEvent.click(buttons[1]!);
  expect(onRemember).toHaveBeenCalledWith('再说一遍', 7);
});

test('F13: 记下来 is disabled while its request is in flight, so one click makes one card', async () => {
  const events = [userPrompt(1, '别用 var')];
  let release: (() => void) | undefined;
  const onRemember = vi.fn(() => new Promise<void>((r) => { release = r; }));
  render(<Conversation api={pageApi(events)} nodeId="n1" cards={[]} onRemember={onRemember} />);
  await screen.findByText('别用 var');
  const button = screen.getByRole('button', { name: S.conversation.remember }) as HTMLButtonElement;
  fireEvent.click(button);
  fireEvent.click(button);
  expect(onRemember).toHaveBeenCalledTimes(1);
  expect(button.disabled).toBe(true);
  await act(async () => { release!(); });
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
  expect(onRemember).toHaveBeenCalledTimes(2);
});

test('memory_injected renders as a system row with ids and trust', async () => {
  const events = [ev(1, { kind: 'memory_injected', via: 'hook', entries: [
    { id: 'c12', version: 1, title: 'a', trust: 'user_verified' }, { id: 'd3', version: 2, title: 'b', trust: 'agent' }] })];
  render(<Conversation api={pageApi(events)} nodeId="n1" />);
  expect(await screen.findByText('已注入记忆（读文件时）：c12 用户确认 · d3 节点写入')).toBeTruthy();
});

test('I1: without card actions no card (and so no card button) is rendered', async () => {
  const events = [userPrompt(1, '别用 var')];
  const noActions = { getEvents: vi.fn(async (): Promise<EventsPage> => ({ events, nextAfter: null })) };
  const props = { api: noActions, nodeId: 'n1', cards: [mcard('x', { userText: '别用 var' })] } as unknown as Parameters<typeof Conversation>[0];
  render(<Conversation {...props} />);
  await screen.findByText('别用 var');
  expect(screen.queryByRole('button', { name: S.memory.card.save })).toBeNull();
  expect(screen.queryByRole('button', { name: S.memory.card.ignore })).toBeNull();
});

test('channel events show the question and the answer, marked as from another node', () => {
  const items = groupConversation([
    ev(1, { kind: 'channel', dir: 'out', askId: 'a1', peer: 'api', question: '登录接口返回什么？', answer: '返回 token', outcome: 'answered' }),
    ev(2, { kind: 'channel', dir: 'in', askId: 'a2', peer: 'ui', question: '用哪个字段？', answer: 'id', outcome: 'answered' }),
    ev(3, { kind: 'channel', dir: 'out', askId: 'a3', peer: 'db', question: '表在哪？', outcome: 'refused', reason: 'db 还没开始' }),
  ]);
  expect(items.map((i) => i.type)).toEqual(['channel', 'channel', 'channel']);
  const api = { getEvents: vi.fn(async (): Promise<EventsPage> => ({
    events: [
      ev(1, { kind: 'channel', dir: 'out', askId: 'a1', peer: 'api', question: '登录接口返回什么？', answer: '返回 <b>token</b>', outcome: 'answered' }),
      ev(2, { kind: 'channel', dir: 'in', askId: 'a2', peer: 'ui', question: '用哪个字段？', answer: 'id', outcome: 'answered' }),
      ev(3, { kind: 'channel', dir: 'out', askId: 'a3', peer: 'db', question: '表在哪？', outcome: 'refused', reason: 'db 还没开始' }),
    ], nextAfter: null, prevBefore: null })) };
  const { container } = render(<Conversation api={api} nodeId="n1" />);
  return screen.findByText(S.conversation.channel.asked('api', '登录接口返回什么？')).then(() => {
    expect(screen.getByText(S.conversation.channel.answer('api', '返回 <b>token</b>'))).toBeTruthy();
    expect(container.querySelector('.conv-system b')).toBeNull();
    expect(S.conversation.channel.answer('api', 'x')).toContain('非用户');
    expect(screen.getByText(S.conversation.channel.askedYou('ui', '用哪个字段？'))).toBeTruthy();
    expect(screen.getByText(S.conversation.channel.refused('db 还没开始'))).toBeTruthy();
  });
});

test('a review event renders as a review card in the conversation', async () => {
  const api = { getEvents: vi.fn(async (): Promise<EventsPage> => ({
    events: [ev(1, { kind: 'review', reviewId: 'r1', round: 1, outcome: 'pass', reviewNodeId: 'rv', findings: [], addedFiles: [] })],
    nextAfter: null, prevBefore: null })) };
  render(<Conversation api={api} nodeId="n1" />);
  expect(await screen.findByText(S.review.summary(S.review.verdict.pass, 1, 'rv'))).toBeTruthy();
});

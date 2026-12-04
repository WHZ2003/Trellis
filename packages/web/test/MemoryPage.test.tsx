import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { MemoryEntry, ProposalView } from '@trellis/api';
import { ApiError } from '../src/api/client';
import { ChangeBusProvider, createChangeBus } from '../src/api/changeBus';
import { MemoryPage } from '../src/memory/MemoryPage';
import { S } from '../src/strings';
import { parseHash } from '../src/app/App';

afterEach(cleanup);
const P = S.memoryPage;

const entry = (over: Partial<MemoryEntry> = {}): MemoryEntry => ({
  id: 'c1', version: 1, type: 'correction', scope: 'project', taskId: null, trust: 'user_verified', status: 'active',
  title: '不要用 var', body: '一律用 const', correction: { wrong: '用 var', right: '用 const' },
  triggers: { paths: ['src/**/*.ts'], symbols: ['foo'], keywords: ['const'] }, codeRefs: [{ file: 'src/a.ts', symbol: 'foo' }],
  pinned: false, validFrom: '2026-01-01', supersedes: [],
  source: { by: 'user', nodeId: 'n1', nodeKey: 'n1k', cli: 'claude', sessionId: null, userWords: '别再用 var 了' },
  createdAt: '2026-01-01T00:00:00Z', ...over,
});

/** The main list answers with `entries`; the recheck and quarantine lists (loaded by a fixed status) stay empty. */
const mainOnly = (entries: MemoryEntry[]) => vi.fn(async (f?: unknown) => {
  const status = (f as { status?: string } | undefined)?.status;
  return { entries: status === 'needs_recheck' || status === 'quarantined' ? [] : entries, total: entries.length };
});

function makeApi(over: Record<string, unknown> = {}) {
  return {
    listMemory: mainOnly([entry()]),
    getMemoryEntry: vi.fn(async (id: string) => ({
      entry: entry({ id }), versions: [entry({ id, version: 2, title: '第二版' }), entry({ id, version: 1 })], reads: [{}, {}, {}],
    })),
    memoryEntryAction: vi.fn(async (id: string, _a: unknown) => entry({ id })),
    listProposals: vi.fn(async (): Promise<ProposalView[]> => []),
    resolveProposal: vi.fn(async (_id: string, _a: unknown) => ({})),
    ...over,
  };
}
type TestApi = ReturnType<typeof makeApi>;
const show = (api: TestApi, taskId: string | null = null, onBack = vi.fn()) =>
  render(<MemoryPage api={api as never} taskId={taskId} onBack={onBack} />);
const lastFilter = (api: TestApi): Record<string, string> => (api.listMemory.mock.calls.at(-1)?.[0] ?? {}) as Record<string, string>;
const proposal = (over: Partial<ProposalView>): ProposalView => ({
  id: 'p1', kind: 'promote', taskId: 't1', entryIds: [], detail: {}, status: 'open', createdAt: '', resolvedAt: null, entries: [], ...over,
});
/** The main list is the one that carries the user's filters; the two side lists are loaded by a fixed status. */
const mainCalls = (api: TestApi) => api.listMemory.mock.calls.map((c) => c[0] as Record<string, string>)
  .filter((f) => f.status !== 'needs_recheck' && f.status !== 'quarantined');

beforeEach(() => { window.location.hash = '#/'; });

test('filters and search reload the list', async () => {
  const api = makeApi();
  show(api);
  await screen.findByText('不要用 var');
  expect(mainCalls(api).at(-1)?.status).toBe('active,needs_recheck');
  fireEvent.change(screen.getByLabelText(P.filter.type), { target: { value: 'decision' } });
  await waitFor(() => expect(mainCalls(api).at(-1)?.type).toBe('decision'));
  fireEvent.change(screen.getByLabelText(P.filter.status), { target: { value: 'archived' } });
  await waitFor(() => expect(mainCalls(api).at(-1)?.status).toBe('archived'));
  fireEvent.change(screen.getByLabelText(P.filter.trust), { target: { value: 'agent' } });
  await waitFor(() => expect(mainCalls(api).at(-1)?.trust).toBe('agent'));
  fireEvent.change(screen.getByLabelText(P.filter.scope), { target: { value: 'graph' } });
  await waitFor(() => expect(mainCalls(api).at(-1)?.scope).toBe('graph'));
  fireEvent.change(screen.getByLabelText(P.filter.search), { target: { value: 'const' } });
  fireEvent.click(screen.getByRole('button', { name: P.filter.searchGo }));
  await waitFor(() => expect(mainCalls(api).at(-1)?.q).toBe('const'));
  expect(lastFilter(api)).toBeTruthy();
});

test('a task scope sends the task id and names the task; recheck and quarantine are separate lists', async () => {
  const api = makeApi({
    listMemory: vi.fn(async (f?: { status?: string }) => ({
      entries: f?.status === 'quarantined' ? [entry({ id: 'q1', title: '隔离的', status: 'quarantined' })]
        : f?.status === 'needs_recheck' ? [entry({ id: 'r1', title: '待核对的', status: 'needs_recheck' })] : [], total: 1,
    })),
  });
  show(api, 'abc');
  expect(await screen.findByText(P.scopedTo('abc'))).toBeTruthy();
  expect(await screen.findByText('待核对的')).toBeTruthy();
  expect(await screen.findByText('隔离的')).toBeTruthy();
  expect(screen.getByText(P.recheckHint)).toBeTruthy();
  expect(screen.getByText(P.quarantinedHint)).toBeTruthy();
  expect(api.listMemory.mock.calls.every((c) => (c[0] as { task?: string }).task === 'abc')).toBe(true);
  const statuses = api.listMemory.mock.calls.map((c) => (c[0] as { status?: string }).status);
  expect(statuses).toContain('needs_recheck');
  expect(statuses).toContain('quarantined');
});

test('the back button calls onBack; a memory change reloads', async () => {
  const bus = createChangeBus();
  const api = makeApi();
  const onBack = vi.fn();
  render(<ChangeBusProvider bus={bus}><MemoryPage api={api as never} taskId={null} onBack={onBack} /></ChangeBusProvider>);
  await screen.findByText('不要用 var');
  const before = api.listMemory.mock.calls.length;
  act(() => { bus.emit({ type: 'change', taskId: 'other', kind: 'memory' }); });
  await waitFor(() => expect(api.listMemory.mock.calls.length).toBeGreaterThan(before));
  fireEvent.click(screen.getByRole('button', { name: P.back }));
  expect(onBack).toHaveBeenCalled();
});

test("entry detail shows versions and the user's words", async () => {
  const api = makeApi();
  show(api);
  fireEvent.click(await screen.findByRole('button', { name: '不要用 var' }));
  expect(await screen.findByText('第二版')).toBeTruthy();
  expect(screen.getByText(P.detail.versionRow(2, '用户确认', '2026-01-01T00:00:00Z'))).toBeTruthy();
  expect(screen.getByText(/别再用 var 了/)).toBeTruthy();
  expect(screen.getByText(P.detail.reads(3))).toBeTruthy();
  expect(screen.getByText(/src\/a\.ts/)).toBeTruthy();
  expect(screen.getByText(/src\/\*\*\/\*\.ts/)).toBeTruthy();
  expect(api.getMemoryEntry).toHaveBeenCalledWith('c1');
});

test('pin, archive and restore call the action route', async () => {
  const api = makeApi();
  show(api);
  fireEvent.click(await screen.findByRole('button', { name: '不要用 var' }));
  fireEvent.click(await screen.findByRole('button', { name: P.actions.pin }));
  await waitFor(() => expect(api.memoryEntryAction).toHaveBeenCalledWith('c1', { action: 'pin' }));
  fireEvent.click(screen.getByRole('button', { name: P.actions.archive }));
  await waitFor(() => expect(api.memoryEntryAction).toHaveBeenCalledWith('c1', { action: 'archive' }));
  cleanup();

  const archived = entry({ status: 'archived', pinned: true });
  const api2 = makeApi({ listMemory: mainOnly([archived]), getMemoryEntry: vi.fn(async () => ({ entry: archived, versions: [archived], reads: [] })) });
  show(api2);
  fireEvent.click(await screen.findByRole('button', { name: '不要用 var' }));
  fireEvent.click(await screen.findByRole('button', { name: P.actions.restore }));
  await waitFor(() => expect(api2.memoryEntryAction).toHaveBeenCalledWith('c1', { action: 'restore' }));
  fireEvent.click(screen.getByRole('button', { name: P.actions.unpin }));
  await waitFor(() => expect(api2.memoryEntryAction).toHaveBeenCalledWith('c1', { action: 'unpin' }));
});

test('an action error is shown next to the controls', async () => {
  const api = makeApi({ memoryEntryAction: vi.fn(async () => { throw new ApiError(409, '状态已变'); }) });
  show(api);
  fireEvent.click(await screen.findByRole('button', { name: '不要用 var' }));
  fireEvent.click(await screen.findByRole('button', { name: P.actions.archive }));
  expect((await screen.findByRole('alert')).textContent).toContain('状态已变');
});

test('editing an entry says it will be saved as verified by you', async () => {
  const api = makeApi();
  show(api);
  fireEvent.click(await screen.findByRole('button', { name: '不要用 var' }));
  fireEvent.click(await screen.findByRole('button', { name: P.actions.edit }));
  expect(screen.getByText(P.edit.note)).toBeTruthy();
  fireEvent.change(screen.getByLabelText(P.edit.right), { target: { value: '用 let' } });
  fireEvent.click(screen.getByRole('button', { name: P.edit.save }));
  await waitFor(() => expect(api.memoryEntryAction).toHaveBeenCalledWith('c1', { action: 'edit', fields: { right: '用 let' } }));
});

test('a non-correction edit has no wrong and right fields', async () => {
  const fact = entry({ id: 'f1', type: 'fact', title: '一个事实', correction: undefined });
  const api = makeApi({ listMemory: mainOnly([fact]), getMemoryEntry: vi.fn(async () => ({ entry: fact, versions: [fact], reads: [] })) });
  show(api);
  fireEvent.click(await screen.findByRole('button', { name: '一个事实' }));
  fireEvent.click(await screen.findByRole('button', { name: P.actions.edit }));
  expect(screen.queryByLabelText(P.edit.right)).toBeNull();
  fireEvent.change(screen.getByLabelText(P.edit.title), { target: { value: '新标题' } });
  fireEvent.click(screen.getByRole('button', { name: P.edit.save }));
  await waitFor(() => expect(api.memoryEntryAction).toHaveBeenCalledWith('f1', { action: 'edit', fields: { title: '新标题' } }));
});

test('a promotion lists entries with corrections pre-checked and sends only the checked ids', async () => {
  const a = entry({ id: 'c1', title: '纠正一', taskId: 't1' });
  const b = entry({ id: 'n2', type: 'note', title: '笔记二', taskId: 't1', correction: undefined });
  const c = entry({ id: 'c3', title: '纠正三', taskId: 't2' });
  const api = makeApi({
    listProposals: vi.fn(async () => [proposal({ kind: 'promote', entryIds: ['c1', 'n2', 'c3'], detail: { checked: ['c1', 'c3'] }, entries: [a, b, c] })]),
  });
  show(api);
  const boxA = await screen.findByRole('checkbox', { name: /纠正一/ }) as HTMLInputElement;
  const boxB = screen.getByRole('checkbox', { name: /笔记二/ }) as HTMLInputElement;
  const boxC = screen.getByRole('checkbox', { name: /纠正三/ }) as HTMLInputElement;
  expect([boxA.checked, boxB.checked, boxC.checked]).toEqual([true, false, true]);
  expect(screen.getByText(P.proposal.group('t1'))).toBeTruthy();
  expect(screen.getByText(P.proposal.group('t2'))).toBeTruthy();
  fireEvent.click(boxC);
  fireEvent.click(screen.getByRole('button', { name: P.proposal.promote }));
  await waitFor(() => expect(api.resolveProposal).toHaveBeenCalledWith('p1', { action: 'accept', entryIds: ['c1'] }));
});

test('conflict, invalidation and merge proposals send their resolution', async () => {
  const cor = entry({ id: 'c1', title: '纠正条目' });
  const ag = entry({ id: 'd2', type: 'decision', trust: 'agent', title: '节点的决定', correction: undefined });
  const inv = entry({ id: 'f3', type: 'fact', title: '旧事实', correction: undefined });
  const m1 = entry({ id: 'c5', title: '成员甲' });
  const m2 = entry({ id: 'c6', title: '成员乙' });
  const api = makeApi({
    listProposals: vi.fn(async () => [
      proposal({ id: 'pc', kind: 'conflict', entryIds: ['c1', 'd2'], detail: { correctionId: 'c1', agentEntryId: 'd2' }, entries: [cor, ag] }),
      proposal({ id: 'pi', kind: 'invalidate', entryIds: ['f3'], detail: { reason: '文件被删了', byNodeKey: 'w2' }, entries: [inv] }),
      proposal({
        id: 'pm', kind: 'merge', entryIds: ['c5', 'c6'], entries: [m1, m2],
        detail: { merged: { title: '合并标题', body: '合并正文', wrong: '错甲', right: '对甲', paths: ['a/**'], symbols: ['s'], keywords: ['k'] } },
      }),
    ]),
  });
  show(api);
  fireEvent.click(await screen.findByRole('button', { name: P.proposal.keepCorrection }));
  await waitFor(() => expect(api.resolveProposal).toHaveBeenCalledWith('pc', { action: 'accept', resolution: 'keep_correction' }));
  fireEvent.click(screen.getByRole('button', { name: P.proposal.useAgent }));
  await waitFor(() => expect(api.resolveProposal).toHaveBeenCalledWith('pc', { action: 'accept', resolution: 'use_agent' }));

  expect(screen.getByText(/文件被删了/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: P.proposal.confirmInvalid }));
  await waitFor(() => expect(api.resolveProposal).toHaveBeenCalledWith('pi', { action: 'accept' }));
  const invCard = screen.getByText(/文件被删了/).closest('[data-proposal]') as HTMLElement;
  fireEvent.click(within(invCard).getByRole('button', { name: P.proposal.reject }));
  await waitFor(() => expect(api.resolveProposal).toHaveBeenCalledWith('pi', { action: 'reject' }));

  const mergeCard = screen.getByText(/成员甲/).closest('[data-proposal]') as HTMLElement;
  expect(within(mergeCard).getByText(/成员乙/)).toBeTruthy();
  expect(within(mergeCard).getByText(P.proposal.mergeNote)).toBeTruthy(); // F14: the merged entry is confirmed by the user
  fireEvent.change(within(mergeCard).getByLabelText(P.edit.title), { target: { value: '改过的标题' } });
  fireEvent.click(within(mergeCard).getByRole('button', { name: P.proposal.merge }));
  await waitFor(() => expect(api.resolveProposal).toHaveBeenCalledWith('pm', {
    action: 'accept',
    fields: { title: '改过的标题', body: '合并正文', wrong: '错甲', right: '对甲', paths: ['a/**'], symbols: ['s'], keywords: ['k'] },
  }));
  fireEvent.click(within(mergeCard).getByRole('button', { name: P.proposal.reject }));
  await waitFor(() => expect(api.resolveProposal).toHaveBeenCalledWith('pm', { action: 'reject' }));
});

test('a proposal error shows next to its buttons and buttons are disabled while in flight', async () => {
  let release: (() => void) | undefined;
  const resolveProposal = vi.fn(() => new Promise<never>((_r, rej) => { release = () => rej(new ApiError(400, '条目已不存在')); }));
  const api = makeApi({
    resolveProposal,
    listProposals: vi.fn(async () => [proposal({ id: 'pi', kind: 'invalidate', entryIds: ['f3'], detail: { reason: 'r', byNodeKey: 'w' }, entries: [entry({ id: 'f3', title: '旧事实' })] })]),
  });
  show(api);
  const btn = await screen.findByRole('button', { name: P.proposal.confirmInvalid }) as HTMLButtonElement;
  fireEvent.click(btn);
  await waitFor(() => expect(btn.disabled).toBe(true));
  await act(async () => { release?.(); });
  expect((await screen.findByRole('alert')).textContent).toContain('条目已不存在');
  expect(btn.disabled).toBe(false);
});

test('parseHash reads #/memory and #/memory?task=abc', () => {
  expect(parseHash('#/memory')).toEqual({ page: 'memory', taskId: null });
  expect(parseHash('#/memory?task=abc')).toEqual({ page: 'memory', taskId: 'abc' });
  expect(parseHash('#/memory?task=a%2Fb')).toEqual({ page: 'memory', taskId: 'a/b' });
});

test('parseHash reads #/roles', () => {
  expect(parseHash('#/roles')).toEqual({ page: 'roles' });
});

const provisional = (over: Partial<MemoryEntry> = {}): MemoryEntry =>
  entry({ id: 'd1', type: 'decision', trust: 'provisional', title: '用 JWT', body: '登录用 JWT', correction: undefined, ...over });

test('the memory page lists provisional decisions with confirm and reject', async () => {
  const listMemory = vi.fn(async (f?: unknown) => {
    const g = (f ?? {}) as { trust?: string };
    return g.trust === 'provisional' ? { entries: [provisional()], total: 1 } : { entries: [], total: 0 };
  });
  const memoryEntryAction = vi.fn(async (id: string, _a: unknown) => entry({ id }));
  const api = makeApi({ listMemory, memoryEntryAction });
  show(api);
  const section = await screen.findByRole('region', { name: P.provisional.title });
  expect(await within(section).findByText('用 JWT')).toBeTruthy();
  expect(within(section).getByText(P.provisional.confirmNote)).toBeTruthy();
  expect(listMemory.mock.calls.some((c) => (c[0] as { trust?: string; type?: string }).trust === 'provisional')).toBe(true);
  fireEvent.click(within(section).getByRole('button', { name: P.provisional.confirm }));
  await waitFor(() => expect(memoryEntryAction).toHaveBeenCalledWith('d1', { action: 'confirm' }));
  fireEvent.click(within(section).getByRole('button', { name: P.provisional.reject }));
  await waitFor(() => expect(memoryEntryAction).toHaveBeenLastCalledWith('d1', { action: 'reject' }));
});

test('a refused confirm shows the server message beside the decision', async () => {
  const listMemory = vi.fn(async (f?: unknown) => ((f ?? {}) as { trust?: string }).trust === 'provisional'
    ? { entries: [provisional()], total: 1 } : { entries: [], total: 0 });
  const memoryEntryAction = vi.fn(async () => { throw new ApiError(400, '有一条未处理的冲突'); });
  show(makeApi({ listMemory, memoryEntryAction }));
  const section = await screen.findByRole('region', { name: P.provisional.title });
  fireEvent.click(await within(section).findByRole('button', { name: P.provisional.confirm }));
  expect((await within(section).findByRole('alert')).textContent).toContain('有一条未处理的冲突');
});

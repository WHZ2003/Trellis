import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import type { RoleView, Route, DiffView, EventsPage, HumanRequestView, NodeView, TaskSnapshot } from '@trellis/api';
import { ChangeBusProvider, createChangeBus } from '../src/api/changeBus';
import { TaskView } from '../src/app/TaskView';
import { resolveSelection } from '../src/app/selection';
import { ChangesTab, parseDiff } from '../src/panel/ChangesTab';
import { NodePanel } from '../src/panel/NodePanel';
import { S } from '../src/strings';

beforeAll(() => {
  class RO { observe(): void {} unobserve(): void {} disconnect(): void {} }
  vi.stubGlobal('ResizeObserver', RO);
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1; constructor(_t?: string) {} });
});
afterEach(cleanup);

const node = (over: Partial<NodeView> = {}): NodeView => ({
  id: 'n1', key: 'k1', title: '写测试', parentId: 'm', depth: 1, role: 'worker', vendor: 'codex', model: 'gpt-5', status: 'running',
  version: 1, kind: 'work', superseded: false, stale: false, readOnly: false, mayDelegate: false, effort: null, dependsOn: [], gateAttempts: 0, owns: { paths: [], interfaces: [] }, overlaps: [], lost: false, costUsd: null,
  durationMs: null, hasOpenRequest: false, ...over,
});
const master = node({ id: 'm', key: 'm', title: '主控', parentId: null, depth: 0, vendor: 'claude', model: null });
const snapshot = (nodes: NodeView[], over: Partial<TaskSnapshot> = {}, status: 'running' | 'done' = 'running'): TaskSnapshot => ({
  task: { id: 't1', title: '任务一', status, createdAt: '', finishedAt: null, costUsd: null, doneNodes: 0, totalNodes: nodes.length,
    repoPath: '/r', targetBranch: null, error: null, mergedToTarget: null, memoryCount: 0, vendors: null, archivedAt: null },
  nodes, edges: nodes.filter((n) => n.parentId).map((n) => ({ from: n.parentId!, to: n.id, kind: 'dispatch' as const })),
  requests: [], estimateUsd: null, live: status === 'running', ...over,
});

const emptyPage = async (_nodeId: string, _after?: number, _limit?: number, _before?: number): Promise<EventsPage> => ({ events: [], nextAfter: null });
const api = (diff: DiffView = { text: '', truncated: false }) => ({
  getEvents: vi.fn(emptyPage), getDiff: vi.fn(async () => diff), getNodeMemory: vi.fn(async () => ({ reads: [], written: [], cards: [] })),
  roles: vi.fn(async (): Promise<{ roles: RoleView[]; routes: Route[] }> => ({
    roles: [
      { name: 'general-engineer', title: '通用工程师', description: '', writablePaths: [], maxAutonomy: 'full' as const, doneCommands: [], review: { enabled: true, vendor: 'other' as const, role: 'reviewer' }, builtin: true, customized: false },
      { name: 'reviewer', title: '审查者', description: '', writablePaths: [], maxAutonomy: 'edits' as const, doneCommands: [], review: { enabled: false, vendor: 'other' as const, role: 'reviewer' }, builtin: true, customized: false },
    ],
    routes: [],
  })),
  rememberMessage: vi.fn(), saveCard: vi.fn(), ignoreCard: vi.fn(), nodeAction: vi.fn(async () => ({ ok: true, text: 'ok' })),
});
const noPin = { pinnedId: null, onPin: () => {}, onUnpin: () => {} };

test('header shows name, vendor mark, status, editable role, model choices and a disabled account', () => {
  const a = api();
  render(<NodePanel api={a} snapshot={snapshot([master, node()])} selectedId="n1" pin={noPin} />);
  expect(screen.getByText('写测试')).toBeTruthy();
  expect(screen.getByText(S.vendor.codex)).toBeTruthy();
  expect(screen.getAllByText(S.node.status.running).length).toBeGreaterThan(0);
  expect((screen.getByLabelText(S.panel.role) as HTMLSelectElement).value).toBe('worker');
  const model = screen.getByLabelText(S.panel.model) as HTMLInputElement;
  expect(model.value).toBe('gpt-5');
  const listId = model.getAttribute('list')!;
  expect(document.getElementById(listId)).toBeTruthy();
  const account = screen.getByLabelText(S.panel.account) as HTMLSelectElement;
  expect(account.disabled).toBe(true);
  expect(screen.getByText(S.panel.accountHint)).toBeTruthy();
});

test("the node panel's role is a select of library roles that keeps an unknown current role", async () => {
  render(<NodePanel api={api()} snapshot={snapshot([master, node()])} selectedId="n1" pin={noPin} />);
  const role = screen.getByLabelText(S.panel.role) as HTMLSelectElement;
  expect(role.tagName).toBe('SELECT');
  await screen.findByRole('option', { name: '审查者' });
  expect(Array.from(role.options).map((o) => [o.value, o.textContent])).toEqual([
    ['worker', S.panel.roleDeleted('worker')], ['general-engineer', '通用工程师'], ['reviewer', '审查者'],
  ]);
  expect(role.value).toBe('worker');
  fireEvent.change(role, { target: { value: 'reviewer' } });
  expect(role.value).toBe('reviewer');
});

test('Codex gets free text only; Claude gets the aliases', () => {
  const { unmount } = render(<NodePanel api={api()} snapshot={snapshot([master, node()])} selectedId="n1" pin={noPin} />);
  const codexList = document.getElementById((screen.getByLabelText(S.panel.model) as HTMLInputElement).getAttribute('list')!)!;
  expect(codexList.querySelectorAll('option')).toHaveLength(0);
  unmount();
  render(<NodePanel api={api()} snapshot={snapshot([master, node()])} selectedId="m" pin={noPin} />);
  const claudeList = document.getElementById((screen.getByLabelText(S.panel.model) as HTMLInputElement).getAttribute('list')!)!;
  expect([...claudeList.querySelectorAll('option')].map((o) => o.getAttribute('value'))).toEqual(['opus', 'sonnet', 'haiku']);
});

test('the diff is fetched only while the changes tab is visible, also on event pings', async () => {
  const a = api({ text: '', truncated: false });
  const bus = createChangeBus();
  render(<ChangeBusProvider bus={bus}><NodePanel api={a} snapshot={snapshot([master, node()])} selectedId="n1" pin={noPin} /></ChangeBusProvider>);
  act(() => bus.emit({ type: 'change', taskId: 't1', nodeId: 'n1', kind: 'event' }));
  expect(a.getDiff).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('tab', { name: S.panel.tabs.changes }));
  await waitFor(() => expect(a.getDiff).toHaveBeenCalledTimes(1));
  act(() => bus.emit({ type: 'change', taskId: 't1', nodeId: 'n1', kind: 'event' }));
  await waitFor(() => expect(a.getDiff).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole('tab', { name: S.panel.tabs.conversation }));
  act(() => bus.emit({ type: 'change', taskId: 't1', nodeId: 'n1', kind: 'event' }));
  await new Promise((r) => setTimeout(r, 20));
  expect(a.getDiff).toHaveBeenCalledTimes(2);
});

test('without a selection the placeholder shows', () => {
  render(<NodePanel api={api()} snapshot={snapshot([master])} selectedId={null} pin={noPin} />);
  expect(screen.getByText(S.taskView.panelPlaceholder)).toBeTruthy();
});

test('tabs: conversation by default, changes loads the diff, memory shows the node memory', async () => {
  const a = api({ text: 'diff --git a/x.ts b/x.ts\n+hi\n', truncated: false });
  render(<NodePanel api={a} snapshot={snapshot([master, node()])} selectedId="n1" pin={noPin} />);
  expect(screen.getByRole('tab', { name: S.panel.tabs.conversation }).getAttribute('aria-selected')).toBe('true');
  expect(a.getDiff).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('tab', { name: S.panel.tabs.changes }));
  expect(await screen.findByText('+hi')).toBeTruthy();
  expect(a.getDiff).toHaveBeenCalledWith('n1');
  fireEvent.click(screen.getByRole('tab', { name: S.panel.tabs.memory }));
  expect(await screen.findByText(S.memory.tab.noReads)).toBeTruthy();
  expect(a.getNodeMemory).toHaveBeenCalledWith('n1');
});

test('open requests for the selected node show as placeholders, or through renderRequest', () => {
  const req = (id: string, nodeId: string | null): HumanRequestView => ({
    id, nodeId, kind: 'question', approvalKind: null, detail: null, status: 'open', createdAt: '' });
  const snap = snapshot([master, node()], { requests: [req('r1', 'n1'), req('r2', 'm')] });
  const { unmount } = render(<NodePanel api={api()} snapshot={snap} selectedId="n1" pin={noPin} />);
  expect(screen.getAllByText(S.panel.openRequestPlaceholder(S.panel.requestKind.question))).toHaveLength(1);
  unmount();
  render(<NodePanel api={api()} snapshot={snap} selectedId="n1" pin={noPin} renderRequest={(r) => <p>card {r.id}</p>} />);
  expect(screen.getByText('card r1')).toBeTruthy();
  expect(screen.queryByText('card r2')).toBeNull();
});

test('actions are disabled when the task is not running', () => {
  render(<NodePanel api={api()} snapshot={snapshot([master, node({ status: 'failed' })], {}, 'done')} selectedId="n1" pin={noPin} />);
  expect((screen.getByRole('button', { name: S.actions.rerunInstructions }) as HTMLButtonElement).disabled).toBe(true);
});

test('F4a: actions are disabled for a task stored as running that this service does not run', () => {
  render(<NodePanel api={api()} snapshot={snapshot([master, node({ status: 'failed' })], { live: false })} selectedId="n1" pin={noPin} />);
  expect((screen.getByRole('button', { name: S.actions.rerunInstructions }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: S.actions.revert }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(S.actions.notRunning)).toBeTruthy();
});

test('pin: the button pins the current node; a pinned other node shows a second conversation with an unpin button', async () => {
  const a = api();
  const onPin = vi.fn<(id: string) => void>();
  const onUnpin = vi.fn<() => void>();
  const snap = snapshot([master, node(), node({ id: 'n2', key: 'k2', title: '另一个' })]);
  const { rerender } = render(<NodePanel api={a} snapshot={snap} selectedId="n1" pin={{ pinnedId: null, onPin, onUnpin }} />);
  fireEvent.click(screen.getByRole('button', { name: S.panel.pin }));
  expect(onPin).toHaveBeenCalledWith('n1');
  expect(screen.queryByRole('region', { name: S.panel.pinnedTitle('另一个') })).toBeNull();

  rerender(<NodePanel api={a} snapshot={snap} selectedId="n1" pin={{ pinnedId: 'n2', onPin, onUnpin }} />);
  expect(screen.getByRole('region', { name: S.panel.pinnedTitle('另一个') })).toBeTruthy();
  await waitFor(() => expect(a.getEvents.mock.calls.map((c) => c[0]).sort()).toEqual(['n1', 'n2']));
  fireEvent.click(screen.getByRole('button', { name: S.panel.unpin }));
  expect(onUnpin).toHaveBeenCalled();
});

test('a pinned node that no longer exists shows no second column', () => {
  render(<NodePanel api={api()} snapshot={snapshot([master, node()])} selectedId="n1" pin={{ pinnedId: 'gone', onPin: () => {}, onUnpin: () => {} }} />);
  expect(screen.queryByRole('button', { name: S.panel.unpin })).toBeNull();
});

test('parseDiff splits by file header and classifies lines', () => {
  const files = parseDiff('diff --git a/a.ts b/a.ts\nindex 1..2\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n context\ndiff --git a/b.ts b/b.ts\n@@ -0,0 +1 @@\n+added\n');
  expect(files.map((f) => f.path)).toEqual(['a.ts', 'b.ts']);
  expect(files[0]!.lines.map((l) => l.kind)).toEqual(['meta', 'meta', 'meta', 'meta', 'hunk', 'del', 'add', 'ctx']);
  expect(files[1]!.lines.map((l) => l.kind)).toEqual(['meta', 'hunk', 'add']);
});

test('ChangesTab shows files, coloured lines, the truncated note and the empty state', async () => {
  const text = 'diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+new\n';
  const { container, unmount } = render(<ChangesTab api={api({ text, truncated: true })} nodeId="n1" />);
  expect(await screen.findByText(S.changes.truncated)).toBeTruthy();
  expect(container.querySelector('.diff-add')?.textContent).toBe('+new');
  expect(container.querySelector('.diff-del')?.textContent).toBe('-old');
  expect(screen.getByText(S.changes.file('a.ts'))).toBeTruthy();
  unmount();
  render(<ChangesTab api={api({ text: '', truncated: false })} nodeId="n1" />);
  expect(await screen.findByText(S.changes.empty)).toBeTruthy();
});

test('resolveSelection keeps a visible node, follows the newest version of a key, else clears', () => {
  const v1 = node({ id: 'a1', key: 'a', version: 1, superseded: true });
  const v2 = node({ id: 'a2', key: 'a', version: 2 });
  const v3 = node({ id: 'a3', key: 'a', version: 3 });
  const none = new Set<string>();
  expect(resolveSelection([master, v2], none, 'a2')).toBe('a2');
  expect(resolveSelection([master, v1, v2], none, 'a1')).toBe('a2');
  expect(resolveSelection([master, v1, { ...v2, superseded: true }, v3], none, 'a1')).toBe('a3');
  expect(resolveSelection([master, v2], none, 'gone')).toBeNull();
  expect(resolveSelection([master, v2], none, null)).toBeNull();
  // collapsed away: the node's parent is collapsed, no other version is visible
  const child = node({ id: 'c', key: 'c', parentId: 'm' });
  expect(resolveSelection([master, child], new Set(['m']), 'c')).toBeNull();
});

test('TaskView hands the panel the followed selection when the selected node is superseded', async () => {
  const v1 = node({ id: 'a1', key: 'a', title: 'A' });
  const v2 = node({ id: 'a2', key: 'a', title: 'A', version: 2 });
  let snap = snapshot([master, v1]);
  const seen: (string | null)[] = [];
  const panel = (_s: TaskSnapshot, sel: string | null) => { seen.push(sel); return <p>sel {sel ?? '-'}</p>; };
  const getTask = vi.fn(async () => snap);
  const { rerender } = render(<TaskView api={{ getTask } as never} taskId="t1" onBack={() => {}} panel={panel} />);
  await screen.findByText('sel -');
  // select a1 through the graph card button
  fireEvent.click(await screen.findByRole('button', { name: `A，${S.node.status.running}` }));
  await screen.findByText('sel a1');
  snap = snapshot([master, { ...v1, superseded: true }, v2]);
  getTask.mockImplementation(async () => snap);
  rerender(<TaskView api={{ getTask: async () => snap } as never} taskId="t1" onBack={() => {}} panel={panel} />);
  await screen.findByText('sel a2');
});

test('R1: node memory reloads for a memory change of project level, its task or its node, not another task', async () => {
  const a = api();
  const bus = createChangeBus();
  render(<ChangeBusProvider bus={bus}><NodePanel api={a} snapshot={snapshot([master, node()])} selectedId="n1" pin={noPin} /></ChangeBusProvider>);
  await waitFor(() => expect(a.getNodeMemory).toHaveBeenCalledTimes(1));
  act(() => bus.emit({ type: 'change', taskId: 'other', kind: 'memory' }));
  await new Promise((r) => setTimeout(r, 30));
  expect(a.getNodeMemory).toHaveBeenCalledTimes(1);
  act(() => bus.emit({ type: 'change', taskId: '', kind: 'memory' }));
  await waitFor(() => expect(a.getNodeMemory).toHaveBeenCalledTimes(2));
  act(() => bus.emit({ type: 'change', taskId: 't1', kind: 'memory' }));
  await waitFor(() => expect(a.getNodeMemory).toHaveBeenCalledTimes(3));
  act(() => bus.emit({ type: 'change', taskId: 'other', nodeId: 'n1', kind: 'memory' }));
  await waitFor(() => expect(a.getNodeMemory).toHaveBeenCalledTimes(4));
});

test("a review card in the conversation names the review node by its key from the snapshot, not by its id", async () => {
  const reviewer = node({ id: '70d8e0fc-1111-2222-3333-444455556666', key: 'k1-review', title: 'Review: 写测试', parentId: 'n1', depth: 2, kind: 'review' });
  const a = api();
  a.getEvents.mockImplementation(async () => ({ events: [{ seq: 1, at: '2026-01-01T00:00:00Z', event: {
    kind: 'review' as const, reviewId: 'r1', round: 1, outcome: 'pass' as const, reviewNodeId: reviewer.id, findings: [], addedFiles: [] } }], nextAfter: null }));
  render(<NodePanel api={a} snapshot={snapshot([master, node(), reviewer])} selectedId="n1" pin={noPin} />);
  expect(await screen.findByText(S.review.summary(S.review.verdict.pass, 1, 'k1-review'))).toBeTruthy();
  expect(screen.queryByText(/70d8e0fc/)).toBeNull();
});

test('the header names what the node owns, and a review node shows its badge and only a message box', () => {
  const owner = node({ owns: { paths: ['src/auth/**'], interfaces: ['auth-api'] } });
  const { unmount } = render(<NodePanel api={api()} snapshot={snapshot([master, owner])} selectedId="n1" pin={noPin} />);
  expect(screen.getByText(S.panel.owns(['src/auth/**'], ['auth-api']))).toBeTruthy();
  expect(S.panel.owns(['src/auth/**'], ['auth-api'])).toBe('负责：src/auth/**；接口：auth-api');
  unmount();
  render(<NodePanel api={api()} snapshot={snapshot([master, node({ kind: 'review' })])} selectedId="n1" pin={noPin} />);
  expect(screen.getByText(S.node.review)).toBeTruthy();
  expect(screen.queryByText(/负责：/)).toBeNull();
  expect(screen.queryByRole('button', { name: S.actions.pause })).toBeNull();
  expect(screen.getByRole('button', { name: S.actions.send })).toBeTruthy();
});

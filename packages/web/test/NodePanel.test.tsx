import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import type { ModelCatalog, RoleView, Route, DiffView, EventsPage, HumanRequestView, NodeView, TaskSnapshot } from '@trellis/api';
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
const catalog: ModelCatalog = {
  claude: {
    models: [
      { value: 'opus', label: 'Opus', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { value: 'haiku', label: 'Haiku', efforts: [], defaultEffort: null },
    ],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'], source: 'builtin',
  },
  codex: { models: [{ value: 'gpt-5', label: 'GPT-5', efforts: ['low', 'medium'], defaultEffort: 'medium' }], efforts: ['low', 'medium', 'high'], source: 'cli' },
};
const api = (diff: DiffView = { text: '', truncated: false }) => ({
  getModels: vi.fn(async () => catalog),
  getEvents: vi.fn(emptyPage), getDiff: vi.fn(async () => diff), getNodeMemory: vi.fn(async () => ({ reads: [], written: [], cards: [] })),
  roles: vi.fn(async (): Promise<{ roles: RoleView[]; routes: Route[] }> => ({
    roles: [
      { name: 'orchestrator', title: '主控', description: '', writablePaths: [], maxAutonomy: 'full' as const, doneCommands: [], review: { enabled: false, vendor: 'other' as const, role: 'reviewer' }, builtin: true, customized: false, master: true },
      { name: 'general-engineer', title: '通用工程师', description: '', writablePaths: [], maxAutonomy: 'full' as const, doneCommands: [], review: { enabled: true, vendor: 'other' as const, role: 'reviewer' }, builtin: true, customized: false, master: false },
      { name: 'reviewer', title: '审查者', description: '', writablePaths: [], maxAutonomy: 'edits' as const, doneCommands: [], review: { enabled: false, vendor: 'other' as const, role: 'reviewer' }, builtin: true, customized: false, master: false },
    ],
    routes: [],
  })),
  rememberMessage: vi.fn(), saveCard: vi.fn(), ignoreCard: vi.fn(), nodeAction: vi.fn(async () => ({ ok: true, text: 'ok' })),
});
const noPin = { pinnedId: null, onPin: () => {}, onUnpin: () => {} };

test('the node header shows model and effort pickers; the account picker is disabled with 账户在下一版提供。', async () => {
  const a = api();
  render(<NodePanel api={a} snapshot={snapshot([master, node({ vendor: 'claude', model: 'opus', effort: 'low' })])} selectedId="n1" pin={noPin} />);
  expect(screen.getByText('写测试')).toBeTruthy();
  expect(screen.getByText(S.vendor.claude)).toBeTruthy();
  expect(screen.getAllByText(S.node.status.running).length).toBeGreaterThan(0);
  expect((screen.getByLabelText(S.panel.role) as HTMLSelectElement).value).toBe('worker');
  await screen.findByRole('option', { name: 'Haiku' });
  const model = screen.getByLabelText(S.panel.model) as HTMLSelectElement;
  expect(model.tagName).toBe('SELECT');
  expect(model.value).toBe('claude|opus');
  expect((screen.getByLabelText(S.panel.effort) as HTMLSelectElement).value).toBe('low');
  const account = screen.getByLabelText(S.panel.account) as HTMLSelectElement;
  expect(account.disabled).toBe(true);
  expect(screen.getByText('账户在下一版提供。')).toBeTruthy();
  expect(screen.queryByText(/换模型重跑/)).toBeNull();
  // the task's CLI list limits the groups
  cleanup();
  const snap = snapshot([master, node({ vendor: 'codex', model: 'gpt-5' })]);
  snap.task.vendors = ['codex'];
  const { container } = render(<NodePanel api={a} snapshot={snap} selectedId="n1" pin={noPin} />);
  await screen.findByRole('option', { name: 'GPT-5' });
  expect(Array.from(container.querySelectorAll('optgroup')).map((g) => g.label)).toEqual(['Codex']);
});

test('changing the model resets an effort the new model does not support', async () => {
  render(<NodePanel api={api()} snapshot={snapshot([master, node({ vendor: 'claude', model: null, effort: 'max' })])} selectedId="n1" pin={noPin} />);
  await screen.findByRole('option', { name: 'Opus' });
  const model = screen.getByLabelText(S.panel.model) as HTMLSelectElement;
  const effort = screen.getByLabelText(S.panel.effort) as HTMLSelectElement;
  expect(effort.value).toBe('max');
  fireEvent.change(model, { target: { value: 'claude|opus' } }); // opus tops out at high
  expect(effort.value).toBe('');
  fireEvent.change(effort, { target: { value: 'high' } });
  fireEvent.change(model, { target: { value: 'claude|' } }); // back to the default model: every effort, high is kept
  expect(effort.value).toBe('high');
  fireEvent.change(model, { target: { value: 'claude|haiku' } }); // haiku takes none
  expect(effort.value).toBe('');
  fireEvent.change(model, { target: { value: 'codex|gpt-5' } });
  expect(screen.getByText(/已修改：/).textContent).toBe('已修改：厂商 Claude → Codex，模型 默认 → gpt-5，强度 max → 默认');
});

test('the settings bar shows after a change and sends only the changed fields; undo restores the node values', async () => {
  const a = api();
  render(<NodePanel api={a} snapshot={snapshot([master, node({ vendor: 'claude', model: 'claude-opus-4-1', status: 'running' })])} selectedId="n1" pin={noPin} />);
  await screen.findByRole('option', { name: 'Opus' });
  expect(screen.queryByRole('button', { name: S.settings.rerun })).toBeNull();
  const model = screen.getByLabelText(S.panel.model) as HTMLSelectElement;
  expect(model.value).toBe('claude|claude-opus-4-1'); // a legacy value stays selectable
  fireEvent.change(screen.getByLabelText(S.panel.effort), { target: { value: 'high' } });
  expect(screen.getByText('已修改：强度 默认 → high')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: S.settings.undo }));
  expect((screen.getByLabelText(S.panel.effort) as HTMLSelectElement).value).toBe('');
  expect(screen.queryByRole('button', { name: S.settings.rerun })).toBeNull();
  fireEvent.change(screen.getByLabelText(S.panel.effort), { target: { value: 'high' } });
  fireEvent.click(screen.getByRole('button', { name: S.settings.retune }));
  await waitFor(() => expect(a.nodeAction).toHaveBeenCalledWith('n1', { action: 'retune', effort: 'high' }));
  await screen.findByText('ok');
});

test('a review node and a superseded version have disabled header pickers with a one-line hint', async () => {
  const a = api();
  const pickers = () => [S.panel.role, S.panel.model, S.panel.effort].map((l) => screen.getByLabelText(l) as HTMLSelectElement);
  const { rerender } = render(<NodePanel api={a} snapshot={snapshot([master, node({ kind: 'review', vendor: 'claude', model: 'opus' })])} selectedId="n1" pin={noPin} />);
  await screen.findByRole('option', { name: 'Haiku' });
  expect(pickers().map((p) => p.disabled)).toEqual([true, true, true]);
  expect(screen.getByText('审查节点的设置不能修改')).toBeTruthy();
  rerender(<NodePanel api={a} snapshot={snapshot([master, node({ superseded: true, vendor: 'claude', model: 'opus' })])} selectedId="n1" pin={noPin} />);
  expect(pickers().map((p) => p.disabled)).toEqual([true, true, true]);
  expect(screen.getByText('这是旧版本，请在最新版本上修改')).toBeTruthy();
  expect(screen.queryByText('审查节点的设置不能修改')).toBeNull();
  rerender(<NodePanel api={a} snapshot={snapshot([master, node({ vendor: 'claude', model: 'opus' })])} selectedId="n1" pin={noPin} />);
  expect(pickers().map((p) => p.disabled)).toEqual([false, false, false]);
  expect(screen.queryByText('这是旧版本，请在最新版本上修改')).toBeNull();
});

test('when the task is not running the pickers can be seen but the settings bar buttons are disabled with the reason', async () => {
  render(<NodePanel api={api()} snapshot={snapshot([master, node({ model: 'gpt-5', status: 'done' })], {}, 'done')} selectedId="n1" pin={noPin} />);
  await screen.findByRole('option', { name: 'GPT-5' });
  fireEvent.change(screen.getByLabelText(S.panel.effort), { target: { value: 'low' } });
  expect((screen.getByRole('button', { name: S.settings.rerun }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: S.settings.retune }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getAllByText(S.actions.notRunning).length).toBeGreaterThan(0);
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

test("the master's role picker is locked and shows 主控", async () => {
  const m = node({ id: 'm', key: 'm', title: '主控节点', parentId: null, depth: 0, role: 'orchestrator', vendor: 'claude', model: null });
  render(<NodePanel api={api()} snapshot={snapshot([m])} selectedId="m" pin={noPin} />);
  const role = screen.getByLabelText(S.panel.role) as HTMLSelectElement;
  await waitFor(() => expect(Array.from(role.options).map((o) => o.textContent)).toEqual(['主控']));
  expect(role.disabled).toBe(true);
  expect(role.value).toBe('orchestrator');
});

test("a worker's role picker does not offer 主控", async () => {
  render(<NodePanel api={api()} snapshot={snapshot([master, node()])} selectedId="n1" pin={noPin} />);
  await screen.findByRole('option', { name: '审查者' });
  expect(screen.queryByRole('option', { name: '主控' })).toBeNull();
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

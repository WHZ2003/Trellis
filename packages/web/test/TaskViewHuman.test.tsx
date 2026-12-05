import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import type { GraphMetricsJson, HumanRequestView, NodeView, PlanSpec, TaskSnapshot } from '@trellis/api';
import { TaskView } from '../src/app/TaskView';
import { S } from '../src/strings';

beforeAll(() => {
  class RO { observe(): void {} unobserve(): void {} disconnect(): void {} }
  vi.stubGlobal('ResizeObserver', RO);
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1; constructor(_t?: string) {} });
});
afterEach(cleanup);

const node = (id: string, over: Partial<NodeView> = {}): NodeView => ({
  id, key: id, title: `节点${id}`, parentId: null, depth: 0, role: 'worker', vendor: 'claude', model: null, status: 'running', version: 1,
  kind: 'work', superseded: false, stale: false, readOnly: false, mayDelegate: false, effort: null, dependsOn: [], gateAttempts: 0, owns: { paths: [], interfaces: [] }, overlaps: [], lost: false, costUsd: null, durationMs: null,
  hasOpenRequest: false, ...over,
});
const plan: PlanSpec = { nodes: [{ key: 'api', title: '接口', goal: 'g', deliverables: 'd', doneCommands: ['t'] }] };
const planReview: HumanRequestView = { id: 'pr', nodeId: 'm', kind: 'plan_review', approvalKind: null, detail: { plan, estimateUsd: 3 },
  status: 'open', createdAt: '' };
const finalMerge: HumanRequestView = { id: 'fm', nodeId: null, kind: 'approval', approvalKind: 'final_merge', detail: { text: '合并到 main？' },
  status: 'open', createdAt: '' };
const nodeAsk: HumanRequestView = { id: 'q', nodeId: 'a', kind: 'question', approvalKind: null, detail: { question: '节点的问题' },
  status: 'open', createdAt: '' };
const snap = (requests: HumanRequestView[], status: TaskSnapshot['task']['status'] = 'running', live = status === 'running'): TaskSnapshot => ({
  task: { id: 't1', title: '任务一', status, createdAt: '', finishedAt: null, costUsd: 0, doneNodes: 0, totalNodes: 2,
    repoPath: '/r', targetBranch: null, error: null, mergedToTarget: null, memoryCount: 0, vendors: null, archivedAt: null },
  nodes: [node('m'), node('a', { parentId: 'm', depth: 1 })],
  edges: [{ from: 'm', to: 'a', kind: 'dispatch' }], requests, estimateUsd: 3, live,
});
const mount = (s: TaskSnapshot, over: Record<string, unknown> = {}, panel?: Parameters<typeof TaskView>[0]['panel']) => {
  const api = { getTask: vi.fn(async () => s), respond: vi.fn(async () => ({ ok: true })), cancelTask: vi.fn(async () => ({ ok: true })),
    getMetrics: vi.fn(async () => ({ taskId: 't1' }) as unknown as GraphMetricsJson), ...over };
  render(<TaskView api={api} taskId="t1" onBack={() => {}} {...(panel ? { panel } : {})} />);
  return api;
};

test('an open plan review shows without any selection, with its plan drawn as pending cards that cannot be selected', async () => {
  const seen: (string | null)[] = [];
  const api = mount(snap([planReview]), {}, (_s, sel) => { seen.push(sel); return <p>panel</p>; });
  expect(await screen.findByRole('region', { name: S.plan.title })).toBeTruthy();
  expect(screen.getByLabelText(S.plan.cell(S.plan.col.key, 1))).toBeTruthy();
  const pending = await screen.findByRole('button', { name: S.node.aria('接口', S.node.status.pending) });
  expect(pending.closest('.node-card')!.classList.contains('is-pending')).toBe(true);
  fireEvent.click(pending);
  expect(seen.every((s) => s === null)).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: S.plan.start }));
  await waitFor(() => expect(api.respond).toHaveBeenCalledWith('pr', { decision: 'approve', plan }));
});

test('without a plan review there is no plan section and no pending card', async () => {
  mount(snap([]));
  await screen.findByRole('button', { name: /节点a/ });
  expect(screen.queryByRole('region', { name: S.plan.title })).toBeNull();
});

test('a request without a node is shown at task level whatever is selected; node requests are left to the panel', async () => {
  const api = mount(snap([finalMerge, nodeAsk]), {}, () => <p>panel</p>);
  const area = await screen.findByRole('region', { name: S.requests.taskLevel });
  expect(area.textContent).toContain('合并到 main？');
  expect(area.textContent).not.toContain('节点的问题');
  fireEvent.click(screen.getByRole('button', { name: /节点a/ }));
  expect(screen.getByRole('region', { name: S.requests.taskLevel })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: S.requests.approve }));
  await waitFor(() => expect(api.respond).toHaveBeenCalledWith('fm', { approved: true }));
});

test('the bar offers cancel while running, and the metrics toggle swaps the workspace for the metrics page', async () => {
  const metrics = { taskId: 't1', mode: 'graph', status: 'running', durationMs: 1000, error: null, mergedToTarget: false, keptWorktrees: false,
    summary: null, totals: { turns: 1, inputTokens: 2, outputTokens: 3, cachedInputTokens: 0, costUsd: null, toolCalls: 0, fileChanges: 0 },
    counters: { humanNudges: 0, userInterventions: 0, kernelNudges: 0, autoApprovals: 0, askHuman: 0, gateFailures: 0, mergeConflicts: 0,
      reworks: 0, stalls: 0, replans: 0, nodesAdded: 0 }, memory: { hits: 0, recurrences: 0, writes: 0, draftCostUsd: null }, ownership: { overlaps: 0 }, channels: { asks: 0, answered: 0, refused: 0, failed: 0, provisionalDecisions: 0, repeated: [] }, waitCycles: 0, depth: { max: 0, byDepth: [] }, review: { enabled: false, rounds: 0, flagged: 0, errors: 0, pairs: [] }, nodes: [] } satisfies GraphMetricsJson;
  const api = mount(snap([]), { getMetrics: vi.fn(async () => metrics) });
  expect(await screen.findByRole('button', { name: S.taskBar.cancel })).toBeTruthy();
  const toggle = screen.getByRole('button', { name: S.taskBar.metrics });
  expect(toggle.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(toggle);
  expect(await screen.findByRole('heading', { name: S.metrics.title })).toBeTruthy();
  expect(api.getMetrics).toHaveBeenCalledWith('t1');
  expect(screen.queryByRole('separator')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: S.taskBar.metrics }));
  expect(screen.queryByRole('heading', { name: S.metrics.title })).toBeNull();
  expect(screen.getByRole('separator')).toBeTruthy();
});

test('a finished task has no cancel button', async () => {
  mount(snap([], 'done'));
  await screen.findByText('任务一');
  expect(screen.queryByRole('button', { name: S.taskBar.cancel })).toBeNull();
});

test('F4a: a task this service does not run shows as interrupted, and its requests cannot be answered here', async () => {
  const api = mount(snap([planReview, finalMerge], 'running', false));
  expect(await screen.findByText(S.status.interrupted)).toBeTruthy();
  expect(screen.queryByRole('button', { name: S.taskBar.cancel })).toBeNull();
  const start = screen.getByRole('button', { name: S.plan.start }) as HTMLButtonElement;
  const approve = screen.getByRole('button', { name: S.requests.approve }) as HTMLButtonElement;
  expect(start.disabled).toBe(true);
  expect(approve.disabled).toBe(true);
  expect((screen.getByRole('button', { name: S.requests.reject }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(approve);
  expect(api.respond).not.toHaveBeenCalled();
});

test('the earliest plan review is shown; a sub-plan names its node and its cards hang under that node', async () => {
  const sub: PlanSpec = { nodes: [{ key: 'g1', title: '孙子', goal: 'g', deliverables: 'd', doneCommands: ['t'] }] };
  const subReview: HumanRequestView = { id: 'sr', nodeId: 'a', kind: 'plan_review', approvalKind: null, detail: { plan: sub, estimateUsd: 1 },
    status: 'open', createdAt: '2026-01-01T00:00:00Z' };
  const later: HumanRequestView = { ...planReview, createdAt: '2026-01-02T00:00:00Z' };
  mount(snap([later, subReview]));
  expect(await screen.findByRole('heading', { name: S.plan.subTitle('a') })).toBeTruthy();
  expect(await screen.findByRole('button', { name: S.node.aria('孙子', S.node.status.pending) })).toBeTruthy(); // React Flow mounts its cards after its first render
});

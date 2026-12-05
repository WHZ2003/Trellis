import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import type { NodeView, TaskSnapshot } from '@trellis/api';
import { TaskView } from '../src/app/TaskView';
import { GraphPane } from '../src/graph/GraphPane';
import { S } from '../src/strings';

beforeAll(() => {
  // React Flow measures with these; jsdom has neither.
  class RO { observe(): void {} unobserve(): void {} disconnect(): void {} }
  vi.stubGlobal('ResizeObserver', RO);
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1; constructor(_t?: string) {} });
});
afterEach(cleanup);

const node = (id: string, over: Partial<NodeView> = {}): NodeView => ({
  id, key: id, title: `节点${id}`, parentId: null, depth: 0, role: 'worker', vendor: 'claude', model: null, status: 'queued', version: 1,
  kind: 'work', superseded: false, stale: false, readOnly: false, mayDelegate: false, effort: null, dependsOn: [], gateAttempts: 0, owns: { paths: [], interfaces: [] }, overlaps: [], lost: false, costUsd: null, durationMs: null,
  hasOpenRequest: false, ...over,
});
const snapshot = {
  task: { id: 't1', title: '任务一', status: 'running', createdAt: '', finishedAt: null, costUsd: 0, doneNodes: 0, totalNodes: 2,
    repoPath: '/r', targetBranch: null, error: null, mergedToTarget: null, memoryCount: 0, vendors: null, archivedAt: null },
  nodes: [node('m'), node('a', { parentId: 'm', depth: 1 })],
  edges: [{ from: 'm', to: 'a', kind: 'dispatch' }], requests: [], estimateUsd: null, live: true,
} satisfies TaskSnapshot;

test('task view draws the graph, selects a node and collapses its children', async () => {
  const seen: (string | null)[] = [];
  render(<TaskView api={{ getTask: async () => snapshot } as never} taskId="t1" onBack={() => {}}
    panel={(_s, sel) => { seen.push(sel); return <p>{sel ?? '-'}</p>; }} />);
  expect(await screen.findByRole('button', { name: /节点a/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /节点a/ }));
  expect(seen.at(-1)).toBe('a');
  fireEvent.click(screen.getByRole('button', { name: S.node.collapse }));
  expect(screen.queryByRole('button', { name: /节点a/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: S.node.expand }));
  expect(screen.getByRole('button', { name: /节点a/ })).toBeTruthy();
});

test('graph cards take real pointer events (React Flow must not turn them off)', () => {
  // Our cards are neither selectable nor draggable, so React Flow's wrapper would set pointer-events: none and a real
  // mouse click would fall through to the pane (jsdom's click events ignore that; the computed style does not).
  render(<GraphPane nodes={[node('m'), node('a', { parentId: 'm', depth: 1 })]} edges={[{ from: 'm', to: 'a', kind: 'dispatch' }]}
    pendingNodes={[node('p', { parentId: 'a', depth: 2, status: 'pending' })]} pendingEdges={[{ from: 'a', to: 'p', kind: 'dispatch' }]}
    selectedId={null} onSelect={() => {}} />);
  const cards = screen.getAllByRole('button', { name: /^节点/ });
  expect(cards).toHaveLength(3);
  expect(screen.getByRole('button', { name: S.node.aria('节点p', S.node.status.pending) })).toBeTruthy();
  for (const b of [...cards, ...screen.getAllByRole('button', { name: S.node.collapse })]) {
    expect(getComputedStyle(b).pointerEvents).not.toBe('none');
  }
});

test('a review node shows a review badge on the graph', () => {
  render(<GraphPane nodes={[node('a'), node('r', { parentId: 'a', depth: 1, kind: 'review' })]}
    edges={[{ from: 'a', to: 'r', kind: 'review' }]} selectedId={null} onSelect={() => {}} />);
  expect(screen.getByText(S.node.review)).toBeTruthy();
});

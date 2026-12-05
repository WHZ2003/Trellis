import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type { NodeView } from '@trellis/api';
import { GraphPane } from '../src/graph/GraphPane';

// jsdom has no layout, so the viewport React Flow computes cannot be observed; the call to fitView can.
const { fitView } = vi.hoisted(() => ({ fitView: vi.fn(async () => true) }));
vi.mock('@xyflow/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xyflow/react')>();
  return { ...actual, useReactFlow: () => ({ ...actual.useReactFlow(), fitView }) };
});

beforeAll(() => {
  class RO { observe(): void {} unobserve(): void {} disconnect(): void {} }
  vi.stubGlobal('ResizeObserver', RO);
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1; constructor(_t?: string) {} });
});
beforeEach(() => { fitView.mockClear(); });
afterEach(cleanup);

const node = (id: string, over: Partial<NodeView> = {}): NodeView => ({
  id, key: id, title: `节点${id}`, parentId: null, depth: 0, role: 'worker', vendor: 'claude', model: null, status: 'running', version: 1,
  kind: 'work', superseded: false, stale: false, readOnly: false, mayDelegate: false, effort: null, dependsOn: [], gateAttempts: 0, owns: { paths: [], interfaces: [] }, overlaps: [], lost: false, costUsd: null, durationMs: null,
  hasOpenRequest: false, ...over,
});
const edges = [{ from: 'm', to: 'a', kind: 'dispatch' as const }];

test('F6: the graph refits when nodes appear (pending plan cards, new nodes), not on every refresh', () => {
  const pane = (props: Partial<Parameters<typeof GraphPane>[0]> = {}) => (
    <GraphPane nodes={[node('m'), node('a', { parentId: 'm', depth: 1 })]} edges={edges} selectedId={null} onSelect={() => {}} {...props} />
  );
  const { rerender } = render(pane());
  expect(fitView).not.toHaveBeenCalled(); // the first fit is React Flow's own (the fitView prop)

  // A refresh: new objects, other statuses and costs, another selection; the same nodes on screen.
  rerender(pane({ nodes: [node('m', { status: 'waiting_input' }), node('a', { parentId: 'm', depth: 1, costUsd: 1 })], selectedId: 'a' }));
  expect(fitView).not.toHaveBeenCalled();

  // The plan under review is drawn as pending cards: they must come into view.
  const pendingNodes = [node('plan:x', { parentId: 'm', depth: 1, status: 'pending' })];
  const pendingEdges = [{ from: 'm', to: 'plan:x', kind: 'dispatch' as const }];
  rerender(pane({ pendingNodes, pendingEdges }));
  expect(fitView).toHaveBeenCalledTimes(1);
  rerender(pane({ pendingNodes: [...pendingNodes], pendingEdges }));
  expect(fitView).toHaveBeenCalledTimes(1);

  // The plan was approved: real nodes replace the pending cards.
  rerender(pane({ nodes: [node('m'), node('a', { parentId: 'm', depth: 1 }), node('x', { parentId: 'm', depth: 1 })],
    edges: [...edges, { from: 'm', to: 'x', kind: 'dispatch' }] }));
  expect(fitView).toHaveBeenCalledTimes(2);
});

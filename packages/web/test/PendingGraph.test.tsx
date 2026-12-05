import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import type { NodeView, PlanSpec } from '@trellis/api';
import { GraphPane } from '../src/graph/GraphPane';
import { isPendingId, parsePlanDetail, pendingGraph } from '../src/plan/planGraph';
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
const plan: PlanSpec = {
  nodes: [
    { key: 'api', title: '接口', goal: 'g', deliverables: 'd', doneCommands: ['t'], vendor: 'codex', role: 'backend' },
    { key: 'ui', title: '界面', goal: 'g', deliverables: 'd', doneCommands: ['t'], dependsOn: ['api', 'old'], readOnly: true },
  ],
};

test('pending nodes get ids that cannot collide with real ones, hang off the master and carry the plan fields', () => {
  const real = [node('m'), node('old', { parentId: 'm', depth: 1, key: 'old' }), node('old-v1', { parentId: 'm', key: 'old', superseded: true })];
  const g = pendingGraph(plan, real)!;
  expect(g.nodes.map((n) => n.id)).toEqual(['plan:api', 'plan:ui']);
  expect(real.some((n) => g.nodes.some((p) => p.id === n.id))).toBe(false);
  expect(g.nodes.every((n) => n.status === 'pending' && n.parentId === 'm' && n.depth === 1 && n.version === 1)).toBe(true);
  expect(g.nodes[0]).toMatchObject({ key: 'api', title: '接口', vendor: 'codex', role: 'backend', readOnly: false });
  expect(g.nodes[1]).toMatchObject({ key: 'ui', vendor: 'claude', readOnly: true }); // no vendor in the plan: the master's
  expect(g.edges).toContainEqual({ from: 'm', to: g.nodes[0]!.id, kind: 'dispatch' });
  expect(g.edges).toContainEqual({ from: 'm', to: g.nodes[1]!.id, kind: 'dispatch' });
  // depends_on runs from the dependent to what it depends on; a key of an existing sibling points at that real node
  expect(g.edges).toContainEqual({ from: g.nodes[1]!.id, to: g.nodes[0]!.id, kind: 'depends_on' });
  expect(g.edges).toContainEqual({ from: g.nodes[1]!.id, to: 'old', kind: 'depends_on' });
  expect(g.edges).toHaveLength(4);
});

test('isPendingId tells placeholder ids from real ones, and the builder needs a master', () => {
  expect(isPendingId('plan:api')).toBe(true);
  expect(isPendingId('n_123')).toBe(false);
  expect(pendingGraph(plan, [])).toBeNull();
  expect(pendingGraph(plan, [node('a', { parentId: 'm' })])).toBeNull();
});

test('parsePlanDetail reads plan, estimate and errors, and refuses anything else', () => {
  expect(parsePlanDetail({ plan, estimateUsd: 2, errors: ['x'] })).toEqual({ plan, estimateUsd: 2, errors: ['x'] });
  expect(parsePlanDetail({ plan, estimateUsd: null })).toEqual({ plan, estimateUsd: null, errors: [] });
  expect(parsePlanDetail({ plan, estimateUsd: 'x', errors: [1, 'y'] })).toEqual({ plan, estimateUsd: null, errors: ['y'] });
  expect(parsePlanDetail({ estimateUsd: 1 })).toBeNull();
  expect(parsePlanDetail({ plan: { nodes: 'x' } })).toBeNull();
  expect(parsePlanDetail(null)).toBeNull();
});

test('GraphPane draws pending nodes as dashed cards beside the real ones, and clicking one selects nothing', () => {
  const real = [node('m'), node('a', { parentId: 'm', depth: 1 })];
  const g = pendingGraph(plan, real)!;
  const onSelect = vi.fn();
  render(<GraphPane nodes={real} edges={[{ from: 'm', to: 'a', kind: 'dispatch' }]} selectedId={null} onSelect={onSelect}
    pendingNodes={g.nodes} pendingEdges={g.edges} />);
  const pending = screen.getByRole('button', { name: S.node.aria('接口', S.node.status.pending) });
  expect(pending.closest('.node-card')!.classList.contains('is-pending')).toBe(true);
  expect(screen.getByRole('button', { name: S.node.aria('界面', S.node.status.pending) })).toBeTruthy();
  fireEvent.click(pending);
  expect(onSelect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /节点a/ }));
  expect(onSelect).toHaveBeenCalledWith('a');
});

test("a sub-plan's pending cards hang under the node that submitted it", () => {
  const real = [node('m'), node('lead', { parentId: 'm', depth: 1, mayDelegate: true, vendor: 'codex' })];
  const g = pendingGraph(plan, real, 'lead')!;
  expect(g.nodes.every((n) => n.parentId === 'lead' && n.depth === 2)).toBe(true);
  expect(g.nodes[1]).toMatchObject({ key: 'ui', vendor: 'codex' }); // no vendor in the plan: the submitter's
  expect(g.edges.filter((e) => e.kind === 'dispatch')).toEqual([
    { from: 'lead', to: 'plan:api', kind: 'dispatch' }, { from: 'lead', to: 'plan:ui', kind: 'dispatch' },
  ]);
  // no node id, or one that is not a live node: the master's
  expect(pendingGraph(plan, real, null)!.nodes.every((n) => n.parentId === 'm' && n.depth === 1)).toBe(true);
  expect(pendingGraph(plan, real, 'gone')!.nodes.every((n) => n.parentId === 'm')).toBe(true);
});

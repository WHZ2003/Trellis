import { expect, test } from 'vitest';
import type { NodeView } from '@trellis/api';
import { layoutGraph, NODE_HEIGHT, NODE_WIDTH } from '../src/graph/layout';

const node = (id: string, over: Partial<NodeView> = {}): NodeView => ({
  id, key: id, title: id, parentId: null, depth: 0, role: 'worker', vendor: 'claude', model: null, status: 'queued', version: 1,
  kind: 'work', superseded: false, stale: false, readOnly: false, mayDelegate: false, effort: null, dependsOn: [], gateAttempts: 0, owns: { paths: [], interfaces: [] }, overlaps: [], lost: false, costUsd: null, durationMs: null,
  hasOpenRequest: false, ...over,
});

const master = node('m');
const a = node('a', { parentId: 'm', depth: 1 });
const b = node('b', { parentId: 'm', depth: 1, dependsOn: ['a'] });
const a1 = node('a1', { parentId: 'a', depth: 2 });
const edges = [
  { from: 'm', to: 'a', kind: 'dispatch' as const }, { from: 'm', to: 'b', kind: 'dispatch' as const },
  { from: 'a', to: 'a1', kind: 'dispatch' as const }, { from: 'b', to: 'a', kind: 'depends_on' as const },
];
const pos = (r: ReturnType<typeof layoutGraph>, id: string) => r.nodes.find((n) => n.id === id)!;

test('a parent is laid out above its child and siblings do not overlap', () => {
  const r = layoutGraph([master, a, b, a1], edges, new Set());
  expect(pos(r, 'm').y + NODE_HEIGHT).toBeLessThanOrEqual(pos(r, 'a').y);
  expect(pos(r, 'a').y + NODE_HEIGHT).toBeLessThanOrEqual(pos(r, 'a1').y);
  expect(Math.abs(pos(r, 'a').x - pos(r, 'b').x)).toBeGreaterThanOrEqual(NODE_WIDTH);
});

test('collapsing a node hides all its descendants and every edge touching them', () => {
  const r = layoutGraph([master, a, b, a1], edges, new Set(['m']));
  expect(r.nodes.map((n) => n.id)).toEqual(['m']);
  expect(r.edges).toEqual([]);
  const r2 = layoutGraph([master, a, b, a1], edges, new Set(['a']));
  expect(r2.nodes.map((n) => n.id).sort()).toEqual(['a', 'b', 'm']);
  expect(r2.edges.some((e) => e.from === 'a1' || e.to === 'a1')).toBe(false);
  expect(r2.edges).toHaveLength(3);
});

test('superseded versions and their edges are hidden', () => {
  const old = node('a-old', { parentId: 'm', depth: 1, superseded: true });
  const a2 = node('a', { parentId: 'm', depth: 1, version: 2 });
  const r = layoutGraph([master, old, a2], [...edges.slice(0, 1), { from: 'm', to: 'a-old', kind: 'dispatch' }], new Set());
  expect(r.nodes.map((n) => n.id).sort()).toEqual(['a', 'm']);
  expect(r.edges.map((e) => e.to)).toEqual(['a']);
});

test('a dependency edge points from the dependency to the dependent; dispatch edges go parent to child', () => {
  const r = layoutGraph([master, a, b], edges, new Set());
  const dep = r.edges.find((e) => e.kind === 'depends_on')!;
  expect(dep.from).toBe('a');
  expect(dep.to).toBe('b');
  const disp = r.edges.find((e) => e.kind === 'dispatch' && e.to === 'a')!;
  expect(disp.from).toBe('m');
  expect(new Set(r.edges.map((e) => e.id)).size).toBe(r.edges.length);
});

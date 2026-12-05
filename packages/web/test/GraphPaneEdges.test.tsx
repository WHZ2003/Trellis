import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { NodeView } from '@trellis/api';
import { GraphPane } from '../src/graph/GraphPane';

// jsdom cannot measure nodes, so React Flow draws no edges there: stand in for it and list the edges it is given.
vi.mock('@xyflow/react', async (orig) => ({
  ...(await orig<typeof import('@xyflow/react')>()),
  ReactFlow: ({ edges }: { edges: { id: string; className?: string }[] }) => (
    <div>{edges.map((e) => <i key={e.id} data-edge={e.id} className={e.className} />)}</div>
  ),
}));
afterEach(cleanup);

const node = (id: string, over: Partial<NodeView> = {}): NodeView => ({
  id, key: id, title: id, parentId: null, depth: 0, role: 'worker', kind: 'work', vendor: 'claude', model: null, status: 'queued', version: 1,
  superseded: false, stale: false, readOnly: false, mayDelegate: false, effort: null, dependsOn: [], gateAttempts: 0, owns: { paths: [], interfaces: [] }, overlaps: [], lost: false,
  costUsd: null, durationMs: null, hasOpenRequest: false, ...over,
});

test('a review node shows a review badge and its edge is drawn as a review edge', () => {
  const { container } = render(<GraphPane nodes={[node('a'), node('r', { parentId: 'a', depth: 1, kind: 'review' }), node('b', { parentId: 'a', depth: 1 })]}
    edges={[{ from: 'a', to: 'r', kind: 'review' }, { from: 'a', to: 'b', kind: 'dispatch' }]} selectedId={null} onSelect={() => {}} />);
  expect(container.querySelectorAll('.edge-review')).toHaveLength(1);
  expect(container.querySelector('.edge-review')?.getAttribute('data-edge')).toBe('review:a->r');
  expect(container.querySelectorAll('.edge-dispatch')).toHaveLength(1);
});

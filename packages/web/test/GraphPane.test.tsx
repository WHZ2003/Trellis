import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import type { NodeView, TaskSnapshot } from '@trellis/api';
import { TaskView } from '../src/app/TaskView';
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
  superseded: false, stale: false, readOnly: false, dependsOn: [], gateAttempts: 0, costUsd: null, durationMs: null,
  hasOpenRequest: false, ...over,
});
const snapshot = {
  task: { id: 't1', title: '任务一', status: 'running', createdAt: '', finishedAt: null, costUsd: 0, doneNodes: 0, totalNodes: 2,
    repoPath: '/r', targetBranch: null, error: null, mergedToTarget: null },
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

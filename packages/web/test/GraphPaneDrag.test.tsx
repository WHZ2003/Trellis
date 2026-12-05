import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, test, vi, type MockInstance } from 'vitest';
import type { NodeView, TaskSnapshot } from '@trellis/api';
import { TaskView } from '../src/app/TaskView';
import { GraphPane, type GraphPaneProps } from '../src/graph/GraphPane';
import { S } from '../src/strings';

beforeAll(() => {
  // React Flow measures with these; jsdom has neither.
  class RO { observe(): void {} unobserve(): void {} disconnect(): void {} }
  vi.stubGlobal('ResizeObserver', RO);
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1; constructor(_t?: string) {} });
});
// A real pane size, so a drag well inside it does not set off React Flow's edge auto-pan (with jsdom's 0×0 boxes every
// pointer position is at the edge). The auto-pan test takes it away again.
let paneBox: MockInstance<() => DOMRect>;
beforeEach(() => {
  paneBox = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(
    { x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800, toJSON: () => ({}) });
});
afterEach(() => { cleanup(); paneBox.mockRestore(); });

const node = (id: string, over: Partial<NodeView> = {}): NodeView => ({
  id, key: id, title: `节点${id}`, parentId: null, depth: 0, role: 'worker', vendor: 'claude', model: null, status: 'running', version: 1,
  kind: 'work', superseded: false, stale: false, readOnly: false, mayDelegate: false, effort: null, dependsOn: [], gateAttempts: 0, owns: { paths: [], interfaces: [] }, overlaps: [], lost: false, costUsd: null, durationMs: null,
  hasOpenRequest: false, ...over,
});
const nodes = (): NodeView[] => [node('m'), node('a', { parentId: 'm', depth: 1 }), node('b', { parentId: 'm', depth: 1 })];
const edges: GraphPaneProps['edges'] = [{ from: 'm', to: 'a', kind: 'dispatch' }, { from: 'm', to: 'b', kind: 'dispatch' }];

/**
 * A mouse event as a browser makes it. d3-drag listens for the moves and the release on the event's `view`, which
 * jsdom will not take from the test's `window` (it is not jsdom's global proxy here), so the view is set afterwards.
 */
function mouse(target: Element, type: 'mousedown' | 'mousemove' | 'mouseup', x: number, y: number): void {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
  Object.defineProperty(e, 'view', { value: window });
  act(() => { target.dispatchEvent(e); });
}
/** Where React Flow draws a node: its wrapper's `translate(x, y)`. */
const at = (id: string): string => (document.querySelector(`.react-flow__node[data-id="${id}"]`) as HTMLElement).style.transform;
/** A mouse drag on a node's card: the card follows the pointer, so the moves and the release land on it too. */
async function drag(id: string, dx: number, dy: number): Promise<void> {
  const card = screen.getByRole('button', { name: new RegExp(`节点${id}`) });
  mouse(card, 'mousedown', 100, 100);
  mouse(card, 'mousemove', 100 + dx / 2, 100 + dy / 2);
  mouse(card, 'mousemove', 100 + dx, 100 + dy);
  mouse(card, 'mouseup', 100 + dx, 100 + dy);
  // Down and up on the same element: the browser clicks it. React Flow swallows this click after a real drag, and
  // stops swallowing clicks on the next tick.
  fireEvent.click(card);
  await act(() => new Promise((r) => setTimeout(r, 0)));
}

/** Holds the moved positions the way the task view does. */
type XY = { x: number; y: number };
function Harness(props: { nodes: NodeView[]; onMove?: (id: string, p: XY) => void }) {
  const [moved, setMoved] = useState<ReadonlyMap<string, XY>>(new Map());
  return (
    <GraphPane nodes={props.nodes} edges={edges} selectedId={null} onSelect={() => {}} moved={moved}
      onMove={(id, p) => { props.onMove?.(id, p); setMoved((m) => new Map(m).set(id, p)); }} onResetLayout={() => setMoved(new Map())} />
  );
}

test('a dragged node stays where it was dropped across refreshes, and re-layout puts it back', async () => {
  const moves: string[] = [];
  const { rerender } = render(<Harness nodes={nodes()} onMove={(id) => moves.push(id)} />);
  const relayout = screen.getByRole('button', { name: S.node.controls.relayout }) as HTMLButtonElement;
  expect(relayout.disabled).toBe(true); // nothing moved yet
  const laidA = at('a'); const laidM = at('m');

  await drag('a', 80, 60);
  expect(moves).toEqual(['a']); // one commit, on drop
  const droppedA = at('a');
  expect(droppedA).not.toBe(laidA);
  expect(at('m')).toBe(laidM);
  expect(relayout.disabled).toBe(false);

  // A refresh: new node objects, another status; the dropped position is kept.
  rerender(<Harness nodes={nodes().map((n) => (n.id === 'a' ? { ...n, status: 'done' as const } : n))} onMove={(id) => moves.push(id)} />);
  expect(at('a')).toBe(droppedA);

  fireEvent.click(relayout);
  expect(at('a')).toBe(laidA);
  expect(relayout.disabled).toBe(true);
});

test('a move React Flow reports after the drop (edge auto-pan) does not hide the dropped position', async () => {
  paneBox.mockRestore(); // a 0×0 pane: the drag runs auto-pan, which awaits each pan and reports a move after it
  const drops: XY[] = [];
  render(<Harness nodes={nodes()} onMove={(_id, p) => drops.push(p)} />);
  const laidA = at('a');
  await drag('a', 80, 60);
  await act(() => new Promise((r) => setTimeout(r, 100)));
  expect(drops).toHaveLength(1);
  expect(at('a')).toBe(`translate(${drops[0]!.x}px, ${drops[0]!.y}px)`);
  fireEvent.click(screen.getByRole('button', { name: S.node.controls.relayout }));
  expect(at('a')).toBe(laidA);
});

test('a click on a card without moving still selects it and moves nothing', () => {
  const selected: string[] = []; const moved: string[] = [];
  render(<GraphPane nodes={nodes()} edges={edges} selectedId={null} onSelect={(id) => selected.push(id)} moved={new Map()}
    onMove={(id) => moved.push(id)} onResetLayout={() => {}} />);
  const card = screen.getByRole('button', { name: /节点a/ });
  mouse(card, 'mousedown', 100, 100);
  mouse(card, 'mouseup', 100, 100);
  fireEvent.click(card);
  expect(selected).toEqual(['a']);
  expect(moved).toEqual([]);
});

const snapshot = {
  task: { id: 't1', title: '任务一', status: 'running', createdAt: '', finishedAt: null, costUsd: 0, doneNodes: 0, totalNodes: 3,
    repoPath: '/r', targetBranch: null, error: null, mergedToTarget: null, memoryCount: 0, vendors: null, archivedAt: null },
  nodes: nodes(), edges, requests: [], estimateUsd: null, live: true,
} satisfies TaskSnapshot;

test('the task view keeps moved positions while the graph is hidden and shown again', async () => {
  render(<TaskView api={{ getTask: async () => snapshot } as never} taskId="t1" onBack={() => {}} />);
  await screen.findByRole('button', { name: /节点a/ });
  const laidA = at('a');
  await drag('a', 80, 60);
  const droppedA = at('a');
  expect(droppedA).not.toBe(laidA);

  // Maximizing the panel unmounts the graph; restoring draws it again with the node where it was dropped.
  fireEvent.click(screen.getByRole('button', { name: S.taskView.maximize }));
  expect(document.querySelector('.react-flow__node')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: S.taskView.restore }));
  expect(at('a')).toBe(droppedA);

  fireEvent.click(screen.getByRole('button', { name: S.node.controls.relayout }));
  expect(at('a')).toBe(laidA);
});

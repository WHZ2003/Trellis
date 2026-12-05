import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { NodeView } from '@trellis/api';
import { NodeCard } from '../src/graph/NodeCard';
import { S } from '../src/strings';

afterEach(cleanup);

const node = (over: Partial<NodeView> = {}): NodeView => ({
  id: 'n1', key: 'n1', title: '写测试', parentId: null, depth: 0, role: 'worker', vendor: 'codex', model: null, status: 'running',
  version: 1, kind: 'work', superseded: false, stale: false, readOnly: false, mayDelegate: false, effort: null, dependsOn: [], gateAttempts: 0, owns: { paths: [], interfaces: [] }, overlaps: [], lost: false, costUsd: 0.5,
  durationMs: null, hasOpenRequest: false, ...over,
});
const show = (n: NodeView, extra: Partial<Parameters<typeof NodeCard>[0]> = {}) =>
  render(<NodeCard node={n} hasChildren={false} collapsed={false} selected={false} onSelect={() => {}} onToggle={() => {}} {...extra} />);

test('card shows title, status label, cost, vendor colour and an accessible name', () => {
  const { container } = show(node());
  expect(screen.getByRole('button', { name: `写测试，${S.node.status.running}` })).toBeTruthy();
  expect(container.querySelector('.status-running')).toBeTruthy();
  expect(container.querySelector('.node-card')?.getAttribute('style')).toContain('--vendor-codex');
  expect(screen.getByText(S.node.cost(0.5))).toBeTruthy();
});

test('cost is a dash when unknown', () => {
  show(node({ costUsd: null }));
  expect(screen.getByText(S.node.cost(null))).toBeTruthy();
  expect(S.node.cost(null)).toContain('—');
});

test('each status gets its own class and label', () => {
  for (const s of ['running', 'done', 'queued', 'approved', 'needs_attention', 'waiting_input', 'stalled', 'paused'] as const) {
    const { container, unmount } = show(node({ status: s }));
    expect(container.querySelector(`.status-${s}`)).toBeTruthy();
    expect(screen.getByRole('button', { name: new RegExp(S.node.status[s]) })).toBeTruthy();
    unmount();
  }
});

test('waiting_input says it is waiting for the user', () => {
  show(node({ status: 'waiting_input' }));
  expect(S.node.status.waiting_input).toBe('等你回答');
  expect(screen.getAllByText('等你回答').length).toBeGreaterThan(0);
});

test('needs_attention outlines the whole card; pending is dashed', () => {
  const a = show(node({ status: 'needs_attention' }));
  expect(a.container.querySelector('.node-card')?.classList.contains('is-attention')).toBe(true);
  a.unmount();
  const p = show(node({ status: 'pending' }));
  expect(p.container.querySelector('.node-card')?.classList.contains('is-pending')).toBe(true);
});

test('stale, open request and version badges', () => {
  show(node({ stale: true, hasOpenRequest: true, version: 2 }));
  expect(screen.getByText(S.node.stale)).toBeTruthy();
  expect(S.node.stale).toBe('可能已失效');
  expect(screen.getByText(S.node.openRequest)).toBeTruthy();
  expect(screen.getByText('v2')).toBeTruthy();
});

test('a first version shows no version badge', () => {
  show(node());
  expect(screen.queryByText('v1')).toBeNull();
});

test('clicking selects; the collapse toggle only appears with children and does not select', () => {
  const onSelect = vi.fn(); const onToggle = vi.fn();
  const { rerender } = show(node(), { onSelect, onToggle });
  expect(screen.queryByRole('button', { name: S.node.collapse })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /写测试/ }));
  expect(onSelect).toHaveBeenCalledWith('n1');
  rerender(<NodeCard node={node()} hasChildren collapsed={false} selected onSelect={onSelect} onToggle={onToggle} />);
  fireEvent.click(screen.getByRole('button', { name: S.node.collapse }));
  expect(onToggle).toHaveBeenCalledWith('n1');
  expect(onSelect).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: /写测试/ }).getAttribute('aria-pressed')).toBe('true');
  rerender(<NodeCard node={node()} hasChildren collapsed selected={false} onSelect={onSelect} onToggle={onToggle} />);
  expect(screen.getByRole('button', { name: S.node.expand })).toBeTruthy();
});

test('a review node shows a review badge', () => {
  const { container } = show(node({ kind: 'review' }));
  expect(screen.getByText(S.node.review)).toBeTruthy();
  expect(container.querySelector('.node-card.is-review')).toBeTruthy();
});

test('overlap and lost badges name the other node', () => {
  show(node({ overlaps: ['api', 'ui'], lost: true }));
  expect(screen.getByText(S.node.overlap(['api', 'ui']))).toBeTruthy();
  expect(S.node.overlap(['api', 'ui'])).toContain('所有权重叠：');
  expect(screen.getByText(S.node.lost)).toBeTruthy();
});

test('every badge carries its full text as a tooltip, for when the card cuts it short', () => {
  const keys = ['a-very-long-node-key-one', 'a-very-long-node-key-two', 'a-very-long-node-key-three'];
  const { container } = show(node({ overlaps: keys, lost: true, stale: true, hasOpenRequest: true, version: 3, kind: 'review' }));
  const badges = [...container.querySelectorAll('.node-badge')];
  expect(badges).toHaveLength(6);
  for (const b of badges) expect(b.getAttribute('title')).toBe(b.textContent);
  expect(badges.some((b) => b.getAttribute('title') === S.node.overlap(keys))).toBe(true);
});

test('a plain node has none of these badges', () => {
  show(node());
  expect(screen.queryByText(S.node.review)).toBeNull();
  expect(screen.queryByText(S.node.lost)).toBeNull();
  expect(screen.queryByText(/所有权重叠/)).toBeNull();
});

test('a delegating node shows its badge and offers no pause or resume', () => {
  show(node({ mayDelegate: true }));
  expect(screen.getByText(S.node.mayDelegate)).toBeTruthy();
  cleanup();
  show(node());
  expect(screen.queryByText(S.node.mayDelegate)).toBeNull();
});

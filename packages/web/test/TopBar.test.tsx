import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { NodeView, TaskSnapshot } from '@trellis/api';
import { ApiError } from '../src/api/client';
import { countProgress, TaskTopBar } from '../src/app/TopBar';
import { S } from '../src/strings';

afterEach(cleanup);

const node = (id: string, over: Partial<NodeView> = {}): NodeView => ({
  id, key: id, title: id, parentId: 'm', depth: 1, role: 'worker', vendor: 'claude', model: null, status: 'running', version: 1,
  kind: 'work', superseded: false, stale: false, readOnly: false, mayDelegate: false, effort: null, dependsOn: [], gateAttempts: 0, owns: { paths: [], interfaces: [] }, overlaps: [], lost: false, costUsd: null, durationMs: null,
  hasOpenRequest: false, ...over,
});
const snapshot = (over: { status?: TaskSnapshot['task']['status']; nodes?: NodeView[]; costUsd?: number | null; estimateUsd?: number | null;
  error?: string | null; mergedToTarget?: boolean | null; live?: boolean; memoryCount?: number } = {}): TaskSnapshot => ({
  task: { id: 't1', title: '任务一', status: over.status ?? 'running', createdAt: '', finishedAt: null, costUsd: over.costUsd === undefined ? 1.5 : over.costUsd,
    doneNodes: 99, totalNodes: 99, repoPath: '/r', targetBranch: 'main', error: over.error ?? null, mergedToTarget: over.mergedToTarget ?? null, memoryCount: over.memoryCount ?? 0, vendors: null, archivedAt: null },
  nodes: over.nodes ?? [], edges: [], requests: [], estimateUsd: over.estimateUsd === undefined ? 4 : over.estimateUsd,
  live: over.live ?? (over.status ?? 'running') === 'running',
});

test('progress counts done over total, without the master and without superseded versions', () => {
  const nodes = [
    node('m', { parentId: null, status: 'running' }),
    node('a', { status: 'done' }),
    node('b', { status: 'running' }),
    node('b-old', { status: 'done', superseded: true }),
    node('c', { status: 'failed' }),
  ];
  expect(countProgress(nodes)).toEqual({ done: 1, total: 3 });
  expect(countProgress([node('m', { parentId: null, status: 'done' })])).toEqual({ done: 0, total: 0 });
  expect(countProgress([])).toEqual({ done: 0, total: 0 });
});

test('progress leaves review nodes out', () => {
  const nodes = [
    node('m', { parentId: null, status: 'running' }),
    node('a', { status: 'done' }),
    node('a-review', { parentId: 'a', kind: 'review', status: 'done' }),
    node('b', { status: 'running' }),
    node('b-review', { parentId: 'b', kind: 'review', status: 'running' }),
  ];
  expect(countProgress(nodes)).toEqual({ done: 1, total: 2 });
});

test('the bar shows title, progress from the nodes, spent over estimate', () => {
  const nodes = [node('m', { parentId: null, status: 'done' }), node('a', { status: 'done' }), node('b')];
  render(<TaskTopBar snapshot={snapshot({ nodes })} api={{ cancelTask: vi.fn() }} onBack={() => {}} />);
  expect(screen.getByText('任务一')).toBeTruthy();
  expect(screen.getByText(S.taskBar.progress(1, 2))).toBeTruthy();
  expect(screen.getByText('已花 $1.50 / 预估 $4.00')).toBeTruthy();
});

test('unknown cost and estimate show a dash', () => {
  render(<TaskTopBar snapshot={snapshot({ costUsd: null, estimateUsd: null })} api={{ cancelTask: vi.fn() }} onBack={() => {}} />);
  expect(screen.getByText('已花 — / 预估 —')).toBeTruthy();
});

test('cancel asks first, can be backed out of, and cancels only on the explicit confirm', async () => {
  const cancelTask = vi.fn(async () => ({ ok: true }));
  const confirm = vi.spyOn(window, 'confirm');
  render(<TaskTopBar snapshot={snapshot()} api={{ cancelTask }} onBack={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: S.taskBar.cancel }));
  expect(cancelTask).not.toHaveBeenCalled();
  expect(screen.getByText(S.taskBar.cancelAsk)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: S.taskBar.cancelBack }));
  expect(screen.queryByText(S.taskBar.cancelAsk)).toBeNull();
  expect(cancelTask).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: S.taskBar.cancel }));
  fireEvent.click(screen.getByRole('button', { name: S.taskBar.cancelConfirm }));
  await waitFor(() => expect(cancelTask).toHaveBeenCalledWith('t1'));
  expect(confirm).not.toHaveBeenCalled();
  confirm.mockRestore();
});

test('a failed cancel shows the error and goes back to the first step', async () => {
  const cancelTask = vi.fn(async () => { throw new ApiError(500, '取消不了'); });
  render(<TaskTopBar snapshot={snapshot()} api={{ cancelTask }} onBack={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: S.taskBar.cancel }));
  fireEvent.click(screen.getByRole('button', { name: S.taskBar.cancelConfirm }));
  expect((await screen.findByRole('alert')).textContent).toContain('取消不了');
  expect(screen.getByRole('button', { name: S.taskBar.cancel })).toBeTruthy();
});

test('the cancel button is only there while the task is running', () => {
  for (const status of ['done', 'failed', 'canceled'] as const) {
    render(<TaskTopBar snapshot={snapshot({ status })} api={{ cancelTask: vi.fn() }} onBack={() => {}} />);
    expect(screen.queryByRole('button', { name: S.taskBar.cancel })).toBeNull();
    cleanup();
  }
});

test('F2: a failed or canceled task shows why; a done task that was not merged says so, naming the target branch', () => {
  render(<TaskTopBar snapshot={snapshot({ status: 'failed', error: 'master turn failed: boom' })} api={{ cancelTask: vi.fn() }} onBack={() => {}} />);
  expect(screen.getByText(S.taskBar.error('master turn failed: boom'))).toBeTruthy();
  cleanup();
  render(<TaskTopBar snapshot={snapshot({ status: 'canceled', error: 'task timed out' })} api={{ cancelTask: vi.fn() }} onBack={() => {}} />);
  expect(screen.getByText(S.taskBar.error('task timed out'))).toBeTruthy();
  cleanup();
  render(<TaskTopBar snapshot={snapshot({ status: 'done', mergedToTarget: false })} api={{ cancelTask: vi.fn() }} onBack={() => {}} />);
  expect(screen.getByRole('status').textContent).toContain(S.taskBar.notMerged('main'));
  cleanup();
  render(<TaskTopBar snapshot={snapshot({ status: 'done', mergedToTarget: true })} api={{ cancelTask: vi.fn() }} onBack={() => {}} />);
  expect(screen.queryByText(S.taskBar.notMerged('main'), { exact: false })).toBeNull();
  expect(screen.queryByText(/原因/)).toBeNull();
});

test('F4a: a task stored as running that this service does not run shows as interrupted, with no cancel', () => {
  render(<TaskTopBar snapshot={snapshot({ status: 'running', live: false })} api={{ cancelTask: vi.fn() }} onBack={() => {}} />);
  expect(screen.getByText(S.status.interrupted)).toBeTruthy();
  expect(screen.queryByText(S.status.running)).toBeNull();
  expect(screen.getByText(S.taskBar.interruptedHint)).toBeTruthy();
  expect(screen.queryByRole('button', { name: S.taskBar.cancel })).toBeNull();
});

test('TopBar shows the memory count and links to the memory page', () => {
  render(<TaskTopBar snapshot={snapshot({ memoryCount: 7 })} api={{ cancelTask: vi.fn() }} onBack={() => {}} />);
  const link = screen.getByText('共享记忆 7 条').closest('a')!;
  expect(link.getAttribute('href')).toBe('#/memory?task=t1');
});

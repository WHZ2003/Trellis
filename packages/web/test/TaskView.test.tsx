import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { TaskSnapshot } from '@trellis/api';
import { clampPanelWidth, DEFAULT_PANEL_WIDTH, MIN_GRAPH_WIDTH, MIN_PANEL_WIDTH, TaskView } from '../src/app/TaskView';
import { S } from '../src/strings';

const snapshot = {
  task: { id: 't1', title: '任务一', status: 'running', createdAt: '', finishedAt: null, costUsd: 1.5, doneNodes: 1, totalNodes: 3,
    repoPath: '/r', targetBranch: null, error: null, mergedToTarget: null, memoryCount: 0, vendors: null, archivedAt: null },
  nodes: [], edges: [], requests: [], estimateUsd: null, live: true,
} satisfies TaskSnapshot;

beforeEach(() => { window.localStorage.clear(); });
afterEach(cleanup);

test('task view shows the frame, keeps the panel width on keys and maximizes the panel', async () => {
  render(<TaskView api={{ getTask: async () => snapshot } as never} taskId="t1" onBack={() => {}} />);
  expect(await screen.findByText('任务一')).toBeTruthy();
  expect(screen.getByText(S.taskView.graphPlaceholder)).toBeTruthy();
  expect(screen.getByText(S.taskView.panelPlaceholder)).toBeTruthy();

  const splitter = screen.getByRole('separator');
  expect(splitter.getAttribute('aria-valuenow')).toBe(String(DEFAULT_PANEL_WIDTH));
  fireEvent.keyDown(splitter, { key: 'ArrowLeft' });
  const wider = Number(splitter.getAttribute('aria-valuenow'));
  expect(wider).toBeGreaterThan(DEFAULT_PANEL_WIDTH);
  expect(window.localStorage.getItem('trellis.panelWidth')).toBe(String(wider));

  fireEvent.click(screen.getByRole('button', { name: S.taskView.maximize }));
  expect(screen.queryByRole('separator')).toBeNull();
  expect(screen.queryByText(S.taskView.graphPlaceholder)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: S.taskView.restore }));
  expect(screen.getByRole('separator')).toBeTruthy();
});

test('task view survives blocked storage', async () => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
  try {
    render(<TaskView api={{ getTask: async () => snapshot } as never} taskId="t1" onBack={() => {}} />);
    const splitter = await screen.findByRole('separator');
    fireEvent.keyDown(splitter, { key: 'ArrowRight' });
    expect(Number(splitter.getAttribute('aria-valuenow'))).toBeLessThan(DEFAULT_PANEL_WIDTH);
  } finally { vi.restoreAllMocks(); }
});

test('clampPanelWidth keeps both minimum widths', () => {
  expect(clampPanelWidth(100, 1200)).toBe(MIN_PANEL_WIDTH);
  expect(clampPanelWidth(5000, 1200)).toBe(1200 - MIN_GRAPH_WIDTH);
  expect(clampPanelWidth(500, 1200)).toBe(500);
});

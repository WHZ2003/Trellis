import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { GraphMetricsJson } from '@trellis/api';
import { MetricsView } from '../src/metrics/MetricsView';
import { S } from '../src/strings';

afterEach(cleanup);

const metrics: GraphMetricsJson = {
  taskId: 't1', mode: 'graph', status: 'done', durationMs: 12_500, error: null, mergedToTarget: true, keptWorktrees: false, summary: null,
  totals: { turns: 7, inputTokens: 1000, outputTokens: 200, cachedInputTokens: 50, costUsd: 0.75, toolCalls: 9, fileChanges: 3 },
  counters: { humanNudges: 2, userInterventions: 4, kernelNudges: 1, autoApprovals: 0, askHuman: 1, gateFailures: 3, mergeConflicts: 0,
    reworks: 2, stalls: 1, replans: 1, nodesAdded: 5 },
  memory: { hits: 0, recurrences: 0, writes: 0, draftCostUsd: null },
  ownership: { overlaps: 0 }, channels: { asks: 0, answered: 0, refused: 0, failed: 0, provisionalDecisions: 0, repeated: [] }, waitCycles: 0, depth: { max: 0, byDepth: [] }, review: { enabled: false, rounds: 0, flagged: 0, errors: 0, pairs: [] },
  nodes: [
    { nodeId: 'n1', key: 'master', title: '主节点', parentId: null, depth: 0, vendor: 'claude', model: 'opus', version: 1, status: 'done', gateAttempts: 0,
      metrics: { durationMs: 4000, turns: 3, inputTokens: 600, outputTokens: 100, cachedInputTokens: 10, costUsd: 0.5, toolCalls: 4, fileChanges: 0 } },
    { nodeId: 'n2', key: 'api', title: '接口', parentId: 'n1', depth: 1, vendor: 'codex', model: null, version: 2, status: 'failed', gateAttempts: 1,
      metrics: { durationMs: 8000, turns: 4, inputTokens: 400, outputTokens: 100, cachedInputTokens: 40, costUsd: null, toolCalls: 5, fileChanges: 3 } },
  ],
};

test('lists totals, every counter (new ones included) and each node', async () => {
  const getMetrics = vi.fn(async () => metrics);
  render(<MetricsView api={{ getMetrics }} taskId="t1" />);
  expect(await screen.findByRole('heading', { name: S.metrics.title })).toBeTruthy();
  expect(getMetrics).toHaveBeenCalledWith('t1');

  const row = (label: string) => screen.getByText(label).closest('tr')!;
  expect(within(row(S.metrics.counter.userInterventions)).getByText('4')).toBeTruthy();
  expect(within(row(S.metrics.counter.humanNudges)).getByText('2')).toBeTruthy();
  expect(within(row(S.metrics.counter.nodesAdded)).getByText('5')).toBeTruthy();
  expect(within(row(S.metrics.total.inputTokens)).getByText('1000')).toBeTruthy();
  expect(within(row(S.metrics.total.costUsd)).getByText('$0.75')).toBeTruthy();

  const master = screen.getByText('主节点').closest('tr')!;
  expect(within(master).getByText('$0.50')).toBeTruthy();
  const api = screen.getByText('接口').closest('tr')!;
  expect(within(api).getAllByText(S.metrics.none)).toHaveLength(2); // unknown model and cost
  expect(within(api).getByText('v2')).toBeTruthy();
});

test('shows a load failure', async () => {
  render(<MetricsView api={{ getMetrics: async () => { throw new Error('无法读取'); } }} taskId="t1" />);
  expect((await screen.findByRole('alert')).textContent).toContain('无法读取');
});

test('PF2: shows the memory row: hits, recurrences, writes and the draft cost', async () => {
  render(<MetricsView api={{ getMetrics: async () => ({ ...metrics, memory: { hits: 5, recurrences: 2, writes: 3, draftCostUsd: 0.12 } }) }} taskId="t1" />);
  await screen.findByRole('heading', { name: S.metrics.memory.title });
  const row = (label: string) => screen.getByText(label).closest('tr')!;
  expect(within(row(S.metrics.memory.hits)).getByText('5')).toBeTruthy();
  expect(within(row(S.metrics.memory.recurrences)).getByText('2')).toBeTruthy();
  expect(within(row(S.metrics.memory.writes)).getByText('3')).toBeTruthy();
  expect(within(row(S.metrics.memory.draftCostUsd)).getByText('$0.12')).toBeTruthy();
});

test('PF2: an unknown draft cost shows a dash', async () => {
  render(<MetricsView api={{ getMetrics: async () => metrics }} taskId="t1" />);
  await screen.findByRole('heading', { name: S.metrics.memory.title });
  expect(within(screen.getByText(S.metrics.memory.draftCostUsd).closest('tr')!).getByText(S.metrics.none)).toBeTruthy();
});

test('the metrics view shows review, question and ownership rows', async () => {
  const pair = { author: 'claude:opus', reviewer: 'codex:gpt', firstRounds: 4, flagged: 1, disagreementRate: 0.25, reds: 1, userTrue: 0, userFalse: 0 };
  const m: GraphMetricsJson = {
    ...metrics, ownership: { overlaps: 3 },
    channels: { asks: 6, answered: 3, refused: 2, failed: 1, provisionalDecisions: 4, repeated: [{ from: 'ui', to: 'api', count: 3 }] },
    review: { enabled: true, rounds: 5, flagged: 2, errors: 1, pairs: [pair, { ...pair, author: 'claude:sonnet', firstRounds: 4, flagged: 2 }] },
  };
  render(<MetricsView api={{ getMetrics: async () => m }} taskId="t1" />);
  await screen.findByRole('heading', { name: S.metrics.title });
  const row = (label: string) => {
    const hit = screen.getAllByText(label).map((el) => el.closest('tr')!).find((tr) => !tr.closest('.plan-table-wrap'));
    return hit!; // the per-node table (inside .plan-table-wrap) has a status column of its own
  };
  expect(within(row(S.metrics.review.rounds)).getByText('5')).toBeTruthy();
  expect(within(row(S.metrics.review.flagged)).getByText('2')).toBeTruthy();
  expect(within(row(S.metrics.review.errors)).getByText('1')).toBeTruthy();
  expect(within(row(S.metrics.review.rate)).getByText('38%')).toBeTruthy(); // 3 of 8 first rounds
  expect(within(row(S.metrics.channels.asks)).getByText('6')).toBeTruthy();
  expect(within(row(S.metrics.channels.answered)).getByText('3')).toBeTruthy();
  expect(within(row(S.metrics.channels.refused)).getByText('2')).toBeTruthy();
  expect(within(row(S.metrics.channels.failed)).getByText('1')).toBeTruthy();
  expect(within(row(S.metrics.channels.provisional)).getByText('4')).toBeTruthy();
  expect(within(row(S.metrics.channels.repeated)).getByText(S.metrics.channels.pair('ui', 'api', 3))).toBeTruthy();
  expect(within(row(S.metrics.ownership.overlaps)).getByText('3')).toBeTruthy();
});

test('review rows show a dash where there is no rate or no repeated pair', async () => {
  render(<MetricsView api={{ getMetrics: async () => metrics }} taskId="t1" />);
  await screen.findByRole('heading', { name: S.metrics.title });
  const row = (label: string) => {
    const hit = screen.getAllByText(label).map((el) => el.closest('tr')!).find((tr) => !tr.closest('.plan-table-wrap'));
    return hit!; // the per-node table (inside .plan-table-wrap) has a status column of its own
  };
  expect(within(row(S.metrics.review.rate)).getByText(S.metrics.none)).toBeTruthy();
  expect(within(row(S.metrics.channels.repeated)).getByText(S.metrics.none)).toBeTruthy();
});

test('metrics count work nodes per depth and the maximum depth', async () => {
  const m: GraphMetricsJson = { ...metrics, depth: { max: 2, byDepth: [{ depth: 1, nodes: 3 }, { depth: 2, nodes: 4 }] } };
  render(<MetricsView api={{ getMetrics: vi.fn(async () => m) }} taskId="t1" />);
  const row = (await screen.findByText(S.metrics.depth)).closest('tr')!;
  expect(within(row).getByText(S.metrics.depthRow(2, m.depth.byDepth))).toBeTruthy();
});

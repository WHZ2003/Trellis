import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import type { MemoryCard, MemoryEntry, NodeMemoryView } from '@trellis/api';
import { NodeMemoryTab } from '../src/memory/NodeMemoryTab';
import { S } from '../src/strings';

afterEach(cleanup);

test('NodeMemoryTab lists reads, written entries and cards', () => {
  const view = {
    reads: [{ taskId: 't1', nodeId: 'n1', entryId: 'c12', version: 1, via: 'hook', match: 'path', at: '2026-01-01T00:00:00Z', title: '不要用 var', trust: 'user_verified' }],
    written: [{ id: 'd3', title: '决定用 zod', status: 'needs_recheck', trust: 'agent' } as MemoryEntry],
    cards: [{ id: 'k1', status: 'saved', userText: '别用 var' } as MemoryCard],
  } satisfies NodeMemoryView;
  render(<NodeMemoryTab data={view} error={null} />);
  expect(screen.getByText(S.memory.tab.reads)).toBeTruthy();
  expect(screen.getByText(S.memory.tab.written)).toBeTruthy();
  expect(screen.getByText(S.memory.tab.cards)).toBeTruthy();
  expect(screen.getByText(S.memory.tab.readRow('c12', '不要用 var', '读文件时', '文件路径', '2026-01-01T00:00:00Z'))).toBeTruthy();
  expect(screen.getByText(S.memory.tab.writtenRow('d3', '决定用 zod', '待复查', '节点写入'))).toBeTruthy();
  expect(screen.getByText(S.memory.tab.card('已记下', '别用 var'))).toBeTruthy();
});

test('empty and failed states', () => {
  const { rerender } = render(<NodeMemoryTab data={{ reads: [], written: [], cards: [] }} error={null} />);
  expect(screen.getByText(S.memory.tab.noReads)).toBeTruthy();
  expect(screen.getByText(S.memory.tab.noWritten)).toBeTruthy();
  expect(screen.getByText(S.memory.tab.noCards)).toBeTruthy();
  rerender(<NodeMemoryTab data={null} error="坏了" />);
  expect(screen.getByRole('alert').textContent).toContain('坏了');
});

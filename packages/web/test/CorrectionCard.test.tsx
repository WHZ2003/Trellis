import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { CardDraft, MemoryCard, MemoryEntry } from '@trellis/api';
import { ApiError } from '../src/api/client';
import { CorrectionCard } from '../src/memory/CorrectionCard';
import { S } from '../src/strings';

afterEach(cleanup);

const draft: CardDraft = { wrong: '用 var', right: '用 const', paths: ['src/**/*.ts', 'lib/a.ts'], symbols: ['foo'], keywords: ['const', 'var'], scope: 'project' };
const card = (over: Partial<MemoryCard> = {}): MemoryCard => ({
  id: 'k1', taskId: 't1', nodeId: 'n1', userText: '别用 var', anchorSeq: null, source: 'auto', status: 'proposed', draft, entryId: null,
  error: null, createdAt: '', resolvedAt: null, ...over,
});
const entry = { id: 'c12' } as MemoryEntry;
const field = (name: string) => screen.getByLabelText(name, { exact: false }) as HTMLTextAreaElement | HTMLInputElement;

test('a proposed card shows the drafted fields; editing and saving sends the edited draft', async () => {
  const saveCard = vi.fn(async (_id: string, _d: CardDraft) => entry);
  const onChanged = vi.fn();
  render(<CorrectionCard card={card()} api={{ saveCard, ignoreCard: vi.fn() }} onChanged={onChanged} />);
  expect(field(S.memory.card.wrong).value).toBe('用 var');
  expect(field(S.memory.card.right).value).toBe('用 const');
  expect(field(S.memory.card.paths).value).toBe('src/**/*.ts\nlib/a.ts');
  expect(field(S.memory.card.symbols).value).toBe('foo');
  expect(field(S.memory.card.keywords).value).toBe('const, var');
  expect((screen.getByLabelText(S.memory.card.scopeProject) as HTMLInputElement).checked).toBe(true);

  fireEvent.change(field(S.memory.card.right), { target: { value: '一律用 let' } });
  fireEvent.change(field(S.memory.card.paths), { target: { value: 'a.ts\n\nb.ts\n' } });
  fireEvent.change(field(S.memory.card.keywords), { target: { value: 'x, y，z' } });
  fireEvent.click(screen.getByLabelText(S.memory.card.scopeGraph));
  fireEvent.click(screen.getByRole('button', { name: S.memory.card.save }));
  await waitFor(() => expect(saveCard).toHaveBeenCalled());
  expect(saveCard).toHaveBeenCalledWith('k1', {
    wrong: '用 var', right: '一律用 let', paths: ['a.ts', 'b.ts'], symbols: ['foo'], keywords: ['x', 'y', 'z'], scope: 'graph',
  });
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
});

test('a failed card says the draft failed and still saves typed fields', async () => {
  const saveCard = vi.fn(async (_id: string, _d: CardDraft) => entry);
  render(<CorrectionCard card={card({ status: 'failed', draft: null, error: 'timeout' })} api={{ saveCard, ignoreCard: vi.fn() }} onChanged={() => {}} />);
  expect(screen.getByText(S.memory.card.failedNote)).toBeTruthy();
  fireEvent.change(field(S.memory.card.wrong), { target: { value: '旧' } });
  fireEvent.change(field(S.memory.card.right), { target: { value: '新' } });
  fireEvent.click(screen.getByRole('button', { name: S.memory.card.save }));
  await waitFor(() => expect(saveCard).toHaveBeenCalled());
  expect(saveCard).toHaveBeenCalledWith('k1', expect.objectContaining({ wrong: '旧', right: '新', paths: [], scope: 'project' }));
});

test('saving twice keeps one saved card when the second save answers 409', async () => {
  const saveCard = vi.fn()
    .mockResolvedValueOnce(entry)
    .mockRejectedValueOnce(new ApiError(409, '卡片已处理'));
  const onChanged = vi.fn();
  const { rerender } = render(<CorrectionCard card={card()} api={{ saveCard, ignoreCard: vi.fn() }} onChanged={onChanged} />);
  fireEvent.click(screen.getByRole('button', { name: S.memory.card.save }));
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: S.memory.card.save }));
  expect((await screen.findByRole('alert')).textContent).toContain('卡片已处理');
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2));
  // the reload brings the saved card
  rerender(<CorrectionCard card={card({ status: 'saved', entryId: 'c12' })} api={{ saveCard, ignoreCard: vi.fn() }} onChanged={onChanged} />);
  expect(screen.getAllByText(S.memory.card.saved('c12'))).toHaveLength(1);
  expect(screen.queryByRole('button', { name: S.memory.card.save })).toBeNull();
});

test('ignore hides the card', async () => {
  const ignoreCard = vi.fn(async (_id: string) => card({ status: 'ignored' }));
  const onChanged = vi.fn();
  const { container, rerender } = render(<CorrectionCard card={card()} api={{ saveCard: vi.fn(), ignoreCard }} onChanged={onChanged} />);
  fireEvent.click(screen.getByRole('button', { name: S.memory.card.ignore }));
  await waitFor(() => expect(ignoreCard).toHaveBeenCalledWith('k1'));
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
  rerender(<CorrectionCard card={card({ status: 'ignored' })} api={{ saveCard: vi.fn(), ignoreCard }} onChanged={onChanged} />);
  expect(container.textContent).toBe('');
  rerender(<CorrectionCard card={card({ status: 'not_correction' })} api={{ saveCard: vi.fn(), ignoreCard }} onChanged={onChanged} />);
  expect(container.textContent).toBe('');
});

test('a drafting card shows the drafting note; local edits survive a reload of the same card', () => {
  const api = { saveCard: vi.fn(), ignoreCard: vi.fn() };
  const { rerender } = render(<CorrectionCard card={card({ status: 'drafting', draft: null })} api={api} onChanged={() => {}} />);
  expect(screen.getByText(S.memory.card.drafting)).toBeTruthy();
  rerender(<CorrectionCard card={card()} api={api} onChanged={() => {}} />);
  fireEvent.change(field(S.memory.card.right), { target: { value: '我改的' } });
  rerender(<CorrectionCard card={card({ createdAt: 'later' })} api={api} onChanged={() => {}} />);
  expect(field(S.memory.card.right).value).toBe('我改的');
});

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { AgentEvent, ReviewFinding, ReviewRecord } from '@trellis/api';
import { ReviewCard } from '../src/panel/ReviewCard';
import { S } from '../src/strings';

afterEach(cleanup);

type ReviewEvent = Extract<AgentEvent, { kind: 'review' }>;
const red: ReviewFinding = { title: '空指针', detail: '读 a.b 前没有判空', severity: 'red', command: 'npm test -- a.spec', confirmed: true, output: 'FAIL a.spec: expected 1' };
const comment: ReviewFinding = { title: '命名', detail: '变量名太短', severity: 'comment' };
const downgraded: ReviewFinding = { title: '怀疑竞态', detail: '可能竞态', severity: 'comment', downgraded: '命令重跑通过' };
const event = (over: Partial<ReviewEvent> = {}): ReviewEvent => ({
  kind: 'review', reviewId: 'r1', round: 2, outcome: 'flag', reviewNodeId: 'rv-node', findings: [red, comment, downgraded], addedFiles: ['test/a.spec.ts'], ...over,
});
const record = (findings: ReviewFinding[]): ReviewRecord => ({ id: 'r1', findings } as unknown as ReviewRecord);

test('a review card lists confirmed red flags with their check output and comments separately', () => {
  render(<ReviewCard event={event()} />);
  expect(screen.getByText(S.review.summary(S.review.verdict.flag, 2, 'rv-node'))).toBeTruthy();
  const reds = screen.getByRole('region', { name: S.review.redTitle });
  expect(within(reds).getByText('空指针')).toBeTruthy();
  expect(within(reds).getByText('读 a.b 前没有判空')).toBeTruthy();
  expect(within(reds).getByText('npm test -- a.spec')).toBeTruthy();
  expect(within(reds).getByText('FAIL a.spec: expected 1')).toBeTruthy();
  const comments = screen.getByRole('region', { name: S.review.commentTitle });
  expect(within(comments).getByText('命名')).toBeTruthy();
  expect(within(comments).getByText('怀疑竞态')).toBeTruthy();
  expect(within(comments).getByText(S.review.downgraded('命令重跑通过'))).toBeTruthy();
  expect(within(reds).queryByText('命名')).toBeNull();
  expect(screen.getByText('test/a.spec.ts')).toBeTruthy();
});

test('the review node is named by the name it is given, else by its id', () => {
  render(<ReviewCard event={event()} reviewer="adder-review" />);
  expect(screen.getByText(S.review.summary(S.review.verdict.flag, 2, 'adder-review'))).toBeTruthy();
  expect(screen.queryByText(/rv-node/)).toBeNull();
});

test('agent text is shown as plain text, never as markup', () => {
  const { container } = render(<ReviewCard event={event({ findings: [{ ...comment, title: '<img src=x onerror=alert(1)>' }] })} />);
  expect(container.querySelector('img')).toBeNull();
  expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
});

test('an error review says it was let through unreviewed', () => {
  render(<ReviewCard event={event({ outcome: 'error', findings: [], addedFiles: [], error: '没有交结论' })} />);
  expect(screen.getByText(S.review.errorNote('没有交结论'))).toBeTruthy();
  expect(screen.queryByRole('button', { name: S.review.isTrue })).toBeNull();
});

test('true and false verdict buttons send the finding index and verdict, a second click clears it', async () => {
  const setFindingVerdict = vi.fn(async (_id: string, index: number, verdict: 'true' | 'false' | null) =>
    record([{ ...red, userVerdict: verdict }, comment, downgraded]));
  render(<ReviewCard event={event()} api={{ setFindingVerdict }} />);
  // only the confirmed red flag has buttons
  expect(screen.getAllByRole('button', { name: S.review.isTrue })).toHaveLength(1);
  const t = () => screen.getByRole('button', { name: S.review.isTrue });
  const f = () => screen.getByRole('button', { name: S.review.isFalse });
  expect(t().getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(t());
  await waitFor(() => expect(t().getAttribute('aria-pressed')).toBe('true'));
  expect(setFindingVerdict).toHaveBeenLastCalledWith('r1', 0, 'true');
  fireEvent.click(f());
  await waitFor(() => expect(f().getAttribute('aria-pressed')).toBe('true'));
  expect(setFindingVerdict).toHaveBeenLastCalledWith('r1', 0, 'false');
  expect(t().getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(f());
  await waitFor(() => expect(f().getAttribute('aria-pressed')).toBe('false'));
  expect(setFindingVerdict).toHaveBeenLastCalledWith('r1', 0, null);
});

test('the stored verdict shows as pressed and a refusal shows the server message', async () => {
  const setFindingVerdict = vi.fn(async () => { throw new Error('这条不是已复现的标红'); });
  render(<ReviewCard event={event({ findings: [{ ...red, userVerdict: 'false' }] })} api={{ setFindingVerdict }} />);
  expect(screen.getByRole('button', { name: S.review.isFalse }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: S.review.isTrue }));
  expect((await screen.findByRole('alert')).textContent).toContain('这条不是已复现的标红');
  expect(screen.getByRole('button', { name: S.review.isFalse }).getAttribute('aria-pressed')).toBe('true');
});

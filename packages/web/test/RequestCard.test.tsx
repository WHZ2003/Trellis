import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { HumanRequestView } from '@trellis/api';
import { ApiError } from '../src/api/client';
import { RequestCard } from '../src/requests/RequestCard';
import { S } from '../src/strings';

afterEach(cleanup);

const req = (over: Partial<HumanRequestView>): HumanRequestView => ({
  id: 'r1', nodeId: 'n1', kind: 'question', approvalKind: null, detail: { question: '用哪个数据库？' }, status: 'open', createdAt: '', ...over,
});
const approvalReq = (over: Partial<HumanRequestView> = {}): HumanRequestView =>
  req({ kind: 'approval', approvalKind: 'rerun', detail: { text: 'x' }, ...over });
const mount = (r: HumanRequestView, respond: (id: string, body: unknown) => Promise<unknown> = async () => ({ ok: true })) => {
  const fn = vi.fn(respond);
  render(<RequestCard api={{ respond: fn } as never} request={r} />);
  return fn;
};
const btn = (name: string) => screen.queryByRole('button', { name }) as HTMLButtonElement | null;

test('a question shows its text; the answer needs text and is sent as { answer }', async () => {
  const respond = mount(req({}));
  expect(screen.getByText('用哪个数据库？')).toBeTruthy();
  expect(btn(S.requests.answer)!.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText(S.requests.answerLabel), { target: { value: 'SQLite' } });
  fireEvent.click(btn(S.requests.answer)!);
  await waitFor(() => expect(respond).toHaveBeenCalledWith('r1', { answer: 'SQLite' }));
});

test('an approval shows its kind and detail; approve and reject send { approved }', async () => {
  const approval = req({ kind: 'approval', approvalKind: 'final_merge', nodeId: null, detail: { text: '合并到 main？' } });
  const respond = mount(approval);
  expect(screen.getByText(S.requests.approvalKind.final_merge)).toBeTruthy();
  expect(screen.getByText('合并到 main？')).toBeTruthy();
  fireEvent.click(btn(S.requests.approve)!);
  await waitFor(() => expect(respond).toHaveBeenCalledWith('r1', { approved: true }));
  cleanup();
  const again = mount(approval);
  fireEvent.click(btn(S.requests.reject)!);
  await waitFor(() => expect(again).toHaveBeenCalledWith('r1', { approved: false }));
});

test('every approval kind has a label', () => {
  for (const k of ['node_add', 'rerun', 'replan', 'final_merge', 'permission'] as const) {
    mount(approvalReq({ approvalKind: k }));
    expect(screen.getByText(S.requests.approvalKind[k])).toBeTruthy();
    cleanup();
  }
});

test('an expired request is greyed out with no buttons', () => {
  mount(req({ status: 'expired' }));
  expect(screen.getByText(S.requests.expired)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
});

test('a 409 says the request is stale and removes the chance to submit again', async () => {
  mount(approvalReq(), async () => { throw new ApiError(409, 'closed'); });
  fireEvent.click(btn(S.requests.approve)!);
  expect((await screen.findByRole('alert')).textContent).toContain(S.requests.staleConflict);
  expect(btn(S.requests.approve)!.disabled).toBe(true);
  expect(btn(S.requests.reject)!.disabled).toBe(true);
});

test('other failures show the message and keep the buttons; success keeps them disabled and shows a queued text', async () => {
  mount(approvalReq(), async () => { throw new ApiError(500, '服务坏了'); });
  fireEvent.click(btn(S.requests.approve)!);
  expect((await screen.findByRole('alert')).textContent).toContain('服务坏了');
  expect(btn(S.requests.approve)!.disabled).toBe(false);
  cleanup();

  const queued = mount(req({}), async () => ({ ok: true, queued: true, text: '已排队' }));
  fireEvent.change(screen.getByLabelText(S.requests.answerLabel), { target: { value: 'a' } });
  fireEvent.click(btn(S.requests.answer)!);
  expect((await screen.findByRole('status')).textContent).toContain('已排队');
  expect(btn(S.requests.answer)!.disabled).toBe(true);
  expect(queued).toHaveBeenCalledTimes(1);
});

test('a double click sends only one reply', async () => {
  let release: () => void = () => {};
  const respond = mount(approvalReq(), () => new Promise((res) => { release = () => res({ ok: true }); }));
  fireEvent.click(btn(S.requests.approve)!);
  fireEvent.click(btn(S.requests.approve)!);
  release();
  await waitFor(() => expect(btn(S.requests.approve)!.disabled).toBe(true));
  expect(respond).toHaveBeenCalledTimes(1);
});

test('F4a: a card of a task this service does not run cannot be answered', () => {
  const respond = vi.fn(async () => ({ ok: true }));
  render(<RequestCard api={{ respond } as never} request={req({})} disabled />);
  expect((screen.getByLabelText(S.requests.answerLabel) as HTMLTextAreaElement).disabled).toBe(true);
  expect(btn(S.requests.answer)!.disabled).toBe(true);
  cleanup();
  render(<RequestCard api={{ respond } as never} request={approvalReq()} disabled />);
  expect(btn(S.requests.approve)!.disabled).toBe(true);
  expect(btn(S.requests.reject)!.disabled).toBe(true);
  fireEvent.click(btn(S.requests.approve)!);
  expect(respond).not.toHaveBeenCalled();
});

test('a Codex permission request card shows its command detail', () => {
  const text = 'Codex command: `npm view x` in C:\\repo — needs network';
  mount(approvalReq({ approvalKind: 'permission', detail: { text } }));
  expect(screen.getByText(text)).toBeTruthy();
});

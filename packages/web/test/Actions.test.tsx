import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { NodeStatus, NodeView } from '@trellis/api';
import { ApiError, type NodeActionBody } from '../src/api/client';
import { Actions, actionAvailability } from '../src/panel/Actions';
import { draftOf } from '../src/panel/draft';
import { S } from '../src/strings';

afterEach(cleanup);

const node = (over: Partial<NodeView> = {}): NodeView => ({
  id: 'n1', key: 'n1', title: '写测试', parentId: 'm', depth: 1, role: 'worker', vendor: 'codex', model: null, status: 'running',
  version: 1, kind: 'work', superseded: false, stale: false, readOnly: false, mayDelegate: false, effort: null, dependsOn: [], gateAttempts: 0, owns: { paths: [], interfaces: [] }, overlaps: [], lost: false, costUsd: null,
  durationMs: null, hasOpenRequest: false, ...over,
});
const mount = (n: NodeView, over: { taskRunning?: boolean; nodeAction?: (id: string, b: NodeActionBody) => Promise<unknown> } = {}) => {
  const nodeAction = vi.fn(over.nodeAction ?? (async () => ({ ok: true, text: '已处理' })));
  render(<Actions api={{ nodeAction } as never} node={n} taskRunning={over.taskRunning ?? true} draft={draftOf(n)} />);
  return nodeAction;
};
const btn = (name: string) => screen.queryByRole('button', { name }) as HTMLButtonElement | null;

test('availability follows the kernel rules per status', () => {
  const a = (status: NodeStatus, over: Partial<NodeView> = {}) => actionAvailability(node({ status, ...over }), true);
  for (const s of ['running', 'verifying'] as const) expect(a(s).pause).toBe(true);
  // F10: a child waiting for an answer is not running; the kernel refuses to pause it.
  for (const s of ['paused', 'done', 'failed', 'queued', 'pending', 'waiting_input'] as const) expect(a(s).pause).toBe(false);
  expect(a('paused').resume).toBe(true);
  expect(a('running').resume).toBe(false);
  expect(a('done').message).toBe(true);
  expect(a('canceled').message).toBe(false);
  // F3: a canceled (reverted) child can be brought back by a rerun.
  for (const s of ['failed', 'done', 'paused', 'canceled'] as const) expect(a(s).rerun).toBe(true);
  expect(a('running').rerun).toBe(false);
  for (const s of ['running', 'paused', 'failed', 'verifying'] as const) expect(a(s).revert).toBe(true);
  expect(a('done').revert).toBe(false);
  // the master can only be messaged
  const m = a('running', { parentId: null });
  expect(m).toMatchObject({ pause: false, resume: false, rerun: false, revert: false, message: true });
  // nothing when the task is not running
  expect(actionAvailability(node({ status: 'running' }), false)).toMatchObject({ pause: false, message: false, rerun: false, revert: false });
});

test('a running child shows pause (and no resume); clicking calls nodeAction and shows the reply text', async () => {
  const nodeAction = mount(node({ status: 'running' }));
  expect(btn(S.actions.resume)).toBeNull();
  fireEvent.click(btn(S.actions.pause)!);
  expect(nodeAction).toHaveBeenCalledWith('n1', { action: 'pause' });
  expect((await screen.findByRole('status')).textContent).toContain('已处理');
});

test('a paused child shows resume instead of pause', () => {
  const nodeAction = mount(node({ status: 'paused' }));
  expect(btn(S.actions.pause)).toBeNull();
  fireEvent.click(btn(S.actions.resume)!);
  expect(nodeAction).toHaveBeenCalledWith('n1', { action: 'resume' });
});

test('revert is disabled for a done child with the hint, enabled for a failed one', () => {
  mount(node({ status: 'done' }));
  expect(btn(S.actions.revert)!.disabled).toBe(true);
  expect(screen.getByText(S.actions.revertDoneHint)).toBeTruthy();
  cleanup();
  const nodeAction = mount(node({ status: 'failed' }));
  expect(btn(S.actions.revert)!.disabled).toBe(false);
  expect(screen.queryByText(S.actions.revertDoneHint)).toBeNull();
  fireEvent.click(btn(S.actions.revert)!);
  fireEvent.click(btn(S.actions.revertConfirm)!);
  expect(nodeAction).toHaveBeenCalledWith('n1', { action: 'revert' });
});

test('F3: revert asks first in the page, can be backed out of, and reverts only on the explicit confirm', async () => {
  const confirm = vi.spyOn(window, 'confirm');
  const nodeAction = mount(node({ status: 'running' }));
  fireEvent.click(btn(S.actions.revert)!);
  expect(nodeAction).not.toHaveBeenCalled();
  expect(screen.getByText(S.actions.revertAsk)).toBeTruthy();
  fireEvent.click(btn(S.actions.revertBack)!);
  expect(screen.queryByText(S.actions.revertAsk)).toBeNull();
  expect(nodeAction).not.toHaveBeenCalled();

  fireEvent.click(btn(S.actions.revert)!);
  fireEvent.click(btn(S.actions.revertConfirm)!);
  expect(nodeAction).toHaveBeenCalledWith('n1', { action: 'revert' });
  expect((await screen.findByRole('status')).textContent).toContain('已处理');
  expect(screen.queryByText(S.actions.revertAsk)).toBeNull();
  expect(confirm).not.toHaveBeenCalled();
  confirm.mockRestore();
});

test('F3: a canceled (reverted) child offers rerun but no message, pause or revert', () => {
  const nodeAction = mount(node({ status: 'canceled' }));
  expect(btn(S.actions.rerunInstructions)!.disabled).toBe(false);
  expect(btn(S.actions.pause)!.disabled).toBe(true);
  expect(btn(S.actions.revert)!.disabled).toBe(true);
  expect((screen.getByRole('textbox', { name: S.actions.message }) as HTMLTextAreaElement).disabled).toBe(true);
  fireEvent.click(btn(S.actions.rerunInstructions)!);
  fireEvent.click(btn(S.actions.submit)!);
  expect(nodeAction).toHaveBeenCalledWith('n1', { action: 'rerun', edits: {} });
});

test('F10: pause is disabled for a child waiting for an answer, as the kernel refuses it', () => {
  mount(node({ status: 'waiting_input' }));
  expect(btn(S.actions.pause)!.disabled).toBe(true);
  expect(btn(S.actions.resume)).toBeNull();
});

test('the master offers only a message box', () => {
  mount(node({ parentId: null, status: 'running' }));
  expect(btn(S.actions.pause)).toBeNull();
  expect(btn(S.actions.resume)).toBeNull();
  expect(btn(S.actions.revert)).toBeNull();
  expect(btn(S.actions.rerunInstructions)).toBeNull();
  expect(screen.getByRole('textbox', { name: S.actions.message })).toBeTruthy();
});

test('when the task is not running every action is disabled and a hint says why', () => {
  mount(node({ status: 'failed' }), { taskRunning: false });
  for (const name of [S.actions.revert, S.actions.rerunInstructions, S.actions.send]) expect(btn(name)!.disabled).toBe(true);
  expect(screen.getByText(S.actions.notRunning)).toBeTruthy();
});

test('sending a message posts plain text (no tags) and clears the box', async () => {
  const nodeAction = mount(node({ status: 'done' }));
  const box = screen.getByRole('textbox', { name: S.actions.message }) as HTMLTextAreaElement;
  expect(btn(S.actions.send)!.disabled).toBe(true);
  fireEvent.change(box, { target: { value: '再检查一遍' } });
  fireEvent.click(btn(S.actions.send)!);
  expect(nodeAction).toHaveBeenCalledWith('n1', { action: 'message', text: '再检查一遍' });
  await waitFor(() => expect(box.value).toBe(''));
});

test('a 202 queued reply shows its text; ok:false replies and errors are shown as failures', async () => {
  mount(node({ status: 'running' }), { nodeAction: async () => ({ ok: true, queued: true, text: '已排队：本步结束后执行' }) });
  fireEvent.click(btn(S.actions.pause)!);
  expect((await screen.findByRole('status')).textContent).toContain('已排队：本步结束后执行');
  cleanup();
  mount(node({ status: 'running' }), { nodeAction: async () => ({ ok: false, text: '节点已结束' }) });
  fireEvent.click(btn(S.actions.pause)!);
  const refused = await screen.findByRole('alert');
  expect(refused.textContent).toContain('节点已结束');
  cleanup();
  mount(node({ status: 'running' }), { nodeAction: async () => { throw new ApiError(409, '冲突'); } });
  fireEvent.click(btn(S.actions.pause)!);
  expect((await screen.findByRole('alert')).textContent).toContain('冲突');
});

test('改指令重跑 sends only what was filled in or changed', () => {
  const nodeAction = mount(node({ status: 'failed', role: 'worker' }));
  fireEvent.click(btn(S.actions.rerunInstructions)!);
  fireEvent.change(screen.getByLabelText(S.actions.brief), { target: { value: '换个办法' } });
  fireEvent.change(screen.getByLabelText(S.actions.doneCommands), { target: { value: 'npm test\n\n npm run lint ' } });
  fireEvent.click(btn(S.actions.submit)!);
  expect(nodeAction).toHaveBeenCalledWith('n1', { action: 'rerun', edits: { brief: '换个办法', doneCommands: ['npm test', 'npm run lint'] } });
});

test('改指令重跑 also sends a role or model edited in the header draft', () => {
  const nodeAction = vi.fn(async () => ({ ok: true, text: 'ok' }));
  render(<Actions api={{ nodeAction } as never} node={node({ status: 'done', role: 'worker', model: null })} taskRunning
    draft={{ role: 'reviewer', vendor: 'codex', model: 'opus', effort: 'high' }} />);
  fireEvent.click(btn(S.actions.rerunInstructions)!);
  fireEvent.click(btn(S.actions.submit)!);
  expect(nodeAction).toHaveBeenCalledWith('n1', { action: 'rerun', edits: { role: 'reviewer', model: 'opus', effort: 'high' } });
});

test('改指令重跑 after a CLI switch in the header sends vendor, model and effort as the pickers show them', () => {
  const nodeAction = vi.fn(async () => ({ ok: true, text: 'ok' }));
  render(<Actions api={{ nodeAction } as never} node={node({ status: 'done', vendor: 'codex', model: 'gpt-6-luna', effort: 'low' })} taskRunning
    draft={{ role: 'worker', vendor: 'claude', model: 'haiku', effort: 'low' }} />);
  fireEvent.click(btn(S.actions.rerunInstructions)!);
  fireEvent.click(btn(S.actions.submit)!);
  expect(nodeAction).toHaveBeenCalledWith('n1', { action: 'rerun', edits: { vendor: 'claude', model: 'haiku', effort: 'low' } });
});

test('换模型重跑 is gone; 改指令重跑 still sends the header draft', () => {
  const nodeAction = vi.fn(async () => ({ ok: true, text: 'ok' }));
  const n = node({ status: 'done', vendor: 'codex', model: 'gpt-5', effort: 'low', role: 'worker' });
  render(<Actions api={{ nodeAction } as never} node={n} taskRunning draft={draftOf(n)} />);
  expect(screen.queryByRole('button', { name: '换模型重跑' })).toBeNull();
  expect(screen.queryByLabelText(S.actions.vendor)).toBeNull();
  fireEvent.click(btn(S.actions.rerunInstructions)!);
  fireEvent.click(btn(S.actions.submit)!);
  expect(nodeAction).toHaveBeenCalledWith('n1', { action: 'rerun', edits: {} }); // an unchanged draft adds nothing
});

test("the message box of a running node shows the interject hint; a paused node's does not", () => {
  mount(node({ status: 'running' }));
  expect(screen.getByText(S.actions.interjectHint)).toBeTruthy();
  cleanup();
  mount(node({ status: 'needs_attention' }));
  expect(screen.getByText(S.actions.interjectHint)).toBeTruthy();
  cleanup();
  mount(node({ status: 'paused' }));
  expect(screen.queryByText(S.actions.interjectHint)).toBeNull();
});

test('the running master gets no interject hint: it hears the message at its next turn (R10)', () => {
  for (const status of ['running', 'needs_attention'] as const) {
    mount(node({ id: 'm', key: 'master', parentId: null, depth: 0, role: 'orchestrator', status }));
    expect(screen.getByLabelText(S.actions.message)).toBeTruthy(); // it can still be messaged
    expect(screen.queryByText(S.actions.interjectHint)).toBeNull();
    cleanup();
  }
});

test('review nodes offer only sending a message', () => {
  const nodeAction = mount(node({ kind: 'review', status: 'running' }));
  expect(actionAvailability(node({ kind: 'review', status: 'running' }), true)).toEqual({ pause: false, resume: false, message: true, rerun: false, revert: false });
  for (const name of [S.actions.pause, S.actions.rerunInstructions, S.actions.revert]) expect(btn(name)).toBeNull();
  expect(btn(S.actions.send)).toBeTruthy();
  expect(nodeAction).not.toHaveBeenCalled();
});

test('a delegating node shows its badge and offers no pause or resume', async () => {
  for (const status of ['running', 'paused'] as const) {
    const a = actionAvailability(node({ status, mayDelegate: true }), true);
    expect(a).toMatchObject({ pause: false, resume: false, message: true });
  }
  expect(actionAvailability(node({ status: 'running', mayDelegate: true }), true).revert).toBe(true);
  expect(actionAvailability(node({ status: 'failed', mayDelegate: true }), true).rerun).toBe(true);
  const nodeAction = mount(node({ status: 'running', mayDelegate: true }));
  expect(btn(S.actions.pause)).toBeNull();
  expect(btn(S.actions.resume)).toBeNull();
  expect(screen.getByText(S.actions.subtreeNote)).toBeTruthy();
  expect(btn(S.actions.revert)).toBeTruthy();
  expect(btn(S.actions.rerunInstructions)).toBeTruthy();
  fireEvent.change(screen.getByLabelText(S.actions.message), { target: { value: '你好' } });
  fireEvent.click(btn(S.actions.send)!);
  await waitFor(() => expect(nodeAction).toHaveBeenCalledWith('n1', { action: 'message', text: '你好' }));
  cleanup();
  mount(node({ status: 'running' }));
  expect(screen.queryByText(S.actions.subtreeNote)).toBeNull();
  expect(btn(S.actions.pause)).toBeTruthy();
});

test('a running delegating node (waiting for its sub-nodes) can be rerun; a running leaf still cannot', async () => {
  expect(actionAvailability(node({ status: 'running', mayDelegate: true }), true).rerun).toBe(true);
  expect(actionAvailability(node({ status: 'running' }), true).rerun).toBe(false);
  expect(actionAvailability(node({ status: 'running', mayDelegate: true, parentId: null }), true).rerun).toBe(false);
  const nodeAction = mount(node({ status: 'running', mayDelegate: true }));
  expect(btn(S.actions.rerunInstructions)!.disabled).toBe(false);
  fireEvent.click(btn(S.actions.rerunInstructions)!);
  fireEvent.click(btn(S.actions.submit)!);
  await waitFor(() => expect(nodeAction).toHaveBeenCalledWith('n1', { action: 'rerun', edits: {} }));
});

test('a running delegating node gets the next-turn hint instead of the current-turn one', () => {
  for (const status of ['running', 'needs_attention'] as const) {
    mount(node({ status, mayDelegate: true }));
    expect(screen.getByText(S.actions.nextTurnHint)).toBeTruthy();
    expect(screen.queryByText(S.actions.interjectHint)).toBeNull();
    cleanup();
  }
  mount(node({ status: 'running' }));
  expect(screen.queryByText(S.actions.nextTurnHint)).toBeNull();
  expect(screen.getByText(S.actions.interjectHint)).toBeTruthy();
});

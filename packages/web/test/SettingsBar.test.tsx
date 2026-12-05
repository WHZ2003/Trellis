import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { NodeView } from '@trellis/api';
import { SettingsBar } from '../src/panel/SettingsBar';
import { draftOf, type Draft } from '../src/panel/draft';
import { S } from '../src/strings';

afterEach(cleanup);

const node = (over: Partial<NodeView> = {}): NodeView => ({
  id: 'n1', key: 'n1', title: '写测试', parentId: 'm', depth: 1, role: 'worker', vendor: 'claude', model: 'sonnet', status: 'failed',
  version: 1, kind: 'work', superseded: false, stale: false, readOnly: false, mayDelegate: false, effort: null, dependsOn: [], gateAttempts: 0, owns: { paths: [], interfaces: [] }, overlaps: [], lost: false, costUsd: null,
  durationMs: null, hasOpenRequest: false, ...over,
});
const mount = (n: NodeView, change: Partial<Draft>, over: { taskRunning?: boolean; reply?: unknown } = {}) => {
  const nodeAction = vi.fn(async () => over.reply ?? { ok: true, text: '已处理' });
  const onReset = vi.fn();
  const onApplied = vi.fn();
  render(<SettingsBar api={{ nodeAction } as never} node={n} taskRunning={over.taskRunning ?? true} draft={{ ...draftOf(n), ...change }} onReset={onReset} onApplied={onApplied} />);
  return { nodeAction, onReset, onApplied };
};
const btn = (name: string) => screen.queryByRole('button', { name }) as HTMLButtonElement | null;

test('the settings bar lists only what changed and offers 重新跑, 保留结果，接着做 and 撤销修改', () => {
  const { onReset } = mount(node({ status: 'running' }), { model: 'opus', effort: 'high' });
  expect(screen.getByText('已修改：模型 sonnet → opus，强度 默认 → high')).toBeTruthy();
  expect(btn('重新跑')!.disabled).toBe(true); // a running leaf cannot be rerun
  expect(btn('保留结果，接着做')!.disabled).toBe(false);
  fireEvent.click(btn('撤销修改')!);
  expect(onReset).toHaveBeenCalled();
  cleanup();
  mount(node({ role: 'worker' }), { role: 'reviewer' });
  expect(screen.getByText('已修改：角色 worker → reviewer')).toBeTruthy();
});

test('nothing is shown while the draft equals the node', () => {
  mount(node({ effort: 'low' }), {});
  expect(btn('重新跑')).toBeNull();
  expect(btn('撤销修改')).toBeNull();
});

test('保留结果，接着做 sends retune with only the changed fields; 重新跑 sends rerun with role, vendor, model and effort as changed', async () => {
  let m = mount(node({ effort: 'low', status: 'running' }), { model: null });
  fireEvent.click(btn('保留结果，接着做')!);
  expect(m.nodeAction).toHaveBeenCalledWith('n1', { action: 'retune', model: null });
  await waitFor(() => expect(m.onApplied).toHaveBeenCalled());
  cleanup();
  m = mount(node({ status: 'running' }), { effort: 'high' });
  fireEvent.click(btn('保留结果，接着做')!);
  expect(m.nodeAction).toHaveBeenCalledWith('n1', { action: 'retune', effort: 'high' });
  cleanup();
  m = mount(node({ effort: 'high' }), { role: 'reviewer', vendor: 'codex', model: 'gpt-5', effort: null });
  fireEvent.click(btn('重新跑')!);
  expect(m.nodeAction).toHaveBeenCalledWith('n1', { action: 'rerun', edits: { role: 'reviewer', vendor: 'codex', model: 'gpt-5', effort: null } });
  cleanup();
  m = mount(node(), { model: 'opus' });
  fireEvent.click(btn('重新跑')!);
  expect(m.nodeAction).toHaveBeenCalledWith('n1', { action: 'rerun', edits: { model: 'opus' } });
});

test('保留结果，接着做 is disabled with 换到另一个 CLI 需要重新跑 / 换角色需要重新跑 / when the node has ended or the task is not running', () => {
  mount(node({ status: 'running' }), { vendor: 'codex', model: null });
  expect(btn('保留结果，接着做')!.disabled).toBe(true);
  expect(screen.getByText('换到另一个 CLI 需要重新跑')).toBeTruthy();
  cleanup();
  mount(node({ status: 'running' }), { role: 'reviewer', effort: 'low' });
  expect(btn('保留结果，接着做')!.disabled).toBe(true);
  expect(screen.getByText('换角色需要重新跑')).toBeTruthy();
  cleanup();
  mount(node({ status: 'done' }), { effort: 'low' });
  expect(btn('保留结果，接着做')!.disabled).toBe(true);
  expect(screen.getByText('节点已经结束，只能重新跑')).toBeTruthy();
  expect(btn('重新跑')!.disabled).toBe(false);
  cleanup();
  mount(node({ kind: 'review', status: 'running' }), { effort: 'low' });
  expect(btn('保留结果，接着做')!.disabled).toBe(true);
  expect(screen.getByText('节点已经结束，只能重新跑')).toBeTruthy();
  cleanup();
  // the task is not running: both are disabled, and the existing hint is the reason
  mount(node({ status: 'running' }), { effort: 'low' }, { taskRunning: false });
  expect(btn('保留结果，接着做')!.disabled).toBe(true);
  expect(btn('重新跑')!.disabled).toBe(true);
  expect(screen.getByText(S.actions.notRunning)).toBeTruthy();
});

test('the master can keep its results but not be rerun', () => {
  const { nodeAction } = mount(node({ parentId: null, status: 'running' }), { effort: 'low' });
  expect(btn('重新跑')!.disabled).toBe(true);
  expect(btn('保留结果，接着做')!.disabled).toBe(false);
  fireEvent.click(btn('保留结果，接着做')!);
  expect(nodeAction).toHaveBeenCalledWith('n1', { action: 'retune', effort: 'low' });
});

test('changing only the effort of a node with a legacy model does not send the model', () => {
  let m = mount(node({ model: 'claude-opus-4-1', status: 'running' }), { effort: 'high' });
  fireEvent.click(btn('保留结果，接着做')!);
  expect(m.nodeAction).toHaveBeenCalledWith('n1', { action: 'retune', effort: 'high' });
  cleanup();
  m = mount(node({ model: 'claude-opus-4-1' }), { effort: 'high' });
  fireEvent.click(btn('重新跑')!);
  expect(m.nodeAction).toHaveBeenCalledWith('n1', { action: 'rerun', edits: { effort: 'high' } });
});

test('the reply shows under the bar; a refusal keeps the draft', async () => {
  let m = mount(node({ status: 'running' }), { effort: 'high' }, { reply: { ok: false, text: '强度不可用' } });
  fireEvent.click(btn('保留结果，接着做')!);
  expect((await screen.findByRole('alert')).textContent).toContain('强度不可用');
  expect(m.onApplied).not.toHaveBeenCalled();
  cleanup();
  m = mount(node(), { effort: 'high' }, { reply: { ok: true, queued: true, text: '已排队' } });
  fireEvent.click(btn('重新跑')!);
  expect((await screen.findByRole('status')).textContent).toContain('已排队');
  expect(m.onApplied).toHaveBeenCalled();
});

test('switching the CLI sends model and effort exactly as the pickers show them, even when they equal the old values', () => {
  // codex gpt-6-luna with effort low -> Claude haiku; the effort stays low in the picker, so it is sent with the rerun
  let m = mount(node({ vendor: 'codex', model: 'gpt-6-luna', effort: 'low' }), { vendor: 'claude', model: 'haiku' });
  expect(screen.getByText('已修改：厂商 Codex → Claude，模型 gpt-6-luna → haiku')).toBeTruthy(); // only what differs is listed
  fireEvent.click(btn('重新跑')!);
  expect(m.nodeAction).toHaveBeenCalledWith('n1', { action: 'rerun', edits: { vendor: 'claude', model: 'haiku', effort: 'low' } });
  cleanup();
  // the new CLI's 默认 model sends model: null explicitly, also when the old node had none
  m = mount(node({ vendor: 'codex', model: null, effort: 'low' }), { vendor: 'claude', model: null });
  expect(screen.getByText('已修改：厂商 Codex → Claude')).toBeTruthy();
  fireEvent.click(btn('重新跑')!);
  expect(m.nodeAction).toHaveBeenCalledWith('n1', { action: 'rerun', edits: { vendor: 'claude', model: null, effort: 'low' } });
  cleanup();
  m = mount(node({ vendor: 'codex', model: 'gpt-6-luna', effort: null }), { vendor: 'claude', model: null });
  fireEvent.click(btn('重新跑')!);
  expect(m.nodeAction).toHaveBeenCalledWith('n1', { action: 'rerun', edits: { vendor: 'claude', model: null, effort: null } });
});

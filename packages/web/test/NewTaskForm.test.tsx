import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { ModelCatalog, NewTaskRequest } from '@trellis/api';
import { ApiError } from '../src/api/client';
import { NewTaskForm } from '../src/app/NewTaskForm';
import { S } from '../src/strings';

afterEach(cleanup);

const catalog: ModelCatalog = {
  claude: { models: [{ value: 'opus', label: 'Opus', efforts: ['low', 'high'], defaultEffort: 'high' }], efforts: ['low', 'medium', 'high'], source: 'builtin' },
  codex: { models: [{ value: 'gpt-5', label: 'GPT-5', efforts: ['low', 'medium'], defaultEffort: 'medium' }], efforts: ['low', 'medium', 'high'], source: 'cli' },
};
const setup = (createTask = vi.fn(async (_r: NewTaskRequest) => ({ taskId: 't1' }))) => {
  const onCreated = vi.fn();
  render(<NewTaskForm api={{ createTask, getModels: vi.fn(async () => catalog) }} onCreated={onCreated} />);
  return { createTask, onCreated };
};
const type = (label: string, value: string): void => { fireEvent.change(screen.getByLabelText(label), { target: { value } }); };
const submit = (): void => { fireEvent.click(screen.getByRole('button', { name: S.newTask.submit })); };

test('new task form validates like the CLI (master must be in vendors) and posts NewTaskRequest', async () => {
  const { createTask, onCreated } = setup();

  submit();
  expect(screen.getByText(S.newTask.errTextRequired)).toBeTruthy();
  expect(createTask).not.toHaveBeenCalled();

  type(S.newTask.text, '做一个功能');
  fireEvent.change(screen.getByLabelText(S.newTask.master), { target: { value: 'codex' } });
  fireEvent.click(screen.getByLabelText(S.vendor.codex)); // uncheck codex: master no longer among the vendors
  submit();
  expect(screen.getByText(S.newTask.errMasterNotInVendors)).toBeTruthy();
  expect(createTask).not.toHaveBeenCalled();

  fireEvent.click(screen.getByLabelText(S.vendor.codex));
  type(S.newTask.maxParallel, '9');
  submit();
  expect(screen.getByText(S.newTask.errMaxParallel)).toBeTruthy();
  type(S.newTask.maxParallel, '3');
  type(S.newTask.gateFixMax, '6');
  submit();
  expect(screen.getByText(S.newTask.errGateFixMax)).toBeTruthy();
  type(S.newTask.gateFixMax, '1');

  type(S.newTask.title, ' 标题 ');
  await screen.findAllByRole('option', { name: 'GPT-5' });
  type(`${S.vendor.codex} ${S.newTask.model}`, 'codex|gpt-5');
  submit();
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith('t1'));
  expect(createTask).toHaveBeenCalledWith({
    title: '标题', text: '做一个功能', masterVendor: 'codex', vendors: ['claude', 'codex'],
    models: { codex: 'gpt-5' }, autonomy: 'edits', maxParallel: 3, gateFixMax: 1,
  });
});

test('new task form shows the API error and the full-autonomy warning on Windows', async () => {
  const { createTask } = setup(vi.fn(async () => { throw new ApiError(409, 'a task is already running'); }));
  type(S.newTask.text, 'x');
  submit();
  expect(await screen.findByText('a task is already running')).toBeTruthy();
  expect(createTask).toHaveBeenCalledTimes(1);

  vi.stubGlobal('navigator', { ...navigator, platform: 'Win32' });
  try {
    fireEvent.change(screen.getByLabelText(S.newTask.autonomy), { target: { value: 'full' } });
    expect(screen.getByText(S.newTask.fullWindowsWarning)).toBeTruthy();
  } finally { vi.unstubAllGlobals(); }
});

test('new task sends review: false when the box is unticked', async () => {
  const on = setup();
  expect((screen.getByLabelText(S.newTask.review) as HTMLInputElement).checked).toBe(true);
  type(S.newTask.text, '做一个功能');
  submit();
  await waitFor(() => expect(on.createTask).toHaveBeenCalledTimes(1));
  expect(on.createTask.mock.calls[0]![0]).not.toHaveProperty('review');
  cleanup();
  const off = setup();
  fireEvent.click(screen.getByLabelText(S.newTask.review));
  type(S.newTask.text, '做一个功能');
  submit();
  await waitFor(() => expect(off.createTask).toHaveBeenCalledTimes(1));
  expect(off.createTask.mock.calls[0]![0]).toMatchObject({ review: false });
});

test('new task sends maxDepth', async () => {
  const { createTask } = setup();
  type(S.newTask.text, '做一个功能');
  expect((screen.getByLabelText(S.newTask.maxDepth) as HTMLInputElement).value).toBe('1');
  type(S.newTask.maxDepth, '4');
  submit();
  expect(screen.getByText(S.newTask.errMaxDepth)).toBeTruthy();
  expect(createTask).not.toHaveBeenCalled();
  type(S.newTask.maxDepth, '2');
  submit();
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(1));
  expect(createTask.mock.calls[0]![0]).toMatchObject({ text: '做一个功能', maxDepth: 2 });
});

test('new task: model and effort pickers per vendor; the request carries models and efforts only when not default', async () => {
  const { createTask, onCreated } = setup();
  await screen.findAllByRole('option', { name: 'GPT-5' });
  type(S.newTask.text, 'x');
  const claudeModel = screen.getByLabelText(`${S.vendor.claude} ${S.newTask.model}`) as HTMLSelectElement;
  expect(Array.from(claudeModel.options).map((o) => o.value)).toEqual(['claude|', 'claude|opus']); // only this CLI, no "not set"
  type(`${S.vendor.claude} ${S.newTask.effort}`, 'low'); // default model: the CLI's own effort list
  type(`${S.vendor.claude} ${S.newTask.model}`, 'claude|opus');
  type(`${S.vendor.codex} ${S.newTask.model}`, 'codex|gpt-5');
  type(`${S.vendor.codex} ${S.newTask.effort}`, 'medium');
  fireEvent.click(screen.getByLabelText(S.vendor.codex)); // unchecked: its row is disabled and left out
  expect((screen.getByLabelText(`${S.vendor.codex} ${S.newTask.effort}`) as HTMLSelectElement).disabled).toBe(true);
  expect((screen.getByLabelText(`${S.vendor.codex} ${S.newTask.model}`) as HTMLSelectElement).disabled).toBe(true);
  submit();
  await waitFor(() => expect(onCreated).toHaveBeenCalled());
  expect(createTask).toHaveBeenCalledWith({
    text: 'x', masterVendor: 'claude', vendors: ['claude'], models: { claude: 'opus' }, efforts: { claude: 'low' },
    autonomy: 'edits', maxParallel: 2, gateFixMax: 2,
  });
});

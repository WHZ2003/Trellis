import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { ModelCatalog, NewTaskRequest, RoleView } from '@trellis/api';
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

// ---- the master's model and effort, defaulting to the 主控 card ----
const MASTER = { name: 'orchestrator', title: '主控', master: true } as unknown as RoleView;
const CARD_ROUTES = [{ role: 'orchestrator', vendor: 'codex', model: 'gpt-x', effort: 'high' }] as const;
const setupRoles = (roles: () => Promise<{ roles: RoleView[]; routes: unknown[] }>) => {
  const createTask = vi.fn(async (_r: NewTaskRequest) => ({ taskId: 't1' }));
  render(<NewTaskForm api={{ createTask, getModels: vi.fn(async () => catalog), roles: roles as never }} onCreated={vi.fn()} />);
  return { createTask };
};
const cardRoles = () => Promise.resolve({ roles: [MASTER], routes: [...CARD_ROUTES] });
const first = (label: string): string => (screen.getByLabelText(label) as HTMLSelectElement).options[0]!.textContent ?? '';

test('主控厂商 starts at the card\'s vendor', async () => {
  setupRoles(cardRoles);
  await waitFor(() => expect((screen.getByLabelText(S.newTask.master) as HTMLSelectElement).value).toBe('codex'));
});

test('the master pickers\' unset options name the card', async () => {
  setupRoles(cardRoles);
  await waitFor(() => expect(first(S.newTask.masterModel)).toBe(S.newTask.byCard('gpt-x')));
  expect(first(S.newTask.masterEffort)).toBe(S.newTask.byCard('high'));
  fireEvent.change(screen.getByLabelText(S.newTask.master), { target: { value: 'claude' } });
  expect(first(S.newTask.masterModel)).toBe(S.newTask.byTask);
  expect(first(S.newTask.masterEffort)).toBe(S.newTask.byTask);
});

test('an untouched form sends no master model or effort', async () => {
  const { createTask } = setupRoles(cardRoles);
  await waitFor(() => expect((screen.getByLabelText(S.newTask.master) as HTMLSelectElement).value).toBe('codex'));
  type(S.newTask.text, 'x');
  submit();
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(1));
  const req = createTask.mock.calls[0]![0];
  expect(req.masterVendor).toBe('codex');
  expect(req).not.toHaveProperty('masterModel');
  expect(req).not.toHaveProperty('masterEffort');
});

test('a picked master model and effort are sent, the per-vendor models unchanged', async () => {
  const { createTask } = setupRoles(cardRoles);
  await screen.findAllByRole('option', { name: 'GPT-5' });
  await waitFor(() => expect((screen.getByLabelText(S.newTask.master) as HTMLSelectElement).value).toBe('codex'));
  type(`${S.vendor.claude} ${S.newTask.model}`, 'claude|opus');
  type(S.newTask.masterModel, 'codex|gpt-5');
  type(S.newTask.masterEffort, 'low');
  type(S.newTask.text, 'x');
  submit();
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(1));
  expect(createTask.mock.calls[0]![0]).toMatchObject({ masterVendor: 'codex', masterModel: 'gpt-5', masterEffort: 'low', models: { claude: 'opus' } });
});

test('switching 主控厂商 clears the master model and effort', async () => {
  const { createTask } = setupRoles(cardRoles);
  await screen.findAllByRole('option', { name: 'GPT-5' });
  await waitFor(() => expect((screen.getByLabelText(S.newTask.master) as HTMLSelectElement).value).toBe('codex'));
  type(S.newTask.masterModel, 'codex|gpt-5');
  type(S.newTask.masterEffort, 'low');
  type(S.newTask.master, 'claude');
  type(S.newTask.text, 'x');
  submit();
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(1));
  const req = createTask.mock.calls[0]![0];
  expect(req.masterVendor).toBe('claude');
  expect(req).not.toHaveProperty('masterModel');
  expect(req).not.toHaveProperty('masterEffort');
});

test('a 主控厂商 the user chose is not overwritten when roles load late', async () => {
  let release!: () => void;
  setupRoles(() => new Promise((res) => { release = () => res({ roles: [MASTER], routes: [...CARD_ROUTES] }); }));
  type(S.newTask.master, 'claude');
  release();
  await waitFor(() => expect(first(S.newTask.masterModel)).toBe(S.newTask.byTask));
  expect((screen.getByLabelText(S.newTask.master) as HTMLSelectElement).value).toBe('claude');
});

test('picking a 主控模型 before roles load pins the vendor, so a codex card route cannot flip it', async () => {
  let release!: () => void;
  const { createTask } = setupRoles(() => new Promise((res) => { release = () => res({ roles: [MASTER], routes: [...CARD_ROUTES] }); }));
  await screen.findAllByRole('option', { name: 'Opus' });
  type(S.newTask.masterModel, 'claude|opus');
  release();
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); }); // let the roles land
  expect((screen.getByLabelText(S.newTask.master) as HTMLSelectElement).value).toBe('claude');
  type(S.newTask.text, 'x');
  submit();
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(1));
  expect(createTask.mock.calls[0]![0]).toMatchObject({ masterVendor: 'claude', masterModel: 'opus' });
});

test('without roles in the api the form starts at Claude', () => {
  setup();
  expect((screen.getByLabelText(S.newTask.master) as HTMLSelectElement).value).toBe('claude');
});

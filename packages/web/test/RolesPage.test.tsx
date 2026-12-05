import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { ModelCatalog, ReviewPairStats, RoleView, Route } from '@trellis/api';
import { ApiError } from '../src/api/client';
import { ChangeBusProvider, createChangeBus } from '../src/api/changeBus';
import { RolesPage } from '../src/roles/RolesPage';
import { S } from '../src/strings';

afterEach(cleanup);
const R = S.rolesPage;

const role = (over: Partial<RoleView> = {}): RoleView => ({
  name: 'general-engineer', title: '通用工程师', description: '写代码', writablePaths: [], maxAutonomy: 'full', doneCommands: [],
  review: { enabled: true, vendor: 'other', role: 'reviewer' }, builtin: true, customized: false, master: false, ...over,
});
const masterRole = (): RoleView => role({
  name: 'orchestrator', title: '主控', description: '先拆任务', builtin: true, master: true, review: { enabled: false, vendor: 'other', role: 'reviewer' },
});
const custom = (): RoleView => role({
  name: 'frontend', title: '前端', description: '做界面', writablePaths: ['web/**'], maxAutonomy: 'edits', doneCommands: ['npm test'],
  builtin: false, review: { enabled: false, vendor: 'claude', role: 'reviewer' },
});
const pair: ReviewPairStats = {
  author: 'claude/opus', reviewer: 'codex/gpt-5', firstRounds: 8, flagged: 3, disagreementRate: 0.375, reds: 4, userTrue: 2, userFalse: 1,
};

const catalog: ModelCatalog = {
  claude: { models: [{ value: 'opus', label: 'Opus', efforts: ['low', 'high'], defaultEffort: 'high' }], efforts: ['low', 'medium', 'high'], source: 'builtin' },
  codex: { models: [{ value: 'gpt-5', label: 'GPT-5', efforts: ['low', 'medium'], defaultEffort: 'medium' }], efforts: ['low', 'medium', 'high'], source: 'cli' },
};

function makeApi(over: Record<string, unknown> = {}) {
  return {
    getModels: vi.fn(async () => catalog),
    roles: vi.fn(async (): Promise<{ roles: RoleView[]; routes: Route[] }> => ({
      roles: [role(), role({ name: 'reviewer', title: '审查者' }), custom()],
      routes: [{ role: 'frontend', vendor: 'codex', model: 'gpt-5', effort: null }, { role: 'reviewer', vendor: 'codex', model: 'gpt-5', effort: 'high' }],
    })),
    saveRole: vi.fn(async (name: string, _b: unknown) => role({ name })),
    deleteRole: vi.fn(async (_n: string) => ({ result: 'deleted' as const })),
    setRoute: vi.fn(async (r: string, b: { vendor: 'claude' | 'codex'; model: string | null; effort: string | null }) => ({ role: r, ...b })),
    deleteRoute: vi.fn(async (_r: string) => {}),
    reviewStats: vi.fn(async () => ({ pairs: [pair] })),
    ...over,
  };
}
const setup = (api = makeApi()) => {
  const bus = createChangeBus();
  render(<ChangeBusProvider bus={bus}><RolesPage api={api} onBack={() => {}} /></ChangeBusProvider>);
  return { api, bus };
};
const rowOf = (name: string): HTMLElement => screen.getByText(name, { selector: 'td' }).closest('tr') as HTMLElement;

test('the roles page lists built-in and custom roles with their routes', async () => {
  setup();
  await screen.findByText('frontend', { selector: 'td' });
  const fe = within(rowOf('frontend'));
  expect(fe.getByText('前端')).toBeTruthy();
  expect(fe.getByText('Codex / gpt-5')).toBeTruthy();
  expect(within(rowOf('reviewer')).getByText('Codex / gpt-5 / high')).toBeTruthy(); // the route's effort is shown
  expect(fe.queryByText(R.builtin)).toBeNull();
  expect(within(rowOf('general-engineer')).getByText(R.builtin)).toBeTruthy();
  expect(within(rowOf('general-engineer')).getByText(R.noRoute)).toBeTruthy();
});

test("saving a role sends every field and shows the server's error", async () => {
  const saveRole = vi.fn(async (_n: string, _b: unknown) => { throw new ApiError(400, '路径不合法：../x'); });
  setup(makeApi({ saveRole }));
  await screen.findByText('frontend', { selector: 'td' });
  fireEvent.click(within(rowOf('frontend')).getByRole('button', { name: R.edit }));
  fireEvent.change(screen.getByLabelText(R.field.title), { target: { value: '前端工程师' } });
  fireEvent.change(screen.getByLabelText(R.field.writablePaths), { target: { value: 'web/**\n\n docs/** ' } });
  fireEvent.change(screen.getByLabelText(R.field.doneCommands), { target: { value: 'npm test\nnpm run lint' } });
  fireEvent.click(screen.getByLabelText(R.field.reviewEnabled));
  expect(screen.getByText(R.autonomyHint)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: R.save }));
  expect((await screen.findByRole('alert')).textContent).toContain('路径不合法：../x');
  expect(saveRole).toHaveBeenCalledWith('frontend', {
    title: '前端工程师', description: '做界面', writablePaths: ['web/**', 'docs/**'], maxAutonomy: 'edits',
    doneCommands: ['npm test', 'npm run lint'], review: { enabled: true, vendor: 'claude', role: 'reviewer' },
  });
});

test('a built-in role offers reset instead of delete', async () => {
  const { api } = setup();
  await screen.findByText('frontend', { selector: 'td' });
  const builtin = within(rowOf('general-engineer'));
  expect(builtin.queryByRole('button', { name: R.remove })).toBeNull();
  fireEvent.click(builtin.getByRole('button', { name: R.reset }));
  await waitFor(() => expect(api.deleteRole).toHaveBeenCalledWith('general-engineer'));
  const fe = within(rowOf('frontend'));
  expect(fe.queryByRole('button', { name: R.reset })).toBeNull();
  fireEvent.click(fe.getByRole('button', { name: R.remove }));
  await waitFor(() => expect(api.deleteRole).toHaveBeenCalledWith('frontend'));
});

test('choosing a vendor and model saves the route; clearing it removes the route', async () => {
  const { api } = setup();
  await screen.findByText('frontend', { selector: 'td' });
  fireEvent.click(within(rowOf('general-engineer')).getByRole('button', { name: R.edit }));
  await screen.findByRole('option', { name: 'Opus' });
  fireEvent.change(screen.getByLabelText(R.field.vendor), { target: { value: 'claude|opus' } });
  fireEvent.change(screen.getByLabelText(R.field.effort), { target: { value: 'low' } });
  fireEvent.click(screen.getByRole('button', { name: R.save }));
  await waitFor(() => expect(api.setRoute).toHaveBeenCalledWith('general-engineer', { vendor: 'claude', model: 'opus', effort: 'low' }));
  expect(api.deleteRoute).not.toHaveBeenCalled();

  await waitFor(() => expect(screen.queryByLabelText(R.field.vendor)).toBeNull());
  fireEvent.click(within(rowOf('frontend')).getByRole('button', { name: R.edit }));
  expect((screen.getByLabelText(R.field.vendor) as HTMLSelectElement).value).toBe('codex|gpt-5');
  expect(within(screen.getByLabelText(R.field.vendor)).getByRole('option', { name: R.noVendor })).toBeTruthy();
  fireEvent.change(screen.getByLabelText(R.field.vendor), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: R.save }));
  await waitFor(() => expect(api.deleteRoute).toHaveBeenCalledWith('frontend'));
});

test('a new role is created under its typed name', async () => {
  const { api } = setup();
  await screen.findByText('frontend', { selector: 'td' });
  fireEvent.click(screen.getByRole('button', { name: R.newRole }));
  fireEvent.change(screen.getByLabelText(R.field.name), { target: { value: 'backend' } });
  fireEvent.change(screen.getByLabelText(R.field.title), { target: { value: '后端' } });
  fireEvent.click(screen.getByRole('button', { name: R.save }));
  await waitFor(() => expect(api.saveRole).toHaveBeenCalledWith('backend', expect.objectContaining({ title: '后端', writablePaths: [] })));
});

test("the review stats table shows each pair's disagreement rate", async () => {
  const stats = vi.fn(async () => ({ pairs: [pair, { ...pair, author: 'a', reviewer: 'b', disagreementRate: null, firstRounds: 0, flagged: 0 }] }));
  setup(makeApi({ reviewStats: stats }));
  expect(await screen.findByText(R.stats.title)).toBeTruthy();
  const row = (await screen.findByText('claude/opus')).closest('tr') as HTMLElement;
  expect(within(row).getByText('codex/gpt-5')).toBeTruthy();
  expect(within(row).getByText('38%')).toBeTruthy();
  expect(within(row).getByText('8')).toBeTruthy();
  const none = screen.getByText('a').closest('tr') as HTMLElement;
  expect(within(none).getByText('—')).toBeTruthy();
});

test('the page reloads on a roles change of any task', async () => {
  const { api, bus } = setup();
  await screen.findByText('frontend', { selector: 'td' });
  const before = api.roles.mock.calls.length;
  act(() => bus.emit({ type: 'change', taskId: '', kind: 'roles' }));
  await waitFor(() => expect(api.roles.mock.calls.length).toBeGreaterThan(before));
});

test('role form: the route picker with 不设路由, and setRoute sends the effort', async () => {
  const api = makeApi({ roles: vi.fn(async () => ({
    roles: [role(), custom()], routes: [{ role: 'frontend', vendor: 'codex', model: 'gpt-5', effort: 'low' }],
  })) });
  setup(api);
  await screen.findByText('frontend', { selector: 'td' });
  fireEvent.click(within(rowOf('frontend')).getByRole('button', { name: R.edit }));
  await screen.findByRole('option', { name: 'GPT-5' });
  expect((screen.getByLabelText(R.field.effort) as HTMLSelectElement).value).toBe('low'); // pre-filled from the stored route
  fireEvent.change(screen.getByLabelText(R.field.effort), { target: { value: 'medium' } });
  fireEvent.click(screen.getByRole('button', { name: R.save }));
  await waitFor(() => expect(api.setRoute).toHaveBeenCalledWith('frontend', { vendor: 'codex', model: 'gpt-5', effort: 'medium' }));
  await waitFor(() => expect(screen.queryByLabelText(R.field.vendor)).toBeNull());
  fireEvent.click(within(rowOf('general-engineer')).getByRole('button', { name: R.edit }));
  await screen.findByRole('option', { name: 'GPT-5' });
  expect((screen.getByLabelText(R.field.effort) as HTMLSelectElement).disabled).toBe(true); // no route: nothing to tune
  fireEvent.change(screen.getByLabelText(R.field.vendor), { target: { value: 'claude|' } });
  fireEvent.click(screen.getByRole('button', { name: R.save }));
  await waitFor(() => expect(api.setRoute).toHaveBeenCalledWith('general-engineer', { vendor: 'claude', model: null, effort: null }));
});

test("the master card's form shows only title, planning instructions and route", async () => {
  const { api } = setup(makeApi({
    roles: vi.fn(async () => ({ roles: [masterRole(), role(), custom()], routes: [] })),
  }));
  await screen.findByText('orchestrator', { selector: 'td' });
  fireEvent.click(within(rowOf('orchestrator')).getByRole('button', { name: R.edit }));
  expect(screen.getByLabelText(R.field.title)).toBeTruthy();
  expect(screen.getByLabelText(R.field.planning)).toBeTruthy();
  expect(screen.getByLabelText(R.field.vendor)).toBeTruthy();
  expect(screen.getByLabelText(R.field.effort)).toBeTruthy();
  for (const f of [R.field.writablePaths, R.field.maxAutonomy, R.field.doneCommands, R.field.reviewEnabled, R.field.description, R.field.name]) {
    expect(screen.queryByLabelText(f)).toBeNull();
  }
  expect(screen.getByText(R.masterHint)).toBeTruthy();
  fireEvent.change(screen.getByLabelText(R.field.title), { target: { value: '总控' } });
  fireEvent.change(screen.getByLabelText(R.field.planning), { target: { value: '先看代码再拆' } });
  fireEvent.click(screen.getByRole('button', { name: R.save }));
  await waitFor(() => expect(api.saveRole).toHaveBeenCalledWith('orchestrator', expect.objectContaining({ title: '总控', description: '先看代码再拆' })));
});

test('the master row shows — for review and offers 恢复默认', async () => {
  setup(makeApi({ roles: vi.fn(async () => ({ roles: [masterRole(), role()], routes: [] })) }));
  await screen.findByText('orchestrator', { selector: 'td' });
  const row = within(rowOf('orchestrator'));
  expect(row.getByText(R.reviewNone)).toBeTruthy();
  expect(row.queryByText(R.reviewOff)).toBeNull();
  expect(row.getByRole('button', { name: R.reset })).toBeTruthy();
});

test('the review-role suggestions leave out the master role', async () => {
  setup(makeApi({ roles: vi.fn(async () => ({ roles: [masterRole(), role(), custom()], routes: [] })) }));
  await screen.findByText('frontend', { selector: 'td' });
  fireEvent.click(within(rowOf('frontend')).getByRole('button', { name: R.edit }));
  const values = Array.from(document.querySelectorAll('#role-names option')).map((o) => (o as HTMLOptionElement).value);
  expect(values).toEqual(['general-engineer', 'frontend']);
});

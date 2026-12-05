import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { HumanRequestView, ModelCatalog, PlanSpec } from '@trellis/api';
import { ApiError } from '../src/api/client';
import { PlanReview } from '../src/plan/PlanReview';
import { S } from '../src/strings';

afterEach(cleanup);

const plan: PlanSpec = {
  nodes: [
    { key: 'api', title: '接口', goal: '写接口', deliverables: '接口代码', doneCommands: ['npm test'], vendor: 'claude' },
    { key: 'ui', title: '界面', goal: '写界面', deliverables: '界面代码', doneCommands: ['npm run build', 'npm run lint'], dependsOn: ['api'] },
    { key: 'docs', title: '文档', goal: '写文档', deliverables: 'README', doneCommands: [], readOnly: true, dependsOn: ['api', 'ui'] },
  ],
};
const request = (detail: unknown): HumanRequestView => ({
  id: 'r1', nodeId: 'm', kind: 'plan_review', approvalKind: null, detail, status: 'open', createdAt: '',
});
const libRole = (name: string, title: string) => ({
  name, title, description: '', writablePaths: [], maxAutonomy: 'full', doneCommands: [],
  review: { enabled: true, vendor: 'other', role: 'reviewer' }, builtin: false, customized: false, master: false,
});
const catalog: ModelCatalog = {
  claude: { models: [{ value: 'opus', label: 'Opus', efforts: ['low', 'high'], defaultEffort: 'high' }, { value: 'haiku', label: 'Haiku', efforts: [], defaultEffort: null }], efforts: ['low', 'medium', 'high'], source: 'builtin' },
  codex: { models: [{ value: 'gpt-5', label: 'GPT-5', efforts: ['low', 'medium'], defaultEffort: 'medium' }], efforts: ['low', 'medium', 'high'], source: 'cli' },
};
const mount = (detail: unknown = { plan, estimateUsd: 1.234 }, respond: (id: string, r: unknown) => Promise<unknown> = async () => ({ ok: true })) => {
  const fn = vi.fn(respond);
  const roles = vi.fn(async () => ({ roles: [libRole('general-engineer', '通用工程师'), libRole('frontend', '前端'), { ...libRole('orchestrator', '主控'), master: true }], routes: [] }));
  render(<PlanReview api={{ respond: fn, roles, getModels: vi.fn(async () => catalog) } as never} request={request(detail)} vendors={['claude', 'codex']} />);
  return fn;
};
const cell = (label: string, n: number) => screen.getByLabelText(S.plan.cell(label, n)) as HTMLInputElement | HTMLTextAreaElement;
const btn = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

test('shows the estimate, with a dash when it is unknown', () => {
  mount();
  expect(screen.getByText(S.plan.estimate(1.234))).toBeTruthy();
  cleanup();
  mount({ plan, estimateUsd: null });
  expect(screen.getByText('预估成本 —')).toBeTruthy();
});

test('approving after deleting a node and editing another one submits the edited plan', async () => {
  const respond = mount();
  fireEvent.click(btn(S.plan.deleteRow(2))); // "ui" goes away; "docs" becomes row 2
  fireEvent.change(cell(S.plan.col.doneCommands, 1), { target: { value: 'npm test\n\n  npm run typecheck  \n' } });
  fireEvent.click(btn(S.plan.start));
  await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
  expect(respond).toHaveBeenCalledWith('r1', {
    decision: 'approve',
    plan: {
      nodes: [
        { key: 'api', title: '接口', goal: '写接口', deliverables: '接口代码', doneCommands: ['npm test', 'npm run typecheck'], vendor: 'claude' },
        // the deleted node is no longer a dependency of "docs"
        { key: 'docs', title: '文档', goal: '写文档', deliverables: 'README', doneCommands: [], readOnly: true, dependsOn: ['api'] },
      ],
    },
  });
});

test('every column is editable, rows can be added, and dependencies are chosen among the other rows', async () => {
  const respond = mount({ plan: { nodes: [plan.nodes[0]!] }, estimateUsd: null });
  await screen.findAllByRole('option', { name: '前端' });
  fireEvent.click(btn(S.plan.addRow));
  fireEvent.change(cell(S.plan.col.key, 2), { target: { value: 'web' } });
  fireEvent.change(cell(S.plan.col.title, 2), { target: { value: '网页' } });
  fireEvent.change(cell(S.plan.col.goal, 2), { target: { value: '做网页' } });
  fireEvent.change(cell(S.plan.col.deliverables, 2), { target: { value: '网页代码' } });
  fireEvent.change(cell(S.plan.col.resources, 2), { target: { value: '设计稿' } });
  fireEvent.change(cell(S.plan.col.boundaries, 2), { target: { value: '不动后端' } });
  fireEvent.change(cell(S.plan.col.doneCommands, 2), { target: { value: 'npm test' } });
  fireEvent.change(cell(S.plan.col.model, 2), { target: { value: 'codex|gpt-5' } });
  fireEvent.change(cell(S.plan.col.role, 2), { target: { value: 'frontend' } });
  fireEvent.click(screen.getByLabelText(S.plan.dependency(2, 'api')));
  expect(screen.queryByLabelText(S.plan.dependency(2, 'web'))).toBeNull(); // a row cannot depend on itself
  fireEvent.click(btn(S.plan.start));
  await waitFor(() => expect(respond).toHaveBeenCalled());
  expect(respond.mock.calls[0]![1]).toMatchObject({
    decision: 'approve',
    plan: { nodes: [expect.anything(), {
      key: 'web', title: '网页', goal: '做网页', deliverables: '网页代码', resources: '设计稿', boundaries: '不动后端',
      doneCommands: ['npm test'], dependsOn: ['api'], vendor: 'codex', model: 'gpt-5', role: 'frontend',
    }] },
  });
});

test('the plan review edits roles and owned paths and interfaces', async () => {
  const withOwns: PlanSpec = {
    nodes: [
      { key: 'api', title: '接口', goal: 'g', deliverables: 'd', doneCommands: [], role: 'gone', owns: { paths: ['src/api/**'], interfaces: ['auth-api', 'user-api'] } },
      { key: 'ui', title: '界面', goal: 'g', deliverables: 'd', doneCommands: [] },
    ],
  };
  const respond = mount({ plan: withOwns, estimateUsd: null });
  await screen.findAllByRole('option', { name: '前端' });
  // an empty role means the default; the unknown current role stays selectable
  const first = cell(S.plan.col.role, 1) as unknown as HTMLSelectElement;
  expect(first.value).toBe('gone');
  expect(within(first).getByRole('option', { name: S.plan.roleUnknown('gone') })).toBeTruthy();
  const second = cell(S.plan.col.role, 2) as unknown as HTMLSelectElement;
  expect(within(second).getByRole('option', { name: S.plan.roleDefault })).toBeTruthy();
  expect(second.value).toBe('');
  expect(cell(S.plan.col.ownsPaths, 1).value).toBe('src/api/**');
  expect(cell(S.plan.col.ownsInterfaces, 1).value).toBe('auth-api, user-api');

  fireEvent.change(first, { target: { value: 'frontend' } });
  fireEvent.change(cell(S.plan.col.ownsPaths, 1), { target: { value: ' web/** , , docs/*.md ' } });
  fireEvent.change(cell(S.plan.col.ownsInterfaces, 1), { target: { value: '' } });
  fireEvent.change(cell(S.plan.col.ownsInterfaces, 2), { target: { value: ' ui-kit' } });
  fireEvent.click(btn(S.plan.start));
  await waitFor(() => expect(respond).toHaveBeenCalled());
  const nodes = (respond.mock.calls[0]![1] as { plan: PlanSpec }).plan.nodes;
  expect(nodes[0]).toEqual({ key: 'api', title: '接口', goal: 'g', deliverables: 'd', doneCommands: [], role: 'frontend', owns: { paths: ['web/**', 'docs/*.md'] } });
  expect(nodes[1]).toEqual({ key: 'ui', title: '界面', goal: 'g', deliverables: 'd', doneCommands: [], owns: { interfaces: ['ui-kit'] } });
});

test('renaming a key keeps the dependencies on it', async () => {
  const respond = mount();
  fireEvent.change(cell(S.plan.col.key, 1), { target: { value: 'backend' } });
  fireEvent.click(btn(S.plan.start));
  await waitFor(() => expect(respond).toHaveBeenCalled());
  const nodes = (respond.mock.calls[0]![1] as { plan: PlanSpec }).plan.nodes;
  expect(nodes.map((n) => n.key)).toEqual(['backend', 'ui', 'docs']);
  expect(nodes[1]!.dependsOn).toEqual(['backend']);
  expect(nodes[2]!.dependsOn).toEqual(['backend', 'ui']);
});

test('"让主 agent 修改" needs feedback and sends it; "重新生成" sends the fixed request', async () => {
  const respond = mount();
  const revise = btn(S.plan.revise);
  expect(revise.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText(S.plan.feedback), { target: { value: '   ' } });
  expect(revise.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText(S.plan.feedback), { target: { value: '拆得更细一点' } });
  expect(revise.disabled).toBe(false);
  fireEvent.click(revise);
  await waitFor(() => expect(respond).toHaveBeenCalledWith('r1', { decision: 'revise', feedback: '拆得更细一点' }));
  cleanup();
  const again = mount();
  fireEvent.click(btn(S.plan.regenerate));
  await waitFor(() => expect(again).toHaveBeenCalledWith('r1', { decision: 'revise', feedback: '请重新规划整个任务。' }));
});

test("a sub-plan's review asks the node, not the master: its own revise label and regenerate text", async () => {
  const sub = (respond: (id: string, r: unknown) => Promise<unknown>) => {
    const fn = vi.fn(respond);
    const roles = vi.fn(async () => ({ roles: [], routes: [] }));
    render(<PlanReview api={{ respond: fn, roles } as never} request={request({ plan, estimateUsd: 1 })} ownerKey="lead" />);
    return fn;
  };
  let respond = sub(async () => ({ ok: true }));
  expect(screen.queryByRole('button', { name: S.plan.revise })).toBeNull();
  fireEvent.change(screen.getByLabelText(S.plan.feedback), { target: { value: '拆得更细一点' } });
  fireEvent.click(btn(S.plan.subRevise));
  await waitFor(() => expect(respond).toHaveBeenCalledWith('r1', { decision: 'revise', feedback: '拆得更细一点' }));
  cleanup();
  respond = sub(async () => ({ ok: true }));
  fireEvent.click(btn(S.plan.regenerate));
  await waitFor(() => expect(respond).toHaveBeenCalledWith('r1', { decision: 'revise', feedback: '请重新规划你的子计划。' }));
  expect(S.plan.subRevise).toBe('让节点修改');
  // The master's own review keeps its texts.
  cleanup();
  const master = mount();
  expect(btn('让主 agent 修改')).toBeTruthy();
  expect(screen.queryByRole('button', { name: S.plan.subRevise })).toBeNull();
  fireEvent.click(btn(S.plan.regenerate));
  await waitFor(() => expect(master).toHaveBeenCalledWith('r1', { decision: 'revise', feedback: '请重新规划整个任务。' }));
});

test('after a successful submit the buttons stay disabled and a queued reply text is shown', async () => {
  const respond = mount(undefined, async () => ({ ok: true, queued: true, text: '已排队，稍后处理' }));
  fireEvent.click(btn(S.plan.start));
  expect((await screen.findByRole('status')).textContent).toContain('已排队，稍后处理');
  expect(respond).toHaveBeenCalledTimes(1);
  for (const name of [S.plan.start, S.plan.regenerate, S.plan.revise, S.plan.addRow]) expect(btn(name).disabled).toBe(true);
});

test('a 409 says the request is stale and disables the buttons; other failures can be retried', async () => {
  mount(undefined, async () => { throw new ApiError(409, 'closed'); });
  fireEvent.click(btn(S.plan.start));
  expect((await screen.findByRole('alert')).textContent).toContain(S.requests.staleConflict);
  expect(btn(S.plan.start).disabled).toBe(true);
  cleanup();
  mount(undefined, async () => { throw new ApiError(500, '坏了'); });
  fireEvent.click(btn(S.plan.start));
  expect((await screen.findByRole('alert')).textContent).toContain('坏了');
  expect(btn(S.plan.start).disabled).toBe(false);
});

test('validation errors: named rows are marked, the others are listed above the table', () => {
  const errors = [
    'Node "ui" needs a non-empty goal.',
    'Node "ui" has unknown dependency "nope"; depend only on keys in this plan or on existing sibling nodes.',
    'Node "docs" uses vendor "x", which is not available; use one of: claude, codex.',
    'The dependencies contain a cycle (api -> ui -> api); remove one dependsOn link so the nodes can run in order.',
    'The plan must contain at least one node.',
  ];
  mount({ plan, estimateUsd: null, errors });
  const list = screen.getByRole('list', { name: S.plan.errorsTitle });
  expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([errors[3], errors[4]]);
  const row = (key: string): HTMLElement =>
    screen.getAllByRole('row').find((r) => within(r).queryByDisplayValue(key) !== null && r.hasAttribute('data-plan-row'))!;
  expect(row('ui').getAttribute('aria-invalid')).toBe('true');
  expect(within(row('ui')).getByText(errors[0]!)).toBeTruthy();
  expect(within(row('ui')).getByText(errors[1]!)).toBeTruthy();
  expect(row('docs').getAttribute('aria-invalid')).toBe('true');
  expect(within(row('docs')).getByText(errors[2]!)).toBeTruthy();
  expect(row('api').getAttribute('aria-invalid')).toBeNull();
});

test('without errors there is no error list', () => {
  mount();
  expect(screen.queryByRole('list', { name: S.plan.errorsTitle })).toBeNull();
});

test('clearing a key and typing it again keeps the dependencies on that row under the new key', async () => {
  const respond = mount();
  const key = cell(S.plan.col.key, 1);
  fireEvent.change(key, { target: { value: '' } });
  for (const v of ['b', 'ba', 'bac', 'back']) fireEvent.change(key, { target: { value: v } });
  expect((screen.getByLabelText(S.plan.dependency(2, 'back')) as HTMLInputElement).checked).toBe(true);
  expect((screen.getByLabelText(S.plan.dependency(3, 'back')) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(btn(S.plan.start));
  await waitFor(() => expect(respond).toHaveBeenCalled());
  const nodes = (respond.mock.calls[0]![1] as { plan: PlanSpec }).plan.nodes;
  expect(nodes[1]!.dependsOn).toEqual(['back']);
  expect(nodes[2]!.dependsOn).toEqual(['back', 'ui']);
});

test('the plan review names whose plan it is and edits mayDelegate', async () => {
  const sub: PlanSpec = { nodes: [
    { key: 'a', title: 'A', goal: 'g', deliverables: 'd', doneCommands: [], mayDelegate: true },
    { key: 'b', title: 'B', goal: 'g', deliverables: 'd', doneCommands: [] },
  ] };
  const respond = vi.fn(async () => ({ ok: true }));
  const roles = vi.fn(async () => ({ roles: [], routes: [] }));
  const { rerender } = render(<PlanReview api={{ respond, roles } as never} request={request({ plan: sub, estimateUsd: 1 })} />);
  expect(screen.getByRole('heading', { name: S.plan.masterTitle })).toBeTruthy();
  rerender(<PlanReview api={{ respond, roles } as never} request={request({ plan: sub, estimateUsd: 1 })} ownerKey="lead" />);
  expect(screen.getByRole('heading', { name: S.plan.subTitle('lead') })).toBeTruthy();
  expect((cell(S.plan.col.mayDelegate, 1) as HTMLInputElement).checked).toBe(true);
  expect((cell(S.plan.col.mayDelegate, 2) as HTMLInputElement).checked).toBe(false);
  fireEvent.click(cell(S.plan.col.mayDelegate, 1)); // untick
  fireEvent.click(cell(S.plan.col.mayDelegate, 2)); // tick
  fireEvent.click(btn(S.plan.start));
  await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
  const sent = (respond.mock.calls[0] as unknown as [string, { plan: PlanSpec }])[1].plan.nodes;
  expect(sent[0]).not.toHaveProperty('mayDelegate');
  expect(sent[1]).toMatchObject({ key: 'b', mayDelegate: true });
});

test('plan review: one model picker per row replaces vendor and model; the submitted plan carries vendor, model and effort as chosen', async () => {
  const respond = mount();
  await screen.findAllByRole('option', { name: 'GPT-5' });
  expect(screen.queryByLabelText(S.plan.cell('厂商', 1))).toBeNull();
  expect((cell(S.plan.col.model, 1) as unknown as HTMLSelectElement).value).toBe('claude|'); // the plan's vendor with no model: that CLI's default
  fireEvent.change(cell(S.plan.col.model, 2), { target: { value: 'codex|gpt-5' } });
  fireEvent.change(cell(S.plan.col.effort, 2), { target: { value: 'medium' } });
  fireEvent.change(cell(S.plan.col.model, 1), { target: { value: 'claude|opus' } });
  fireEvent.change(cell(S.plan.col.effort, 1), { target: { value: 'high' } });
  fireEvent.change(cell(S.plan.col.model, 1), { target: { value: 'claude|haiku' } }); // haiku does not take "high": back to default
  expect((cell(S.plan.col.effort, 1) as unknown as HTMLSelectElement).value).toBe('');
  fireEvent.change(cell(S.plan.col.model, 1), { target: { value: 'claude|opus' } });
  fireEvent.change(cell(S.plan.col.effort, 1), { target: { value: 'low' } });
  fireEvent.click(btn(S.plan.start));
  await waitFor(() => expect(respond).toHaveBeenCalled());
  const nodes = (respond.mock.calls[0]![1] as { plan: PlanSpec }).plan.nodes;
  expect(nodes[0]).toMatchObject({ key: 'api', vendor: 'claude', model: 'opus', effort: 'low' });
  expect(nodes[1]).toMatchObject({ key: 'ui', vendor: 'codex', model: 'gpt-5', effort: 'medium' });
});

test('plan review: a row with no model chosen has only the default effort', async () => {
  const respond = mount();
  await screen.findAllByRole('option', { name: 'GPT-5' });
  const model = cell(S.plan.col.model, 2) as unknown as HTMLSelectElement;
  expect(model.value).toBe('');
  expect(model.options[0]!.textContent).toBe('按角色或任务的设置'); // the unset entry comes first
  expect(Array.from(model.options).map((o) => o.textContent)).toContain('Codex 默认');
  const effort = cell(S.plan.col.effort, 2) as unknown as HTMLSelectElement;
  expect(effort.disabled).toBe(true);
  expect(Array.from(effort.options).map((o) => o.value)).toEqual(['']);
  fireEvent.change(model, { target: { value: 'codex|' } }); // a CLI's default: vendor only
  fireEvent.click(btn(S.plan.start));
  await waitFor(() => expect(respond).toHaveBeenCalled());
  const nodes = (respond.mock.calls[0]![1] as { plan: PlanSpec }).plan.nodes;
  expect(nodes[1]).not.toHaveProperty('model');
  expect(nodes[1]).not.toHaveProperty('effort');
  expect(nodes[1]).toMatchObject({ vendor: 'codex' });
  expect(nodes[2]).not.toHaveProperty('vendor');
});

const vendorless: PlanSpec = {
  nodes: [
    { key: 'a', title: 'A', goal: 'g', deliverables: 'd', doneCommands: [], model: 'gpt-5', effort: 'low' },
    { key: 'b', title: 'B', goal: 'g', deliverables: 'd', doneCommands: [], model: 'legacy-x' },
  ],
};

test('plan review: a vendor-less model is shown selected and submitted unchanged when untouched', async () => {
  const respond = mount({ plan: vendorless, estimateUsd: null });
  await screen.findAllByRole('option', { name: 'GPT-5' });
  expect((cell(S.plan.col.model, 1) as unknown as HTMLSelectElement).value).toBe('codex|gpt-5');
  const custom = cell(S.plan.col.model, 2) as unknown as HTMLSelectElement;
  expect(within(custom).getByRole('option', { name: S.models.custom('legacy-x') })).toBeTruthy();
  expect(custom.selectedOptions[0]!.textContent).toBe(S.models.custom('legacy-x'));
  fireEvent.click(btn(S.plan.start));
  await waitFor(() => expect(respond).toHaveBeenCalled());
  const nodes = (respond.mock.calls[0]![1] as { plan: PlanSpec }).plan.nodes;
  expect(nodes[0]).toEqual({ key: 'a', title: 'A', goal: 'g', deliverables: 'd', doneCommands: [], model: 'gpt-5', effort: 'low' });
  expect(nodes[1]).toEqual({ key: 'b', title: 'B', goal: 'g', deliverables: 'd', doneCommands: [], model: 'legacy-x' });
});

test('plan review: after the user picks another model on a vendor-less row, the new vendor and model are submitted', async () => {
  const respond = mount({ plan: vendorless, estimateUsd: null });
  await screen.findAllByRole('option', { name: 'GPT-5' });
  fireEvent.change(cell(S.plan.col.model, 1), { target: { value: 'claude|opus' } });
  fireEvent.click(btn(S.plan.start));
  await waitFor(() => expect(respond).toHaveBeenCalled());
  const nodes = (respond.mock.calls[0]![1] as { plan: PlanSpec }).plan.nodes;
  expect(nodes[0]).toMatchObject({ vendor: 'claude', model: 'opus', effort: 'low' }); // opus still offers "low"
  expect(nodes[1]).toEqual({ key: 'b', title: 'B', goal: 'g', deliverables: 'd', doneCommands: [], model: 'legacy-x' });
});

test("the plan's role picker does not offer 主控", async () => {
  mount();
  await screen.findAllByRole('option', { name: '前端' });
  expect(screen.queryByRole('option', { name: '主控' })).toBeNull();
});

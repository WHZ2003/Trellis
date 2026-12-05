import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { TaskListEntry } from '@trellis/api';
import { ApiError } from '../src/api/client';
import { TaskList } from '../src/app/TaskList';
import { S } from '../src/strings';

beforeEach(() => { window.localStorage.clear(); });
afterEach(cleanup);

const entry = (id: string, over: Partial<TaskListEntry> = {}): TaskListEntry => ({
  id, title: `任务${id}`, status: 'done', createdAt: '', finishedAt: null, costUsd: null, doneNodes: 1, totalNodes: 1,
  archivedAt: null, live: false, ...over,
});

/** A fake service: archiveTask changes the rows listTasks returns next. */
function fakeApi(rows: TaskListEntry[]) {
  let data = rows;
  const archiveTask = vi.fn(async (taskId: string, archived: boolean) => {
    data = data.map((t) => (t.id === taskId ? { ...t, archivedAt: archived ? '2026-12-04T10:00:00.000Z' : null } : t));
    return { ok: true };
  });
  return { listTasks: vi.fn(async () => data), archiveTask };
}
const row = (title: string): HTMLElement => screen.getByRole('button', { name: S.taskList.open(title) }).closest('li') as HTMLElement;

test('archived tasks are hidden until "show archived" is ticked; archive and restore go to the service', async () => {
  const api = fakeApi([entry('a'), entry('b', { archivedAt: '2026-12-01T00:00:00.000Z', status: 'failed' })]);
  render(<TaskList api={api} onOpen={() => {}} />);
  await screen.findByRole('button', { name: S.taskList.open('任务a') });
  expect(screen.queryByRole('button', { name: S.taskList.open('任务b') })).toBeNull();
  const filter = screen.getByRole('checkbox', { name: S.taskList.showArchived(1) }) as HTMLInputElement;
  expect(filter.checked).toBe(false);

  fireEvent.click(screen.getByRole('button', { name: S.taskList.archiveLabel('任务a') }));
  await waitFor(() => expect(screen.queryByRole('button', { name: S.taskList.open('任务a') })).toBeNull());
  expect(api.archiveTask).toHaveBeenCalledWith('a', true);
  expect(screen.getByText(S.taskList.allArchived)).toBeTruthy();

  fireEvent.click(screen.getByRole('checkbox', { name: S.taskList.showArchived(2) }));
  expect(within(row('任务a')).getByText(S.taskList.archived)).toBeTruthy();
  expect(within(row('任务b')).getByText(S.taskList.archived)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: S.taskList.unarchiveLabel('任务b') }));
  await waitFor(() => expect(within(row('任务b')).queryByText(S.taskList.archived)).toBeNull());
  expect(api.archiveTask).toHaveBeenLastCalledWith('b', false);
});

test('the "show archived" choice is remembered for the next visit', async () => {
  const api = fakeApi([entry('a', { archivedAt: '2026-12-01T00:00:00.000Z' })]);
  const first = render(<TaskList api={api} onOpen={() => {}} />);
  fireEvent.click(await screen.findByRole('checkbox', { name: S.taskList.showArchived(1) }));
  expect(screen.getByRole('button', { name: S.taskList.open('任务a') })).toBeTruthy();
  first.unmount();
  render(<TaskList api={api} onOpen={() => {}} />);
  expect(await screen.findByRole('button', { name: S.taskList.open('任务a') })).toBeTruthy();
});

test('a task this service runs cannot be archived; an interrupted one shows as interrupted and can be', async () => {
  const api = fakeApi([entry('r', { status: 'running', live: true }), entry('i', { status: 'running', live: false })]);
  render(<TaskList api={api} onOpen={() => {}} />);
  const live = await screen.findByRole('button', { name: S.taskList.archiveLabel('任务r') }) as HTMLButtonElement;
  expect(live.disabled).toBe(true);
  expect(live.title).toBe(S.taskList.archiveRunning);
  expect(within(row('任务r')).getByText(S.status.running)).toBeTruthy();
  expect(within(row('任务i')).getByText(S.status.interrupted)).toBeTruthy();
  expect((screen.getByRole('button', { name: S.taskList.archiveLabel('任务i') }) as HTMLButtonElement).disabled).toBe(false);
});

test('a refused archive shows the service\'s reason and keeps the task', async () => {
  const api = fakeApi([entry('a')]);
  api.archiveTask.mockRejectedValueOnce(new ApiError(409, 'a running task cannot be archived'));
  render(<TaskList api={api} onOpen={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: S.taskList.archiveLabel('任务a') }));
  expect((await screen.findByRole('alert')).textContent).toContain('a running task cannot be archived');
  expect(screen.getByRole('button', { name: S.taskList.open('任务a') })).toBeTruthy();
});

test('opening a task still works from its row', async () => {
  const opened: string[] = [];
  render(<TaskList api={fakeApi([entry('a')])} onOpen={(id) => opened.push(id)} />);
  fireEvent.click(await screen.findByRole('button', { name: S.taskList.open('任务a') }));
  expect(opened).toEqual(['a']);
});

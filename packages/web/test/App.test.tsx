import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createApi } from '../src/api/client';
import { App } from '../src/app/App';
import { S } from '../src/strings';

class FakeSocket {
  static all: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) { FakeSocket.all.push(this); }
  close(): void { this.onclose?.(); }
}

beforeEach(() => { FakeSocket.all = []; window.location.hash = '#/'; vi.stubGlobal('WebSocket', FakeSocket); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test('the disconnected banner shows only after a drop, never while first connecting', async () => {
  const api = createApi(async () => new Response('[]', { status: 200 }));
  render(<App api={api} />);
  expect(screen.queryByText(S.disconnected)).toBeNull();
  const ws = FakeSocket.all[0] as FakeSocket;
  act(() => { ws.onclose?.(); }); // a failed first attempt is still "connecting"
  expect(screen.queryByText(S.disconnected)).toBeNull();
  await act(async () => { await new Promise((r) => setTimeout(r, 1100)); });
  const ws2 = FakeSocket.all[1] as FakeSocket;
  act(() => { ws2.onopen?.(); ws2.onmessage?.({ data: JSON.stringify({ type: 'hello', serverId: 'A' }) }); });
  expect(screen.queryByText(S.disconnected)).toBeNull();
  act(() => { ws2.onclose?.(); });
  expect(screen.getByText(S.disconnected)).toBeTruthy();
  expect(await screen.findByText(S.taskList.empty)).toBeTruthy();
});

test('a node request is answered through a request card in the node panel (R2 slot) and goes to the service', async () => {
  class RO { observe(): void {} unobserve(): void {} disconnect(): void {} }
  vi.stubGlobal('ResizeObserver', RO);
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1; constructor(_t?: string) {} });
  const node = (id: string, parentId: string | null) => ({
    id, key: id, title: `节点${id}`, parentId, depth: parentId ? 1 : 0, role: 'worker', vendor: 'claude', model: null, status: 'waiting_input',
    version: 1, kind: 'work', superseded: false, stale: false, readOnly: false, mayDelegate: false, effort: null, dependsOn: [], gateAttempts: 0, owns: { paths: [], interfaces: [] }, overlaps: [], lost: false, costUsd: null, durationMs: null, hasOpenRequest: id === 'a',
  });
  const snapshot = {
    task: { id: 't1', title: '任务一', status: 'running', createdAt: '', finishedAt: null, costUsd: 0, doneNodes: 0, totalNodes: 2,
      repoPath: '/r', targetBranch: null, error: null, mergedToTarget: null, memoryCount: 0, vendors: null, archivedAt: null },
    nodes: [node('m', null), node('a', 'm')], edges: [{ from: 'm', to: 'a', kind: 'dispatch' }], estimateUsd: null, live: true,
    requests: [{ id: 'q1', nodeId: 'a', kind: 'question', approvalKind: null, detail: { question: '用哪个库？' }, status: 'open', createdAt: '' }],
  };
  const posted: unknown[] = [];
  const api = createApi(async (input, init) => {
    const url = String(input);
    if (init?.method === 'POST') { posted.push([url, init.body]); return new Response('{"ok":true}', { status: 200 }); }
    if (url.includes('/events')) return new Response('{"events":[],"nextAfter":null,"prevBefore":null}', { status: 200 });
    return new Response(JSON.stringify(snapshot), { status: 200 });
  });
  window.location.hash = '#/task/t1';
  render(<App api={api} />);
  fireEvent.click(await screen.findByRole('button', { name: /节点a/ }));
  fireEvent.change(await screen.findByLabelText(S.requests.answerLabel), { target: { value: 'SQLite' } });
  fireEvent.click(screen.getByRole('button', { name: S.requests.answer }));
  await waitFor(() => expect(posted).toEqual([['/api/requests/q1', JSON.stringify({ answer: 'SQLite' })]]));
});

test('F8: a 401 from the service (it was restarted: new token) asks for the new link instead of reconnecting forever', async () => {
  const api = createApi(async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }));
  render(<App api={api} />);
  expect(await screen.findByText(S.sessionLost)).toBeTruthy();
  expect(S.sessionLost).toContain('请打开 trellis 新打印的链接');
  expect(screen.queryByText(S.disconnected)).toBeNull();
});

test('F8: after repeated failed reconnects the banner asks for the new link', async () => {
  vi.useFakeTimers();
  try {
    const api = createApi(async () => new Response('[]', { status: 200 }));
    render(<App api={api} />);
    const first = FakeSocket.all[0] as FakeSocket;
    act(() => { first.onopen?.(); first.onmessage?.({ data: JSON.stringify({ type: 'hello', serverId: 'A' }) }); });
    act(() => { first.onclose?.(); });
    expect(screen.getByText(S.disconnected)).toBeTruthy();
    for (let i = 0; i < 5; i++) {
      act(() => { vi.advanceTimersByTime(30_000); });
      act(() => { (FakeSocket.all.at(-1) as FakeSocket).onclose?.(); });
    }
    expect(screen.getByText(S.sessionLost)).toBeTruthy();
    expect(screen.queryByText(S.disconnected)).toBeNull();
    const sockets = FakeSocket.all.length;
    act(() => { vi.advanceTimersByTime(120_000); });
    expect(FakeSocket.all).toHaveLength(sockets); // it stopped trying
  } finally { vi.useRealTimers(); }
});

test("the list top bar links to the memory page", async () => {
  const api = createApi(async () => new Response("[]", { status: 200 }));
  render(<App api={api} />);
  const link = await screen.findByRole("link", { name: S.topBar.memory });
  expect(link.getAttribute("href")).toBe("#/memory");
});

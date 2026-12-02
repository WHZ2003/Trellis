import { act, cleanup, render, screen } from '@testing-library/react';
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
  act(() => { ws.onopen?.(); });
  expect(screen.queryByText(S.disconnected)).toBeNull();
  act(() => { ws.onclose?.(); });
  expect(screen.getByText(S.disconnected)).toBeTruthy();
  expect(await screen.findByText(S.taskList.empty)).toBeTruthy();
});

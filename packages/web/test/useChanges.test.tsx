import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ChangeMessage } from '@trellis/api';
import { MAX_BACKOFF_MS, MAX_RECONNECT_FAILURES, useChanges } from '../src/api/useChanges';

class FakeSocket {
  static all: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(public url: string) { FakeSocket.all.push(this); }
  close(): void { this.closed = true; this.onclose?.(); }
  open(): void { this.onopen?.(); }
  send(m: ChangeMessage): void { this.onmessage?.({ data: JSON.stringify(m) }); }
  drop(): void { this.onclose?.(); }
}

beforeEach(() => { FakeSocket.all = []; vi.useFakeTimers(); vi.stubGlobal('WebSocket', FakeSocket); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const last = (): FakeSocket => FakeSocket.all[FakeSocket.all.length - 1] as FakeSocket;

test('useChanges reconnects with backoff and requests exactly one full refresh after every reconnect', () => {
  const seen: ChangeMessage[] = [];
  const { result, unmount } = renderHook(() => useChanges((m) => seen.push(m)));
  expect(FakeSocket.all).toHaveLength(1);
  expect(last().url).toMatch(/^ws:\/\/.+\/ws$/);
  expect(result.current.connected).toBe(false);
  expect(result.current.status).toBe('connecting');

  act(() => { last().open(); last().send({ type: 'hello', serverId: 'A' }); });
  expect(result.current.connected).toBe(true);
  act(() => { last().send({ type: 'change', taskId: 't1', kind: 'node' }); last().send({ type: 'ping' }); });
  expect(seen).toEqual([{ type: 'change', taskId: 't1', kind: 'node' }]);

  // Drops: wait 1 s, then 2 s, then 4 s (the failed attempts never open).
  act(() => { last().drop(); });
  expect(result.current.connected).toBe(false);
  expect(result.current.status).toBe('reconnecting');
  act(() => { vi.advanceTimersByTime(999); });
  expect(FakeSocket.all).toHaveLength(1);
  act(() => { vi.advanceTimersByTime(1); });
  expect(FakeSocket.all).toHaveLength(2);
  act(() => { last().drop(); vi.advanceTimersByTime(1999); });
  expect(FakeSocket.all).toHaveLength(2);
  act(() => { vi.advanceTimersByTime(1); });
  expect(FakeSocket.all).toHaveLength(3);
  act(() => { last().drop(); vi.advanceTimersByTime(3999); });
  expect(FakeSocket.all).toHaveLength(3);
  act(() => { vi.advanceTimersByTime(1); });
  expect(FakeSocket.all).toHaveLength(4);

  // Back after the outage (same server): exactly one full refresh; the backoff restarts at 1 s.
  act(() => { last().open(); last().send({ type: 'hello', serverId: 'A' }); });
  expect(seen).toHaveLength(2);
  expect(seen[1]).toEqual({ type: 'change', taskId: '*', kind: 'task' });
  act(() => { last().drop(); vi.advanceTimersByTime(1000); });
  expect(FakeSocket.all).toHaveLength(5);

  // Back as a different server: still exactly one refresh, not two.
  act(() => { last().open(); last().send({ type: 'hello', serverId: 'B' }); });
  expect(seen).toHaveLength(3);
  expect(seen[2]).toEqual({ type: 'change', taskId: '*', kind: 'task' });
  act(() => { last().send({ type: 'hello', serverId: 'B' }); });
  expect(seen).toHaveLength(3);

  unmount();
  expect(last().closed).toBe(true);
  act(() => { vi.advanceTimersByTime(60_000); });
  expect(FakeSocket.all).toHaveLength(5);
});

test('a failed first connect stays "connecting" and the first hello ever causes no refresh', () => {
  const seen: ChangeMessage[] = [];
  const { result } = renderHook(() => useChanges((m) => seen.push(m)));
  act(() => { last().drop(); });
  expect(result.current.status).toBe('connecting');
  act(() => { vi.advanceTimersByTime(1000); });
  expect(FakeSocket.all).toHaveLength(2);
  act(() => { last().drop(); vi.advanceTimersByTime(1999); });
  expect(FakeSocket.all).toHaveLength(2);
  expect(result.current.status).toBe('connecting');
  act(() => { vi.advanceTimersByTime(1); });
  expect(FakeSocket.all).toHaveLength(3);
  act(() => { last().open(); last().send({ type: 'hello', serverId: 'A' }); });
  expect(result.current.status).toBe('open');
  expect(seen).toEqual([]);
  act(() => { last().drop(); });
  expect(result.current.status).toBe('reconnecting');
});

test('F8: after a drop, five failed reconnects in a row give up as "lost"; a hello in between starts the count again', () => {
  const { result } = renderHook(() => useChanges(() => {}));
  act(() => { last().open(); last().send({ type: 'hello', serverId: 'A' }); });
  const failOnce = (): void => { act(() => { vi.advanceTimersByTime(MAX_BACKOFF_MS); }); act(() => { last().drop(); }); };
  act(() => { last().drop(); });
  for (let i = 0; i < MAX_RECONNECT_FAILURES - 1; i++) failOnce();
  expect(result.current.status).toBe('reconnecting');
  act(() => { vi.advanceTimersByTime(MAX_BACKOFF_MS); });
  act(() => { last().open(); last().send({ type: 'hello', serverId: 'A' }); }); // back: the count starts again
  expect(result.current.status).toBe('open');

  act(() => { last().drop(); });
  for (let i = 0; i < MAX_RECONNECT_FAILURES - 1; i++) failOnce();
  expect(result.current.status).toBe('reconnecting');
  failOnce();
  expect(result.current.status).toBe('lost');
  expect(result.current.connected).toBe(false);
  const sockets = FakeSocket.all.length;
  act(() => { vi.advanceTimersByTime(10 * MAX_BACKOFF_MS); });
  expect(FakeSocket.all).toHaveLength(sockets);
});

test('useChanges backoff caps at 30 s', () => {
  renderHook(() => useChanges(() => {}));
  const waits = [1000, 2000, 4000, 8000, 16000, 30000, 30000];
  waits.forEach((w, i) => {
    act(() => { last().drop(); vi.advanceTimersByTime(w - 1); });
    expect(FakeSocket.all).toHaveLength(i + 1);
    act(() => { vi.advanceTimersByTime(1); });
    expect(FakeSocket.all).toHaveLength(i + 2);
  });
});

import { useEffect, useRef, useState } from 'react';
import type { ChangeMessage } from '@trellis/api';

export const MIN_BACKOFF_MS = 1000;
export const MAX_BACKOFF_MS = 30_000;
/**
 * Failed reconnects in a row after a drop (about half a minute with the backoff) before the page gives up: a restarted
 * service has a new token, and usually a new port, so this page can never reach it again (F8).
 */
export const MAX_RECONNECT_FAILURES = 5;

/** Sent to every listener when the service was restarted (or the page cannot tell what it missed): refetch all. */
export const REFRESH_ALL: ChangeMessage = { type: 'change', taskId: '*', kind: 'task' };

const parse = (data: unknown): ChangeMessage | null => {
  if (typeof data !== 'string') return null;
  try {
    const m: unknown = JSON.parse(data);
    if (typeof m !== 'object' || m === null) return null;
    const t = (m as { type?: unknown }).type;
    return t === 'change' || t === 'hello' || t === 'ping' ? (m as ChangeMessage) : null;
  } catch { return null; }
};

export type ConnectionStatus = 'connecting' | 'open' | 'reconnecting' | 'lost';

/**
 * Live change messages from `/ws` (the session cookie authenticates the socket). After a drop it reconnects after
 * 1 s, 2 s, 4 s … at most 30 s. `status` is 'connecting' until the first hello (no "disconnected" notice before
 * the page has had a chance to connect) and 'reconnecting' after a drop; after MAX_RECONNECT_FAILURES failed
 * reconnects in a row it is 'lost' and it stops trying. Change pings missed during an outage are lost, so the first
 * `hello` after every drop emits one refresh-all change (same service or a restarted one).
 */
export function useChanges(onChange: (m: ChangeMessage) => void): { connected: boolean; status: ConnectionStatus } {
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const handler = useRef(onChange);
  handler.current = onChange;

  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = MIN_BACKOFF_MS;
    let everHello = false; // until the first hello, failed attempts are still just connecting
    let dropped = false;
    let failures = 0; // reconnects that failed since the last drop

    const connect = (): void => {
      const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${scheme}://${window.location.host}/ws`);
      socket = ws;
      ws.onopen = () => { if (!disposed) setStatus('open'); };
      ws.onmessage = (e: MessageEvent) => {
        const m = parse(e.data);
        if (disposed || m === null) return;
        if (m.type === 'hello') {
          delay = MIN_BACKOFF_MS;
          failures = 0;
          everHello = true;
          if (dropped) { dropped = false; handler.current(REFRESH_ALL); }
        } else if (m.type === 'change') handler.current(m);
      };
      ws.onclose = () => {
        if (disposed || socket !== ws) return;
        if (everHello) {
          if (dropped) failures += 1; // this was a reconnect, and it failed
          dropped = true;
          if (failures >= MAX_RECONNECT_FAILURES) { setStatus('lost'); return; }
          setStatus('reconnecting');
        }
        timer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, MAX_BACKOFF_MS);
      };
    };
    connect();

    return () => {
      disposed = true;
      clearTimeout(timer);
      const ws = socket;
      if (ws) { ws.onopen = ws.onmessage = ws.onclose = null; ws.close(); }
    };
  }, []);

  return { connected: status === 'open', status };
}

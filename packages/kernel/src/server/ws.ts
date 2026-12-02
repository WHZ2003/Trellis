import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { onStoreChange, type StoreChange } from '../store/changes.js';
import { hasValidToken, originProblem } from './auth.js';
import type { ChangeMessage } from './apiTypes.js';

export const COALESCE_MS = 100;
export const PING_MS = 20_000;

function refuse(socket: Duplex, status: number, text: string): void {
  const body = JSON.stringify({ error: text });
  socket.end(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Forbidden'}\r\nContent-Type: application/json\r\n`
    + `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}

/**
 * Live notifications on `/ws`: `hello` on connect, then `change` messages (coalesced per connection by
 * task, node and kind within 100 ms) and a `ping` every 20 s. The upgrade makes the same Host, Origin and token
 * checks as the API. Returns a function that closes every socket.
 */
export function attachWebSocket(server: Server, opts: { token: string; port: () => number; serverId: string }): () => void {
  const wss = new WebSocketServer({ noServer: true });

  const onUpgrade = (req: IncomingMessage, socket: Duplex): void => {
    socket.on('error', () => { /* a client that vanished mid-handshake */ });
    let pathname = '';
    try { pathname = new URL(req.url ?? '/', 'http://localhost').pathname; } catch { /* treated as not found below */ }
    if (pathname !== '/ws') { refuse(socket, 403, 'forbidden'); return; }
    const problem = originProblem(req.headers, opts.port());
    if (problem) { refuse(socket, 403, problem); return; }
    if (!hasValidToken(req.headers, opts.token, opts.port())) { refuse(socket, 401, 'unauthorized'); return; }
    wss.handleUpgrade(req, socket, Buffer.alloc(0), (ws) => connect(ws));
  };

  function connect(ws: WebSocket): void {
    const send = (m: ChangeMessage): void => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
    };
    const pending = new Map<string, ChangeMessage>();
    let flushTimer: NodeJS.Timeout | null = null;
    const flush = (): void => {
      flushTimer = null;
      for (const m of pending.values()) send(m);
      pending.clear();
    };
    const unsubscribe = onStoreChange((c: StoreChange) => {
      const key = `${c.taskId}\u0000${c.nodeId ?? ''}\u0000${c.kind}`;
      if (!pending.has(key)) {
        pending.set(key, c.nodeId === undefined ? { type: 'change', taskId: c.taskId, kind: c.kind }
          : { type: 'change', taskId: c.taskId, nodeId: c.nodeId, kind: c.kind });
      }
      if (flushTimer === null) { flushTimer = setTimeout(flush, COALESCE_MS); flushTimer.unref(); }
    });
    const pinger = setInterval(() => send({ type: 'ping' }), PING_MS);
    pinger.unref();
    const cleanup = (): void => {
      unsubscribe();
      clearInterval(pinger);
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = null;
      pending.clear();
    };
    ws.on('close', cleanup);
    ws.on('error', () => { cleanup(); ws.terminate(); });
    send({ type: 'hello', serverId: opts.serverId });
  }

  server.on('upgrade', onUpgrade);
  return () => {
    server.off('upgrade', onUpgrade);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  };
}

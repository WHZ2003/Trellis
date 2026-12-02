import { afterEach, beforeEach, expect, test } from 'vitest';
import WebSocket from 'ws';
import type { ChangeMessage } from '../../src/server/apiTypes.js';
import { appendEvent, createNode, createTask, updateNode } from '../../src/store/repo.js';
import { startHarness, type Harness } from './harness.js';

let h: Harness;
beforeEach(async () => { h = await startHarness(); });
afterEach(async () => { await h.close(); });

const wsUrl = (): string => `ws://127.0.0.1:${h.port}/ws`;

/** Resolves with the HTTP status of a refused upgrade, or 'open'. */
function tryConnect(headers: Record<string, string>): Promise<number | 'open'> {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl(), { headers });
    ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); res.resume(); ws.terminate(); });
    ws.on('error', () => { /* the refusal is reported through unexpected-response */ });
    ws.on('open', () => { ws.close(); resolve('open'); });
  });
}

function collect(ws: WebSocket): ChangeMessage[] {
  const got: ChangeMessage[] = [];
  ws.on('message', (d) => { got.push(JSON.parse(d.toString()) as ChangeMessage); });
  return got;
}
const opened = (ws: WebSocket): Promise<void> => new Promise((resolve, reject) => { ws.on('open', () => resolve()); ws.on('error', reject); });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('ws without a token or with a bad origin or host is refused', async () => {
  expect(await tryConnect({})).toBe(401);
  expect(await tryConnect({ 'X-Trellis-Token': 'bad' })).toBe(401);
  expect(await tryConnect({ 'X-Trellis-Token': h.token, Origin: 'http://evil.example' })).toBe(403);
  expect(await tryConnect({ 'X-Trellis-Token': h.token, Host: 'evil.example:80' })).toBe(403);
  expect(await tryConnect({ 'X-Trellis-Token': h.token })).toBe('open');
  expect(await tryConnect({ Cookie: `trellis_token_${h.port}=${h.token}`, Origin: `http://localhost:${h.port}` })).toBe('open');
  expect(await tryConnect({ Cookie: `trellis_token=${h.token}` })).toBe(401);
});

test('ws with token gets hello (same serverId as /api/session), then coalesced changes', async () => {
  const taskId = createTask(h.db, { title: 't', description: 'd', repoPath: h.tmp, mode: 'graph' }).id;
  const nodeId = createNode(h.db, { taskId, parentId: null, role: 'worker', vendor: 'fake', model: null, brief: 'b', cwd: h.tmp }).id;
  const other = createNode(h.db, { taskId, parentId: null, role: 'worker', vendor: 'fake', model: null, brief: 'b', cwd: h.tmp }).id;
  await sleep(150); // let the writes above flush so they do not count below

  const ws = new WebSocket(wsUrl(), { headers: { 'X-Trellis-Token': h.token } });
  const got = collect(ws);
  await opened(ws);
  await sleep(50);
  const session = await (await fetch(`${h.url}/api/session`, { headers: { 'X-Trellis-Token': h.token } })).json() as { serverId: string };
  expect(got[0]).toEqual({ type: 'hello', serverId: session.serverId });

  for (let i = 0; i < 5; i++) appendEvent(h.db, nodeId, { kind: 'assistant_text', text: `m${i}` });
  appendEvent(h.db, other, { kind: 'assistant_text', text: 'x' });
  updateNode(h.db, nodeId, { summary: 's' });
  await sleep(300);
  const changes = got.filter((m) => m.type === 'change');
  expect(changes.filter((m) => m.type === 'change' && m.nodeId === nodeId && m.kind === 'event')).toHaveLength(1);
  expect(changes.filter((m) => m.type === 'change' && m.nodeId === other && m.kind === 'event')).toHaveLength(1);
  expect(changes.filter((m) => m.type === 'change' && m.nodeId === nodeId && m.kind === 'node')).toHaveLength(1);
  expect(changes).toHaveLength(3);

  // After the window a new write is delivered again.
  appendEvent(h.db, nodeId, { kind: 'assistant_text', text: 'later' });
  await sleep(250);
  expect(got.filter((m) => m.type === 'change')).toHaveLength(4);
  ws.close();
});

test('close() ends open sockets promptly and stops listening to the store', async () => {
  const ws = new WebSocket(wsUrl(), { headers: { 'X-Trellis-Token': h.token } });
  await opened(ws);
  const closed = new Promise<void>((resolve) => ws.on('close', () => resolve()));
  const t0 = Date.now();
  await h.stopServer();
  await closed;
  expect(Date.now() - t0).toBeLessThan(2000);
  await h.stopServer(); // closing twice is safe
});

import { describe, it, expect, vi } from 'vitest';
import { AppServerClient, RpcError } from '../../../src/adapters/codex/appServer.js';

function make(onServerRequest: (m: string, p: unknown) => Promise<unknown> = async () => null) {
  const lines: string[] = [];
  const notes: [string, unknown][] = [];
  const client = new AppServerClient((l) => { lines.push(l); return true; },
    { onNotification: (m, p) => notes.push([m, p]), onServerRequest });
  return { client, lines, notes };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('AppServerClient', () => {
  it('responses are matched to requests by id', async () => {
    const { client, lines } = make();
    const a = client.request<{ n: number }>('a', { x: 1 }, 1000);
    const b = client.request<{ n: number }>('b', {}, 1000);
    expect(JSON.parse(lines[0]!)).toEqual({ id: 1, method: 'a', params: { x: 1 } });
    expect(JSON.parse(lines[1]!).id).toBe(2);
    client.handleLine('{"id":2,"result":{"n":2}}');
    client.handleLine('{"id":1,"result":{"n":1}}');
    expect(await a).toEqual({ n: 1 });
    expect(await b).toEqual({ n: 2 });
  });

  it('an error response rejects with RpcError code and message', async () => {
    const { client } = make();
    const p = client.request('a', {}, 1000);
    client.handleLine('{"id":1,"error":{"code":-32601,"message":"nope"}}');
    const e = await p.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RpcError);
    expect((e as RpcError).code).toBe(-32601);
    expect((e as RpcError).message).toBe('nope');
  });

  it("a server request is answered with the handler's result under the same id", async () => {
    const seen: unknown[] = [];
    const { client, lines } = make(async (m, p) => { seen.push([m, p]); return { decision: 'accept' }; });
    expect(client.handleLine('{"id":"s7","method":"item/commandExecution/requestApproval","params":{"command":"ls"}}')).toBe(true);
    await flush();
    expect(seen).toEqual([['item/commandExecution/requestApproval', { command: 'ls' }]]);
    expect(JSON.parse(lines[0]!)).toEqual({ id: 's7', result: { decision: 'accept' } });
  });

  it('a rejecting handler is answered with error -32603', async () => {
    const { client, lines } = make(async () => { throw new Error('boom'); });
    client.handleLine('{"id":5,"method":"x","params":{}}');
    await flush();
    expect(JSON.parse(lines[0]!)).toEqual({ id: 5, error: { code: -32603, message: 'boom' } });
  });

  it('a handler rejecting with an RpcError is answered with that code', async () => {
    const { client, lines } = make(async () => { throw new RpcError(-32601, 'not supported by Trellis'); });
    client.handleLine('{"id":"s1","method":"attestation/generate","params":{}}');
    await flush();
    expect(JSON.parse(lines[0]!)).toEqual({ id: 's1', error: { code: -32601, message: 'not supported by Trellis' } });
  });

  it('a request times out and a late response is ignored', async () => {
    vi.useFakeTimers();
    try {
      const { client, notes } = make();
      const caught = client.request('a', {}, 50).catch((x: unknown) => x);
      await vi.advanceTimersByTimeAsync(60);
      expect(await caught).toBeInstanceOf(Error);
      expect(client.handleLine('{"id":1,"result":{}}')).toBe(true);
      expect(notes).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('failAll rejects every pending request', async () => {
    const { client } = make();
    const a = client.request('a', {}, 1000).catch((x: unknown) => x);
    const b = client.request('b', {}, 1000).catch((x: unknown) => x);
    client.failAll('process exited');
    expect(((await a) as Error).message).toBe('process exited');
    expect(((await b) as Error).message).toBe('process exited');
  });

  it('lines without the jsonrpc field are accepted and written without it', () => {
    const { client, lines, notes } = make();
    client.notify('initialized');
    client.notify('x', { a: 1 });
    void client.request('r', {}, 1000).catch(() => {});
    for (const l of lines) expect(JSON.parse(l)).not.toHaveProperty('jsonrpc');
    expect(JSON.parse(lines[0]!)).toEqual({ method: 'initialized' });
    expect(client.handleLine('{"method":"turn/started","params":{"a":1}}')).toBe(true);
    expect(notes).toEqual([['turn/started', { a: 1 }]]);
    client.failAll('done');
  });

  it('a non-JSON line returns false', () => {
    const { client } = make();
    expect(client.handleLine('not json')).toBe(false);
    expect(client.handleLine('[1,2]')).toBe(false);
    expect(client.handleLine('{"foo":1}')).toBe(false);
  });
});

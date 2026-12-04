import { afterEach, describe, expect, test } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import http from 'node:http';
import net from 'node:net';
import { startToolServer, type ToolHandlers, type ToolHost, type ToolReply } from '../../src/mcp/toolServer.js';
import { QUESTION_SENT, SUBMITTED } from '../../src/graph/toolHandlers.js';
import type { McpEndpoint } from '../../src/core/types.js';

const base = { key: 'a', title: 'A', goal: 'g', deliverables: 'd', doneCommands: ['true'] };

function recordingHandlers(reply: ToolReply = { ok: true, text: 'fine' }, hookThrows = false) {
  const calls: unknown[][] = [];
  const rec = (name: string) => async (nodeId: string, a: unknown): Promise<ToolReply> => { calls.push([name, nodeId, a]); return reply; };
  const signals: (AbortSignal | undefined)[] = [];
  const handlers: ToolHandlers = {
    planSubmit: rec('planSubmit'), nodeAdd: rec('nodeAdd'), nodeMessage: rec('nodeMessage'), nodeRerun: rec('nodeRerun'),
    taskFinish: rec('taskFinish'), nodeFinish: rec('nodeFinish'), askHuman: rec('askHuman'), reportProgress: rec('reportProgress'),
    permission: async (nodeId, a, signal) => { calls.push(['permission', nodeId, a]); signals.push(signal); return reply; },
    memorySearch: rec('memorySearch'), memoryGet: rec('memoryGet'), memoryWrite: rec('memoryWrite'), registryLookup: rec('registryLookup'), channelAsk: rec('channelAsk'), reviewSubmit: rec('reviewSubmit'), decisionConfirm: rec('decisionConfirm'),
    hook: async (nodeId, body) => { calls.push(['hook', nodeId, body]); if (hookThrows) throw new Error('boom'); return { echoed: body as never }; },
  };
  return { handlers, calls, signals };
}

const hosts: ToolHost[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  for (const h of hosts.splice(0)) await h.close();
});
async function start(h: ToolHandlers): Promise<ToolHost> { const host = await startToolServer(h); hosts.push(host); return host; }
async function connect(ep: McpEndpoint): Promise<Client> {
  const c = new Client({ name: 't', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(ep.url)));
  clients.push(c);
  return c;
}
const text = (r: unknown): string => ((r as { content: { text: string }[] }).content[0]?.text) ?? '';

describe('toolServer', () => {
  test('planner and worker nodes see different tools', async () => {
    const host = await start(recordingHandlers().handlers);
    const p = await connect(host.register('n1', 'planner')); const w = await connect(host.register('n2', 'worker'));
    expect((await p.listTools()).tools.map((t) => t.name).sort()).toEqual(
      ['ask_human', 'channel_ask', 'decision_confirm', 'memory_get', 'memory_search', 'memory_write', 'node_add', 'node_message', 'node_rerun', 'permission', 'plan_submit', 'registry_lookup', 'report_progress', 'task_finish']);
    expect((await w.listTools()).tools.map((t) => t.name).sort()).toEqual(['ask_human', 'channel_ask', 'memory_get', 'memory_search', 'memory_write', 'permission', 'registry_lookup', 'report_progress']);
  });

  test('the delegate toolset has the worker tools plus plan_submit, node_add, node_message, node_rerun, node_finish and decision_confirm', async () => {
    const { handlers, calls } = recordingHandlers();
    const host = await start(handlers);
    const d = await connect(host.register('d1', 'delegate'));
    const w = await connect(host.register('w1', 'worker'));
    const p = await connect(host.register('p1', 'planner'));
    const names = async (c: Client): Promise<string[]> => (await c.listTools()).tools.map((t) => t.name).sort();
    expect(await names(d)).toEqual([...await names(w), 'decision_confirm', 'node_add', 'node_finish', 'node_message', 'node_rerun', 'plan_submit'].sort());
    expect(await names(p)).not.toContain('node_finish');
    expect(await names(d)).not.toContain('task_finish');
    // node_finish reaches its handler with the caller's id; task_finish is not the delegating node's to call.
    expect(text(await d.callTool({ name: 'node_finish', arguments: { outcome: 'done', summary: 's' } }))).toBe('fine');
    expect(calls).toContainEqual(['nodeFinish', 'd1', { outcome: 'done', summary: 's' }]);
    const refused = await d.callTool({ name: 'task_finish', arguments: { outcome: 'done', summary: 's' } }).then((x) => x, () => ({ isError: true }));
    expect(refused.isError).toBe(true);
    expect(calls.filter((c) => c[0] === 'taskFinish')).toEqual([]);
    const bad = await d.callTool({ name: 'node_finish', arguments: { outcome: 'maybe', summary: 's' } }).then((x) => x, () => ({ isError: true }));
    expect(bad.isError).toBe(true);
    // A plan node may carry mayDelegate; it reaches the handler as given.
    await d.callTool({ name: 'plan_submit', arguments: { nodes: [{ ...base, mayDelegate: true }] } });
    expect(calls).toContainEqual(['planSubmit', 'd1', { nodes: [{ ...base, mayDelegate: true }] }]);
    await p.callTool({ name: 'plan_submit', arguments: { nodes: [{ ...base, mayDelegate: false }] } });
    expect(calls).toContainEqual(['planSubmit', 'p1', { nodes: [{ ...base, mayDelegate: false }] }]);
  });

  test('a reviewer node sees only review_submit, memory_search, memory_get and permission', async () => {
    const { handlers, calls } = recordingHandlers();
    const host = await start(handlers);
    const r = await connect(host.register('r1', 'reviewer'));
    expect((await r.listTools()).tools.map((t) => t.name).sort()).toEqual(['memory_get', 'memory_search', 'permission', 'review_submit']);
    const review = { reasoning: 'Read it.', verdict: 'changes', findings: [{ title: 't', detail: 'd', severity: 'red', command: 'npm test', line: 3 }] };
    expect(text(await r.callTool({ name: 'review_submit', arguments: review }))).toBe('fine');
    expect(calls).toContainEqual(['reviewSubmit', 'r1', review]);
    const refused = await r.callTool({ name: 'ask_human', arguments: { question: 'q' } });
    expect(refused.isError).toBe(true);
    const w = await connect(host.register('w1', 'worker'));
    expect((await w.listTools()).tools.map((t) => t.name)).not.toContain('review_submit');
  });

  test('endpoint has the trellis name and a loopback url with a token', async () => {
    const host = await start(recordingHandlers().handlers);
    const ep = host.register('n1', 'worker');
    expect(ep.name).toBe('trellis');
    expect(ep.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[A-Za-z0-9_-]{32}$/);
  });

  test('a tool call reaches the handler with the caller node id and parsed arguments', async () => {
    const { handlers, calls } = recordingHandlers();
    const host = await start(handlers);
    const client = await connect(host.register('n1', 'planner'));
    const r = await client.callTool({ name: 'plan_submit', arguments: { nodes: [base] } });
    expect(calls).toContainEqual(['planSubmit', 'n1', { nodes: [base] }]);
    expect(text(r)).toBe('fine');
    expect(r.isError).toBeFalsy();
    // doneCommands defaults to [], other optional keys are not invented
    await client.callTool({ name: 'node_add', arguments: { nodes: [{ key: 'r', title: 'R', goal: 'g', deliverables: 'd', readOnly: true, vendor: 'codex' }], notes: 'x' } });
    expect(calls).toContainEqual(['nodeAdd', 'n1', { nodes: [{ key: 'r', title: 'R', goal: 'g', deliverables: 'd', readOnly: true, vendor: 'codex', doneCommands: [] }], notes: 'x' }]);
    await client.callTool({ name: 'node_message', arguments: { key: 'a', message: 'hi' } });
    await client.callTool({ name: 'node_rerun', arguments: { key: 'a', vendor: 'claude' } });
    await client.callTool({ name: 'node_rerun', arguments: { key: 'b', doneCommands: ['npm test'] } });
    await client.callTool({ name: 'decision_confirm', arguments: { id: 'd1', evidence: 'checked' } });
    await client.callTool({ name: 'task_finish', arguments: { outcome: 'done', summary: 's' } });
    expect(calls).toContainEqual(['nodeMessage', 'n1', { key: 'a', message: 'hi' }]);
    expect(calls).toContainEqual(['nodeRerun', 'n1', { key: 'a', vendor: 'claude' }]);
    expect(calls).toContainEqual(['nodeRerun', 'n1', { key: 'b', doneCommands: ['npm test'] }]);
    expect(calls).toContainEqual(['decisionConfirm', 'n1', { id: 'd1', evidence: 'checked' }]);
    expect(calls).toContainEqual(['taskFinish', 'n1', { outcome: 'done', summary: 's' }]);
  });

  test('worker tools reach handlers with the worker node id', async () => {
    const { handlers, calls } = recordingHandlers();
    const host = await start(handlers);
    const client = await connect(host.register('w1', 'worker'));
    await client.callTool({ name: 'ask_human', arguments: { question: 'which?' } });
    const entry = { satisfied: false, looping: false, progressing: true, next: 'go', knownFacts: ['f'] };
    await client.callTool({ name: 'report_progress', arguments: entry });
    expect(calls).toContainEqual(['askHuman', 'w1', { question: 'which?' }]);
    expect(calls).toContainEqual(['reportProgress', 'w1', entry]);
  });

  test('handler ok:false becomes an MCP error result with the text', async () => {
    const host = await start(recordingHandlers({ ok: false, text: 'plan rejected: x' }).handlers);
    const client = await connect(host.register('n1', 'planner'));
    const r = await client.callTool({ name: 'plan_submit', arguments: { nodes: [base] } });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe('plan rejected: x');
  });

  test('a throwing handler returns an error result and the server keeps working', async () => {
    const { handlers } = recordingHandlers();
    handlers.askHuman = async () => { throw new Error('boom'); };
    const host = await start(handlers);
    const client = await connect(host.register('n1', 'worker'));
    const r = await client.callTool({ name: 'ask_human', arguments: { question: 'q' } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('boom');
    const r2 = await client.callTool({ name: 'report_progress', arguments: { satisfied: true, looping: false, progressing: true, next: 'n' } });
    expect(r2.isError).toBeFalsy();
  });

  test('arguments that fail the schema are rejected without calling the handler', async () => {
    const { handlers, calls } = recordingHandlers();
    const host = await start(handlers);
    const client = await connect(host.register('n1', 'planner'));
    const bad = [
      { name: 'plan_submit', arguments: { nodes: [{ key: 'a' }] } },
      { name: 'task_finish', arguments: { outcome: 'maybe', summary: 's' } },
      { name: 'node_rerun', arguments: { key: 'a', vendor: 'gemini' } },
      { name: 'node_rerun', arguments: { key: 'a', doneCommands: 'npm test' } },
      { name: 'node_rerun', arguments: { key: 'a', doneCommands: [1] } },
    ];
    for (const call of bad) {
      const r = await client.callTool(call).then((x) => x, (e: unknown) => ({ isError: true, thrown: e }));
      expect(r.isError).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  test('node_rerun tells the planner it can replace the check commands', async () => {
    const host = await start(recordingHandlers().handlers);
    const tools = (await (await connect(host.register('n1', 'planner'))).listTools()).tools;
    const rerun = tools.find((t) => t.name === 'node_rerun')!;
    expect(rerun.description).toContain('doneCommands');
    expect(Object.keys(rerun.inputSchema.properties ?? {})).toContain('doneCommands');
  });

  test('node_message is described as instructions for a failed child only', async () => {
    const host = await start(recordingHandlers().handlers);
    const tools = (await (await connect(host.register('n1', 'planner'))).listTools()).tools;
    expect(tools.find((t) => t.name === 'node_message')!.description).toBe(
      'Give new instructions to one of your FAILED child nodes; it resumes in the same session and worktree. Not for running or done nodes (use node_rerun for done ones).');
  });

  test('a worker cannot call planner tools', async () => {
    const { handlers, calls } = recordingHandlers();
    const host = await start(handlers);
    const client = await connect(host.register('w1', 'worker'));
    const r = await client.callTool({ name: 'task_finish', arguments: { outcome: 'done', summary: 's' } }).then((x) => x, () => ({ isError: true }));
    expect(r.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  test('unknown token gets 404; unregistered token stops working; other methods get 405', async () => {
    const host = await start(recordingHandlers().handlers);
    const ep = host.register('n1', 'worker');
    const port = new URL(ep.url).port;
    const bogus = `http://127.0.0.1:${port}/mcp/not-a-token`;
    const post = (url: string) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
    const r404 = await post(bogus);
    expect(r404.status).toBe(404);
    expect(await r404.text()).toBe('');
    expect((await fetch(ep.url, { method: 'GET' })).status).toBe(405);
    expect((await fetch(ep.url, { method: 'DELETE' })).status).toBe(405);
    expect((await post(ep.url)).status).not.toBe(404);
    host.unregister('n1');
    expect((await post(ep.url)).status).toBe(404);
  });

  test('register returns hookUrl with the same token', async () => {
    const host = await start(recordingHandlers().handlers);
    const ep = host.register('n1', 'worker');
    const token = ep.url.split('/').pop();
    expect(ep.hookUrl).toBe(`http://127.0.0.1:${new URL(ep.url).port}/hook/${token}`);
  });

  test("the hook route answers POST with the handler's JSON and 404 for an unknown token or after unregister", async () => {
    const { handlers, calls } = recordingHandlers();
    const host = await start(handlers);
    const ep = host.register('n1', 'worker');
    const post = (url: string, body: string) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    const r = await post(ep.hookUrl!, JSON.stringify({ hook_event_name: 'PreToolUse' }));
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('application/json');
    expect(await r.json()).toEqual({ echoed: { hook_event_name: 'PreToolUse' } });
    expect(calls).toContainEqual(['hook', 'n1', { hook_event_name: 'PreToolUse' }]);
    expect((await post(ep.hookUrl!, '{nope')).status).toBe(400);
    expect((await fetch(ep.hookUrl!, { method: 'GET' })).status).toBe(405);
    expect((await post(ep.hookUrl!.replace(/\/hook\/.*/, '/hook/not-a-token'), '{}')).status).toBe(404);
    host.unregister('n1');
    expect((await post(ep.hookUrl!, '{}')).status).toBe(404);
  });

  test('a throwing hook handler answers 200 {}', async () => {
    const host = await start(recordingHandlers(undefined, true).handlers);
    const ep = host.register('n1', 'worker');
    const r = await fetch(ep.hookUrl!, { method: 'POST', body: '{}' });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({});
  });

  test('memory tools reach the handlers', async () => {
    const { handlers, calls } = recordingHandlers();
    const host = await start(handlers);
    const c = await connect(host.register('n1', 'worker'));
    await c.callTool({ name: 'memory_search', arguments: { query: 'q', type: 'fact' } });
    await c.callTool({ name: 'memory_get', arguments: { id: 'f1' } });
    await c.callTool({ name: 'memory_write', arguments: { type: 'note', title: 't', body: 'b', invalidates: { id: 'f1', reason: 'r' } } });
    expect(calls).toContainEqual(['memorySearch', 'n1', { query: 'q', type: 'fact' }]);
    expect(calls).toContainEqual(['memoryGet', 'n1', { id: 'f1' }]);
    expect(calls).toContainEqual(['memoryWrite', 'n1', { type: 'note', title: 't', body: 'b', invalidates: { id: 'f1', reason: 'r' } }]);
  });

  test('channel_ask reaches the handler from both toolsets', async () => {
    const { handlers, calls } = recordingHandlers();
    const host = await start(handlers);
    const w = await connect(host.register('n2', 'worker'));
    const p = await connect(host.register('n1', 'planner'));
    await w.callTool({ name: 'channel_ask', arguments: { to: 'auth', question: 'What is the token shape?' } });
    await p.callTool({ name: 'channel_ask', arguments: { to: 'src/a.ts', question: 'Why?' } });
    expect(calls).toContainEqual(['channelAsk', 'n2', { to: 'auth', question: 'What is the token shape?' }]);
    expect(calls).toContainEqual(['channelAsk', 'n1', { to: 'src/a.ts', question: 'Why?' }]);
  });

  test('registry_lookup reaches the handler from both toolsets, and a plan node may carry owns', async () => {
    const { handlers, calls } = recordingHandlers();
    const host = await start(handlers);
    const w = await connect(host.register('n2', 'worker'));
    const p = await connect(host.register('n1', 'planner'));
    await w.callTool({ name: 'registry_lookup', arguments: { query: 'auth-api' } });
    await p.callTool({ name: 'registry_lookup', arguments: { query: 'src/a.ts' } });
    await p.callTool({ name: 'plan_submit', arguments: { nodes: [{ ...base, owns: { paths: ['src/**'], interfaces: ['x-api'] } }] } });
    expect(calls).toContainEqual(['registryLookup', 'n2', { query: 'auth-api' }]);
    expect(calls).toContainEqual(['registryLookup', 'n1', { query: 'src/a.ts' }]);
    expect(calls).toContainEqual(['planSubmit', 'n1', { nodes: [{ ...base, owns: { paths: ['src/**'], interfaces: ['x-api'] } }] }]);
  });

  test('server listens on 127.0.0.1 only and close() frees the port', async () => {
    const host = await startToolServer(recordingHandlers().handlers);
    const ep = host.register('n1', 'worker');
    const port = Number(new URL(ep.url).port);
    const client = await connect(ep);
    await client.listTools();
    const probe = (h: string) => new Promise<boolean>((res) => {
      const s = net.connect({ host: h, port }); s.once('connect', () => { s.destroy(); res(true); }); s.once('error', () => res(false));
    });
    expect(await probe('127.0.0.1')).toBe(true);
    expect(await probe('::1')).toBe(false);
    await host.close();
    expect(await probe('127.0.0.1')).toBe(false);
    await new Promise<void>((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(port, '127.0.0.1', () => s.close(() => res())); });
  });
  describe('request limits (R6)', () => {
    /**
     * One raw POST to the endpoint, with exactly the given headers; resolves with the status (or 'closed').
     * `partial`: only that many bytes of the body are ever sent (the declared length stays the full one).
     */
    function post(ep: McpEndpoint, headers: Record<string, string>, body: string, partial?: number): Promise<number | 'closed'> {
      return new Promise((resolve) => {
        const u = new URL(ep.url);
        const req = http.request({ host: '127.0.0.1', port: Number(u.port), path: u.pathname, method: 'POST', setHost: false,
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
            'content-length': String(Buffer.byteLength(body)), ...headers } },
        (res) => { res.resume(); resolve(res.statusCode ?? 0); req.destroy(); });
        req.on('error', () => resolve('closed'));
        if (partial === undefined) req.end(body); else req.write(body.slice(0, partial));
      });
    }
    const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });

    test('a body over 1 MiB is answered 413', async () => {
      const host = await start(recordingHandlers().handlers);
      const ep = host.register('n1', 'worker');
      const port = new URL(ep.url).port;
      const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(1024 * 1024 + 10) } });
      expect(await post(ep, { host: `127.0.0.1:${port}` }, big, 10)).toBe(413); // answered without the rest of the body
    });

    test('only 127.0.0.1:<port> and localhost:<port> are accepted as Host', async () => {
      const host = await start(recordingHandlers().handlers);
      const ep = host.register('n1', 'worker');
      const port = new URL(ep.url).port;
      expect(await post(ep, { host: `127.0.0.1:${port}` }, ping)).toBe(200);
      expect(await post(ep, { host: `LocalHost:${port}` }, ping)).toBe(200);
      for (const bad of ['evil.example', `evil.example:${port}`, `127.0.0.1:${Number(port) + 1}`, '127.0.0.1', `localhost.evil.com:${port}`]) {
        expect(await post(ep, { host: bad }, ping)).toBe(403);
      }
    });
  });

  test('permission tool: reaches the handler with the call, replies with the handler text', async () => {
    const { handlers, calls, signals } = recordingHandlers({ ok: true, text: '{"behavior":"allow"}' });
    const host = await start(handlers);
    for (const toolset of ['planner', 'worker'] as const) {
      const client = await connect(host.register(`n-${toolset}`, toolset));
      const r = await client.callTool({ name: 'permission', arguments: { tool_name: 'PowerShell', input: { command: 'node --version' }, tool_use_id: 'tu1' } });
      expect(text(r)).toBe('{"behavior":"allow"}');
      expect(r.isError).toBeFalsy();
      expect(calls).toContainEqual(['permission', `n-${toolset}`, { tool_name: 'PowerShell', input: { command: 'node --version' }, tool_use_id: 'tu1' }]);
    }
    expect(signals.every((s) => s instanceof AbortSignal && !s.aborted)).toBe(true);
  });

  test('the per-call signal aborts when the client disconnects before the reply', async () => {
    let seen: AbortSignal | undefined;
    let started!: () => void;
    const gotCall = new Promise<void>((r) => { started = r; });
    const { handlers } = recordingHandlers();
    handlers.permission = (_n, _a, signal) => new Promise<ToolReply>((resolve) => {
      seen = signal; started();
      signal?.addEventListener('abort', () => resolve({ ok: true, text: 'late' }), { once: true });
    });
    const host = await start(handlers);
    const u = new URL(host.register('n1', 'worker').url);
    const req = http.request({ host: '127.0.0.1', port: Number(u.port), path: u.pathname, method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' } });
    req.on('error', () => {});
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'permission', arguments: { tool_name: 'X', input: {} } } }));
    await gotCall;
    expect(seen!.aborted).toBe(false);
    req.destroy();
    for (const end = Date.now() + 5000; !seen!.aborted && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
    expect(seen!.aborted).toBe(true);
  });

  test('tool descriptions tell the truth about interactive runs', async () => {
    const host = await start(recordingHandlers().handlers);
    const tools = (await (await connect(host.register('n1', 'planner'))).listTools()).tools;
    const d = (n: string): string => tools.find((t) => t.name === n)!.description ?? '';
    const SUB = "Submitted for the user's review";
    const SENT = 'Your question was sent to the user';
    expect(d('plan_submit')).toContain(`If the reply says "${SUB}", end your turn; you will be woken with the decision. Otherwise the reply tells you`);
    expect(d('ask_human')).toContain(`If the reply says "${SENT}", end your turn; you will be resumed with the answer. Otherwise the reply contains the answer.`);
    expect(SUBMITTED.text).toContain(SUB);
    expect(QUESTION_SENT.text).toContain(SENT);
    for (const n of ['node_add', 'node_rerun']) {
      expect(d(n)).toContain("may need the user's approval; if so, end your turn — you will be woken with the decision");
    }
    expect(d('ask_human')).not.toContain('comes back as the tool result');
  });
});

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCodexAppServerCommand, buildCodexCommand } from '../../../src/adapters/codex/command.js';
import { codexThreadPolicy, openCodexSession } from '../../../src/adapters/codex/session.js';
import {
  INTERRUPT_GRACE_MS, SessionStartError, type AgentSession, type ApprovalAsk, type SessionOpen,
} from '../../../src/adapters/session.js';
import type { AgentEvent, TurnRequest } from '../../../src/core/types.js';
import { isAlive, waitFor } from '../../helpers/proc.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fake = path.join(here, '..', '..', 'fixtures', 'fake-codex-app-server.mjs');
const kernelVersion = (JSON.parse(fs.readFileSync(path.join(here, '..', '..', '..', 'package.json'), 'utf8')) as { version: string }).version;
const edits: Omit<TurnRequest, 'prompt'> = { autonomy: 'edits' };
let tmp: string;
const opened: AgentSession[] = [];
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-codex-session-')); });
afterAll(async () => {
  await Promise.all(opened.map((s) => s.close()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Msg = Record<string, unknown> & { id?: unknown; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> };
interface Logged { pid: number; line: string }
let files = 0;
const file = (name: string) => path.join(tmp, `${name}-${++files}.jsonl`);
const readJsonl = <T>(p: string): T[] => (fs.existsSync(p)
  ? fs.readFileSync(p, 'utf8').split('\n').filter((l) => l.length > 0).map((l) => JSON.parse(l) as T)
  : []);

function setup(env: Record<string, string | undefined> = {}, extra: Partial<SessionOpen> = {}) {
  const log = file('stdin');
  const params = file('params');
  const replies = file('replies');
  const events: AgentEvent[] = [];
  const req = extra.req ?? edits;
  const o: SessionOpen = {
    req, ctx: {}, cwd: tmp, onEvent: (e) => events.push(e),
    spec: { file: process.execPath, args: [fake, ...buildCodexAppServerCommand(req, {}).args],
      env: { FAKE_LOG: log, FAKE_PARAMS_FILE: params, FAKE_REPLY_FILE: replies, ...env } },
    ...extra,
  };
  const logged = () => readJsonl<Logged>(log);
  const written = () => logged().map((l) => JSON.parse(l.line) as Msg);
  const requests = (method: string) => written().filter((m) => m.method === method);
  return { o, events, logged, written, requests, threadParams: () => readJsonl<Record<string, unknown>>(params),
    replies: () => readJsonl<{ method: string; reply: Msg }>(replies) };
}
async function open(env: Record<string, string | undefined> = {}, extra: Partial<SessionOpen> = {}) {
  const s = setup(env, extra);
  const session = await openCodexSession(s.o);
  opened.push(session);
  return { session, ...s };
}
const opts = (timeoutMs = 10_000, signal: AbortSignal = new AbortController().signal) => ({ timeoutMs, signal });
const completed = (events: AgentEvent[]) =>
  events.filter((e): e is Extract<AgentEvent, { kind: 'turn_completed' }> => e.kind === 'turn_completed');
const text = (t: string) => [{ type: 'text', text: t, text_elements: [] }];

describe('effort', () => {
  test('a codex session sends effort with every turn/start, and no effort field when there is none', async () => {
    const withEffort = await open({}, { req: { ...edits, effort: 'high' } });
    await withEffort.session.turn('one', opts());
    await withEffort.session.turn('two', opts());
    expect(withEffort.requests('turn/start').map((m) => m.params)).toEqual([
      { threadId: 'thr-1', input: text('one'), effort: 'high' }, { threadId: 'thr-1', input: text('two'), effort: 'high' },
    ]);
    const without = await open();
    await without.session.turn('one', opts());
    const params = without.requests('turn/start').map((m) => m.params);
    expect(params).toEqual([{ threadId: 'thr-1', input: text('one') }]);
    expect(params[0]).not.toHaveProperty('effort');
  });
});

describe('buildCodexAppServerCommand', () => {
  test('buildCodexAppServerCommand starts app-server with the MCP and sub-agent -c flags and no sandbox flag', () => {
    const mcp = { name: 'trellis', url: 'http://127.0.0.1:5/mcp/t' };
    const req: Omit<TurnRequest, 'prompt'> = { autonomy: 'edits', mcp, noSubagents: true, toolTimeoutMs: 900_500,
      model: 'gpt-x', resumeSessionId: 'thr-old' };
    const ctx = { configDir: '/acc/b', extraEnv: { EXTRA: '1' } };
    const s = buildCodexAppServerCommand(req, ctx);
    expect(s.file).toBe('codex');
    expect(s.args).toEqual(['app-server',
      '-c', 'mcp_servers.trellis.url="http://127.0.0.1:5/mcp/t"',
      '-c', 'mcp_servers.trellis.default_tools_approval_mode="approve"',
      '-c', 'mcp_servers.trellis.tool_timeout_sec=901',
      '-c', 'features.multi_agent=false']);
    expect(s.env).toEqual({ CODEX_HOME: '/acc/b', EXTRA: '1' });
    expect('stdin' in s).toBe(false);
    // Sandbox, approval policy, model and resume go into the thread parameters, never on the command line.
    expect(s.args.join(' ')).not.toMatch(/sandbox|--dangerously|gpt-x|thr-old|approval_policy/);
    for (const autonomy of ['read', 'full'] as const) expect(buildCodexAppServerCommand({ autonomy }, {}).args).toEqual(['app-server']);
    expect('CODEX_HOME' in buildCodexAppServerCommand(edits, {}).env).toBe(false);
    // The per-turn exec command carries the same configuration flags.
    const perTurn = buildCodexCommand({ prompt: 'p', ...req }, ctx);
    expect(perTurn.args.join(' ')).toContain(s.args.slice(1).join(' '));
    expect(perTurn.env).toEqual(s.env);
  });

  test('codexThreadPolicy maps autonomy and interactivity', () => {
    expect(codexThreadPolicy('read', false)).toEqual({ sandbox: 'read-only', approvalPolicy: 'never' });
    expect(codexThreadPolicy('read', true)).toEqual({ sandbox: 'read-only', approvalPolicy: 'never' });
    expect(codexThreadPolicy('edits', false)).toEqual({ sandbox: 'workspace-write', approvalPolicy: 'never' });
    expect(codexThreadPolicy('edits', true)).toEqual({ sandbox: 'workspace-write', approvalPolicy: 'on-request' });
    expect(codexThreadPolicy('full', false)).toEqual({ sandbox: 'danger-full-access', approvalPolicy: 'never' });
    expect(codexThreadPolicy('full', true)).toEqual({ sandbox: 'danger-full-access', approvalPolicy: 'never' });
  });
});

describe('openCodexSession', () => {
  test('handshake then thread/start: session_started carries the thread id', async () => {
    const { session, events, logged, written, requests, threadParams } = await open();
    expect(session.sessionId).toBe('thr-1');
    expect(session.alive).toBe(true);
    expect(events).toEqual([{ kind: 'session_started', sessionId: 'thr-1', model: 'fake-model' }]);
    const w = written();
    expect(w.slice(0, 3)).toEqual([
      { id: 1, method: 'initialize', params: { clientInfo: { name: 'trellis', title: 'Trellis', version: kernelVersion } } },
      { method: 'initialized' },
      { id: 2, method: 'thread/start', params: { cwd: tmp, sandbox: 'workspace-write', approvalPolicy: 'never' } },
    ]);
    expect(threadParams()).toEqual([{ method: 'thread/start', cwd: tmp, sandbox: 'workspace-write', approvalPolicy: 'never' }]);

    expect(session.interject('early')).toBe('no_turn');
    const a = await session.turn('first', opts());
    expect(a).toEqual({ ok: true, exitCode: null, timedOut: false, canceled: false, sessionId: 'thr-1',
      finalText: 'got: first; approval=none' });
    expect(session.interject('late')).toBe('no_turn');
    const b = await session.turn('second', opts());
    expect(b).toMatchObject({ ok: true, finalText: 'got: second; approval=none', sessionId: 'thr-1' });
    expect(requests('turn/start').map((m) => m.params)).toEqual([
      { threadId: 'thr-1', input: text('first') }, { threadId: 'thr-1', input: text('second') },
    ]);
    expect(requests('turn/steer')).toEqual([]);
    expect(new Set(logged().map((l) => l.pid)).size).toBe(1);
    // Each turn's usage is the difference of the thread totals (two updates of 10/4/5 per turn).
    expect(events.filter((e) => e.kind === 'usage')).toEqual([
      { kind: 'usage', inputTokens: 20, outputTokens: 10, cachedInputTokens: 8, costUsd: null },
      { kind: 'usage', inputTokens: 20, outputTokens: 10, cachedInputTokens: 8, costUsd: null },
    ]);
    expect(completed(events)).toHaveLength(2);
    expect(events.some((e) => e.kind === 'prompt')).toBe(false);
    expect(events.some((e) => e.kind === 'raw_unparsed')).toBe(false);
    // The initialize result names the Codex home directory: it never reaches an event.
    expect(JSON.stringify(events)).not.toContain('fake-codex-home');
  }, 20_000);

  test('resumeSessionId uses thread/resume', async () => {
    const req: Omit<TurnRequest, 'prompt'> = { autonomy: 'read', resumeSessionId: 'thr-9', model: 'm1' };
    const { session, events, requests, threadParams } = await open({}, { req });
    expect(session.sessionId).toBe('thr-9');
    expect(events[0]).toEqual({ kind: 'session_started', sessionId: 'thr-9', model: 'fake-model' });
    expect(requests('thread/start')).toEqual([]);
    expect(requests('thread/resume').map((m) => m.params)).toEqual([
      { threadId: 'thr-9', cwd: tmp, sandbox: 'read-only', approvalPolicy: 'never', model: 'm1' },
    ]);
    expect(threadParams()).toEqual([{ method: 'thread/resume', cwd: tmp, sandbox: 'read-only', approvalPolicy: 'never', model: 'm1' }]);
    expect(await session.turn('hi', opts())).toMatchObject({ ok: true, sessionId: 'thr-9', finalText: 'got: hi; approval=none' });
  }, 20_000);

  test('a failed initialize rejects with SessionStartError and leaves no process', async () => {
    const s = setup({ FAKE_INIT_FAIL: '1' });
    const err = await openCodexSession(s.o).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionStartError);
    expect((err as Error).message).toContain('init refused');
    const pid = s.logged()[0]!.pid;
    expect(isAlive(pid)).toBe(false);
    expect(s.requests('thread/start')).toEqual([]);
    expect(s.events).toEqual([]);

    const missing = 'trellis-no-such-cli-xyz';
    const err2 = await openCodexSession({ ...s.o, spec: { file: missing, args: [], env: {} } }).catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(SessionStartError);
    expect((err2 as Error).message).toContain(`CLI not found: ${missing}`);
  }, 20_000);

  test('a command approval asks approve() with the command, directory and reason; allow → accept, deny → decline', async () => {
    const asks: ApprovalAsk[] = [];
    const answers = [true, false];
    const approve = async (ask: ApprovalAsk, signal: AbortSignal) => {
      expect(signal.aborted).toBe(false);
      asks.push(ask);
      return answers.shift() ?? false;
    };
    const { session, threadParams } = await open({ FAKE_APPROVAL: 'command' }, { approve });
    expect(threadParams()[0]).toMatchObject({ sandbox: 'workspace-write', approvalPolicy: 'on-request' });
    expect(await session.turn('first', opts())).toMatchObject({ ok: true, finalText: 'got: first; approval=accept' });
    expect(await session.turn('second', opts())).toMatchObject({ ok: true, finalText: 'got: second; approval=decline' });
    expect(asks).toEqual([
      { kind: 'command', detail: 'Codex command: `npm publish` in /repo — needs network' },
      { kind: 'command', detail: 'Codex command: `npm publish` in /repo — needs network' },
    ]);

    const fileAsks: ApprovalAsk[] = [];
    const files = await open({ FAKE_APPROVAL: 'file' }, { approve: async (ask) => { fileAsks.push(ask); return true; } });
    expect(await files.session.turn('edit', opts())).toMatchObject({ ok: true, finalText: 'got: edit; approval=accept' });
    expect(fileAsks).toEqual([{ kind: 'file_change', detail: 'Codex file changes under /outside — write outside' }]);
  }, 20_000);

  test('a command approval without a command never shows an empty one; a network approval names host and protocol', async () => {
    const cases: [string, string][] = [
      ['command-null', 'Codex request (command) in /repo — needs network'],
      ['network', 'Codex network access: https://registry.npmjs.org (command: `npm install`) in /repo — needs network'],
      ['network-null', 'Codex network access: https://registry.npmjs.org in /repo — needs network'],
    ];
    for (const [mode, detail] of cases) {
      const asks: ApprovalAsk[] = [];
      const { session } = await open({ FAKE_APPROVAL: mode }, { approve: async (ask) => { asks.push(ask); return true; } });
      expect(await session.turn('go', opts())).toMatchObject({ ok: true, finalText: 'got: go; approval=accept' });
      expect(asks).toEqual([{ kind: 'command', detail }]);
    }
  }, 30_000);

  test('a headless session declines approvals without asking', async () => {
    const { session, threadParams } = await open({ FAKE_APPROVAL: 'command' });
    expect(threadParams()[0]).toMatchObject({ approvalPolicy: 'never' });
    expect(await session.turn('first', opts())).toMatchObject({ ok: true, finalText: 'got: first; approval=decline' });
  }, 20_000);

  test('credential, attestation and unknown server requests get error -32601 and never reach approve()', async () => {
    const methods = ['account/chatgptAuthTokens/refresh', 'attestation/generate', 'item/tool/call', 'execCommandApproval',
      'applyPatchApproval', 'some/futureRequest'];
    let asked = 0;
    const { session, replies } = await open({ FAKE_SERVER_REQ: methods.join(',') }, { approve: async () => { asked += 1; return true; } });
    expect(await session.turn('first', opts())).toMatchObject({ ok: true });
    const got = replies();
    expect(got.map((r) => r.method)).toEqual(methods);
    for (const r of got) {
      expect(r.reply).toEqual({ id: expect.any(String), error: { code: -32601, message: 'not supported by Trellis' } });
    }
    expect(asked).toBe(0);
  }, 20_000);

  test('permissions, user-input and elicitation requests are refused with the fixed replies', async () => {
    let asked = 0;
    const { session, replies } = await open(
      { FAKE_SERVER_REQ: 'item/permissions/requestApproval,item/tool/requestUserInput,mcpServer/elicitation/request' },
      { approve: async () => { asked += 1; return true; } },
    );
    expect(await session.turn('first', opts())).toMatchObject({ ok: true });
    expect(replies().map((r) => [r.method, r.reply.result])).toEqual([
      ['item/permissions/requestApproval', { permissions: {}, scope: 'turn' }],
      ['item/tool/requestUserInput', { answers: {} }],
      ['mcpServer/elicitation/request', { action: 'decline', content: null }],
    ]);
    expect(asked).toBe(0);
  }, 20_000);

  test('a steered message joins the turn (one outcome, clientUserMessageId sent)', async () => {
    const { session, events, requests } = await open({ FAKE_ITEM_MS: '1500' });
    const p = session.turn('first', opts());
    await waitFor(() => events.some((e) => e.kind === 'tool_call'), 10_000);
    expect(session.interject('second')).toBe('sent');
    expect(await session.turn('other', opts())).toMatchObject({ ok: false, error: 'a turn is already in flight' });
    const out = await p;
    expect(out).toMatchObject({ ok: true, finalText: 'got: first + second; approval=none' });
    expect(completed(events)).toHaveLength(1);
    expect(requests('turn/start')).toHaveLength(1);
    const steers = requests('turn/steer');
    expect(steers.map((m) => m.params)).toEqual([{ threadId: 'thr-1', expectedTurnId: 'turn-1', input: text('second'),
      clientUserMessageId: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
  }, 20_000);

  test('a steer the server refuses is delivered as a follow-up turn in the same turn() call', async () => {
    const { session, events, requests } = await open({ FAKE_ITEM_MS: '1000', FAKE_ITEM_TURNS: '1', FAKE_STEER_FAIL: '1' });
    const p = session.turn('first', opts());
    await waitFor(() => events.some((e) => e.kind === 'tool_call'), 10_000);
    expect(session.interject('second')).toBe('sent');
    expect(session.interject('third')).toBe('sent');
    const out = await p;
    expect(out).toMatchObject({ ok: true, finalText: 'got: second\n\nthird; approval=none' });
    expect(completed(events).map((e) => e.resultText)).toEqual(['got: first; approval=none', 'got: second\n\nthird; approval=none']);
    expect(requests('turn/steer')).toHaveLength(2);
    expect(requests('turn/start').map((m) => m.params)).toEqual([
      { threadId: 'thr-1', input: text('first') }, { threadId: 'thr-1', input: text('second\n\nthird') },
    ]);
    expect(session.interject('after')).toBe('no_turn');
  }, 20_000);

  test('M4: interjections moved into a follow-up turn whose turn/start is refused are reported undelivered', async () => {
    const { session, events, requests } = await open({ FAKE_ITEM_MS: '1000', FAKE_ITEM_TURNS: '1', FAKE_STEER_FAIL: '1',
      FAKE_START_FAIL_FROM: '2' });
    const p = session.turn('first', opts());
    await waitFor(() => events.some((e) => e.kind === 'tool_call'), 10_000);
    expect(session.interject('second')).toBe('sent');
    expect(session.interject('third')).toBe('sent');
    const out = await p;
    expect(out).toMatchObject({ ok: false, canceled: false, timedOut: false, undelivered: ['second', 'third'] });
    expect(out.error).toMatch(/^turn\/start failed: .*turn refused/);
    expect(requests('turn/start').map((m) => m.params)).toEqual([
      { threadId: 'thr-1', input: text('first') }, { threadId: 'thr-1', input: text('second\n\nthird') },
    ]);
    expect(session.alive).toBe(true);
  }, 20_000);

  test('M4: interjections moved into a follow-up turn are reported undelivered when the app-server exits before it starts', async () => {
    const { session, events, requests } = await open({ FAKE_ITEM_MS: '1000', FAKE_ITEM_TURNS: '1', FAKE_STEER_FAIL: '1',
      FAKE_START_EXIT_FROM: '2' });
    const p = session.turn('first', opts());
    await waitFor(() => events.some((e) => e.kind === 'tool_call'), 10_000);
    expect(session.interject('second')).toBe('sent');
    const out = await p;
    expect(out).toMatchObject({ ok: false, exitCode: 1, undelivered: ['second'] });
    expect(out.error).toContain('boom');
    expect(requests('turn/start')).toHaveLength(2);
    expect(session.alive).toBe(false);
  }, 20_000);

  test('abort sends turn/interrupt, resolves canceled, and the next turn works', async () => {
    const { session, events, logged, requests } = await open({ FAKE_ITEM_MS: '30000', FAKE_ITEM_TURNS: '1' });
    const ac = new AbortController();
    const p = session.turn('first', opts(60_000, ac.signal));
    await waitFor(() => events.some((e) => e.kind === 'tool_call'), 10_000);
    const started = Date.now();
    ac.abort();
    const out = await p;
    expect(Date.now() - started).toBeLessThan(INTERRUPT_GRACE_MS);
    expect(out).toMatchObject({ ok: false, canceled: true, timedOut: false, error: 'canceled', sessionId: 'thr-1' });
    expect(session.alive).toBe(true);
    expect(requests('turn/interrupt').map((m) => m.params)).toEqual([{ threadId: 'thr-1', turnId: 'turn-1' }]);
    expect(session.interject('after')).toBe('no_turn');
    expect(await session.turn('again', opts())).toMatchObject({ ok: true, finalText: 'got: again; approval=none' });
    expect(new Set(logged().map((l) => l.pid)).size).toBe(1);
  }, 20_000);

  test('interjections an aborted turn never took in are reported in outcome.undelivered, in send order', async () => {
    const { session, events, requests } = await open({ FAKE_ITEM_MS: '30000', FAKE_STEER_FAIL: '1' });
    const ac = new AbortController();
    const p = session.turn('first', opts(60_000, ac.signal));
    await waitFor(() => events.some((e) => e.kind === 'tool_call'), 10_000);
    expect(session.interject('second')).toBe('sent'); // the server refuses the steers: they stay pending
    expect(session.interject('third')).toBe('sent');
    await waitFor(() => requests('turn/steer').length === 2, 10_000);
    ac.abort();
    const out = await p;
    expect(out).toMatchObject({ ok: false, canceled: true, undelivered: ['second', 'third'] });
    expect(requests('turn/start')).toHaveLength(1); // a stopped turn starts no follow-up turn with them
  }, 20_000);

  test('a kernel interjection is not reported undelivered and starts no follow-up turn when the turn ends first', async () => {
    // The server refuses every steer, so each interjection is still pending when its turn ends.
    const { session, events, requests } = await open({ FAKE_ITEM_MS: '1000', FAKE_STEER_FAIL: '1' });
    const toolCalls = () => events.filter((e) => e.kind === 'tool_call').length;
    const p = session.turn('first', opts());
    await waitFor(() => toolCalls() === 1, 10_000);
    expect(session.interject('memory 1', { kernel: true })).toBe('sent');
    await waitFor(() => requests('turn/steer').length === 1, 10_000);
    const first = await p;
    expect(first).toMatchObject({ ok: true, finalText: 'got: first; approval=none' });
    expect(first).not.toHaveProperty('undelivered');
    expect(requests('turn/start')).toHaveLength(1);
    expect(requests('turn/steer').map((m) => m.params!.input)).toEqual([text('memory 1')]);

    // Next to the user's words, only the user's text starts the follow-up turn; the kernel's is dropped.
    const q = session.turn('second', opts());
    await waitFor(() => toolCalls() === 2, 10_000);
    expect(session.interject('memory 2', { kernel: true })).toBe('sent');
    expect(session.interject('user words')).toBe('sent');
    const second = await q;
    expect(second).toMatchObject({ ok: true, finalText: 'got: user words; approval=none' });
    expect(second).not.toHaveProperty('undelivered');
    expect(requests('turn/start').map((m) => m.params)).toEqual([
      { threadId: 'thr-1', input: text('first') }, { threadId: 'thr-1', input: text('second') },
      { threadId: 'thr-1', input: text('user words') },
    ]);

    // A stopped turn reports the user's interjection as undelivered, never the kernel's.
    const ac = new AbortController();
    const r = session.turn('third', opts(60_000, ac.signal));
    await waitFor(() => toolCalls() === 4, 10_000);
    expect(session.interject('memory 3', { kernel: true })).toBe('sent');
    expect(session.interject('user 3')).toBe('sent');
    await waitFor(() => requests('turn/steer').length === 5, 10_000);
    ac.abort();
    expect(await r).toMatchObject({ ok: false, canceled: true, undelivered: ['user 3'] });
    expect(requests('turn/start')).toHaveLength(4);
  }, 20_000);

  test('an interjection the turn took in is not reported as undelivered when the turn is then aborted', async () => {
    const { session, events, requests } = await open({ FAKE_ITEM_MS: '30000' });
    const ac = new AbortController();
    const p = session.turn('first', opts(60_000, ac.signal));
    await waitFor(() => events.some((e) => e.kind === 'tool_call'), 10_000);
    expect(session.interject('second')).toBe('sent'); // steered: its userMessage item carries our clientUserMessageId
    await waitFor(() => requests('turn/steer').length === 1, 10_000);
    await new Promise((r) => setTimeout(r, 300)); // the server's userMessage item is back
    ac.abort();
    const out = await p;
    expect(out).toMatchObject({ ok: false, canceled: true });
    expect(out).not.toHaveProperty('undelivered');
  }, 20_000);

  test('a turn that does not end within the grace period after turn/interrupt is killed and alive becomes false', async () => {
    const { session, events, logged, requests } = await open({ FAKE_ITEM_MS: '60000', FAKE_IGNORE_INTERRUPT: '1' });
    const ac = new AbortController();
    const p = session.turn('first', opts(120_000, ac.signal));
    await waitFor(() => events.some((e) => e.kind === 'tool_call'), 10_000);
    const pid = logged()[0]!.pid;
    const started = Date.now();
    ac.abort();
    const out = await p;
    expect(Date.now() - started).toBeGreaterThanOrEqual(INTERRUPT_GRACE_MS - 100);
    expect(out).toMatchObject({ ok: false, canceled: true, timedOut: false, error: 'canceled' });
    expect(requests('turn/interrupt')).toHaveLength(1);
    expect(session.alive).toBe(false);
    await waitFor(() => !isAlive(pid), 10_000);
    expect((await session.turn('again', opts())).ok).toBe(false);
  }, 30_000);

  test('a timeout interrupts and resolves timedOut', async () => {
    const { session, requests } = await open({ FAKE_ITEM_MS: '30000' });
    const out = await session.turn('first', opts(1_000));
    expect(out).toMatchObject({ ok: false, timedOut: true, canceled: false, error: 'timed out after 1000ms' });
    expect(session.alive).toBe(true);
    expect(requests('turn/interrupt')).toHaveLength(1);
  }, 20_000);

  test('an approval pending when the turn is aborted is answered cancel', async () => {
    let seen: AbortSignal | undefined;
    const approve = (_ask: ApprovalAsk, signal: AbortSignal) => { seen = signal; return new Promise<boolean>(() => undefined); };
    const { session, written } = await open({ FAKE_APPROVAL: 'command' }, { approve });
    const ac = new AbortController();
    const p = session.turn('first', opts(60_000, ac.signal));
    await waitFor(() => seen !== undefined, 10_000);
    ac.abort();
    expect(await p).toMatchObject({ ok: false, canceled: true });
    expect(seen!.aborted).toBe(true);
    const answers = written().filter((m) => m.id === 'srv-1');
    expect(answers).toEqual([{ id: 'srv-1', result: { decision: 'cancel' } }]);
    expect(session.alive).toBe(true);
  }, 20_000);

  test('the app-server dying mid-turn resolves failed with the stderr tail and alive false', async () => {
    const { session } = await open({ FAKE_EXIT_IN_TURN: '1' });
    const out = await session.turn('first', opts());
    expect(out).toMatchObject({ ok: false, exitCode: 1, canceled: false, timedOut: false, sessionId: 'thr-1' });
    expect(out.error).toContain('boom');
    expect(session.alive).toBe(false);
    const after = await session.turn('second', opts());
    expect(after.ok).toBe(false);
    expect(after.error).toContain('boom');
    expect(session.interject('x')).toBe('no_turn');
  }, 20_000);

  test('close() interrupts a turn in flight, ends the process, and is idempotent', async () => {
    const { session, events, logged, requests } = await open({ FAKE_ITEM_MS: '30000' });
    const p = session.turn('first', opts(60_000));
    await waitFor(() => events.some((e) => e.kind === 'tool_call'), 10_000);
    const pid = logged()[0]!.pid;
    await session.close();
    expect(await p).toMatchObject({ ok: false, canceled: true });
    expect(requests('turn/interrupt')).toHaveLength(1);
    expect(session.alive).toBe(false);
    await waitFor(() => !isAlive(pid), 10_000);
    expect(await session.turn('again', opts())).toMatchObject({ ok: false, error: 'session closed' });
    expect(session.interject('x')).toBe('no_turn');
    await session.close();
  }, 20_000);
});

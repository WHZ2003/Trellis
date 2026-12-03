import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildClaudeCommand, buildClaudeSessionCommand } from '../../../src/adapters/claude/command.js';
import { openClaudeSession } from '../../../src/adapters/claude/session.js';
import { INTERRUPT_GRACE_MS, type AgentSession } from '../../../src/adapters/session.js';
import type { AgentEvent, TurnRequest } from '../../../src/core/types.js';
import { isAlive, waitFor } from '../../helpers/proc.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fake = path.join(here, '..', '..', 'fixtures', 'fake-claude-session.mjs');
const req: Omit<TurnRequest, 'prompt'> = { autonomy: 'edits' };
let tmp: string;
const opened: AgentSession[] = [];
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-claude-session-')); });
afterAll(async () => {
  await Promise.all(opened.map((s) => s.close()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Logged { pid: number; line: string }
let logs = 0;
async function open(env: Record<string, string | undefined> = {}) {
  const log = path.join(tmp, `stdin-${++logs}.jsonl`);
  const events: AgentEvent[] = [];
  const session = await openClaudeSession({
    req, ctx: {}, cwd: tmp, onEvent: (e) => events.push(e),
    spec: { file: process.execPath, args: [fake, ...buildClaudeSessionCommand(req, {}).args], env: { FAKE_LOG: log, ...env } },
  });
  opened.push(session);
  const logged = (): Logged[] => (fs.existsSync(log)
    ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.length > 0).map((l) => JSON.parse(l) as Logged)
    : []);
  const written = (): Record<string, unknown>[] => logged().map((l) => JSON.parse(l.line) as Record<string, unknown>);
  return { session, events, logged, written };
}
const opts = (timeoutMs = 10_000, signal: AbortSignal = new AbortController().signal) => ({ timeoutMs, signal });
const completed = (events: AgentEvent[]) =>
  events.filter((e): e is Extract<AgentEvent, { kind: 'turn_completed' }> => e.kind === 'turn_completed');

describe('buildClaudeSessionCommand', () => {
  test('buildClaudeSessionCommand adds --replay-user-messages and keeps every per-turn flag', () => {
    const full: TurnRequest = {
      prompt: 'PROMPT-91c2', autonomy: 'read', resumeSessionId: 's9', model: 'haiku',
      mcp: { name: 'trellis', url: 'http://127.0.0.1:5/mcp/t' }, allowCommands: ['npm test'], noSubagents: true,
      permissionTool: 'mcp__trellis__permission', toolTimeoutMs: 900_000,
    };
    const ctx = { configDir: 'C:/acc/b', extraEnv: { EXTRA: '1' } };
    const perTurn = buildClaudeCommand(full, ctx);
    const { prompt: _prompt, ...rest } = full;
    const s = buildClaudeSessionCommand(rest, ctx);
    expect(s.file).toBe('claude');
    expect(s.args).toEqual([...perTurn.args, '--replay-user-messages']);
    expect(s.env).toEqual(perTurn.env);
    expect('stdin' in s).toBe(false);
    expect(s.args.join(' ')).not.toContain('PROMPT-91c2');
  });
});

describe('openClaudeSession', () => {
  test('two turns run in one process with one session id', async () => {
    const { session, events, logged, written } = await open();
    expect(session.sessionId).toBeUndefined();
    const a = await session.turn('first', opts());
    const b = await session.turn('second', opts());
    expect(a).toMatchObject({ ok: true, finalText: 'got: first', sessionId: 's-1', canceled: false, timedOut: false });
    expect(b).toMatchObject({ ok: true, finalText: 'got: second', sessionId: 's-1', canceled: false, timedOut: false });
    expect(session.sessionId).toBe('s-1');
    expect(session.alive).toBe(true);
    expect(new Set(logged().map((l) => l.pid)).size).toBe(1);
    const users = written();
    expect(users).toHaveLength(2);
    expect(users[0]).toEqual({ type: 'user', uuid: expect.stringMatching(/^[0-9a-f-]{36}$/),
      message: { role: 'user', content: [{ type: 'text', text: 'first' }] } });
    expect(users[0]!.uuid).not.toBe(users[1]!.uuid);
    expect(completed(events)).toHaveLength(2);
    expect(events.filter((e) => e.kind === 'session_started')).toHaveLength(2);
    expect(events.some((e) => e.kind === 'prompt')).toBe(false);
    expect(events.some((e) => e.kind === 'raw_unparsed')).toBe(false);
  }, 20_000);

  test('a message interjected during a tool call joins the turn', async () => {
    const { session, events } = await open({ FAKE_TOOL_MS: '1500' });
    const p = session.turn('first', opts());
    await waitFor(() => events.some((e) => e.kind === 'tool_call'), 10_000);
    expect(session.interject('second')).toBe('sent');
    const out = await p;
    expect(out).toMatchObject({ ok: true, finalText: 'got: first + second' });
    expect(completed(events)).toHaveLength(1);
  }, 20_000);

  test('a message interjected while text streams becomes a queued turn that the same turn() call waits for', async () => {
    const { session, events } = await open({ FAKE_TEXT_MS: '1000' });
    const p = session.turn('first', opts());
    await waitFor(() => events.some((e) => e.kind === 'assistant_text'), 10_000);
    expect(session.interject('second')).toBe('sent');
    const out = await p;
    expect(out).toMatchObject({ ok: true, finalText: 'got: second' });
    expect(completed(events).map((e) => e.resultText)).toEqual(['got: first', 'got: second']);
  }, 20_000);

  test('a message not echoed yet keeps the turn open even when the result reports no queued turn', async () => {
    const { session, events } = await open({ FAKE_TEXT_MS: '1000', FAKE_OMIT_QUEUED: '1' });
    const p = session.turn('first', opts());
    await waitFor(() => events.some((e) => e.kind === 'assistant_text'), 10_000);
    expect(session.interject('second')).toBe('sent');
    const out = await p;
    expect(out).toMatchObject({ ok: true, finalText: 'got: second' });
    expect(completed(events)).toHaveLength(2);
  }, 20_000);

  const NO_ECHO = 'Claude CLI did not echo stdin messages; interjections are tracked less precisely';

  test('F2: a CLI that does not echo stdin messages still ends each turn at its result, with one notice', async () => {
    const { session, events } = await open({ FAKE_NO_ECHO: '1' });
    const a = await session.turn('first', opts(3_000));
    expect(a).toMatchObject({ ok: true, finalText: 'got: first', timedOut: false, sessionId: 's-1' });
    const b = await session.turn('second', opts(3_000));
    expect(b).toMatchObject({ ok: true, finalText: 'got: second', timedOut: false });
    expect(events.filter((e) => e.kind === 'notice')).toEqual([{ kind: 'notice', level: 'warning', message: NO_ECHO }]);
    expect(session.alive).toBe(true);
  }, 20_000);

  test('F2: without echoes a queued interjection still keeps the turn open, and a stopped turn reports nothing undelivered', async () => {
    const { session, events } = await open({ FAKE_NO_ECHO: '1', FAKE_TEXT_MS: '1000', FAKE_SLOW_FROM: '2' });
    const working = () => events.filter((e) => e.kind === 'assistant_text' && e.text === 'working').length;
    expect(await session.turn('first', opts(3_000))).toMatchObject({ ok: true, finalText: 'got: first' });
    const p = session.turn('second', opts());
    await waitFor(() => working() === 1, 10_000);
    expect(session.interject('third')).toBe('sent'); // queued behind the streaming text: queued_turn_count 1
    expect(await p).toMatchObject({ ok: true, finalText: 'got: third' });
    const ac = new AbortController();
    const stopped = session.turn('fourth', opts(10_000, ac.signal));
    await waitFor(() => working() === 3, 10_000);
    expect(session.interject('fifth')).toBe('sent');
    ac.abort();
    const out = await stopped;
    expect(out).toMatchObject({ ok: false, canceled: true });
    expect(out).not.toHaveProperty('undelivered');
    expect(events.filter((e) => e.kind === 'notice')).toHaveLength(1);
  }, 20_000);

  test("interject returns 'no_turn' and writes nothing when no turn is in flight", async () => {
    const { session, logged } = await open();
    expect(session.interject('early')).toBe('no_turn');
    await session.turn('first', opts());
    expect(session.interject('late')).toBe('no_turn');
    const out = await session.turn('second', opts());
    expect(out.finalText).toBe('got: second');
    const lines = logged().map((l) => l.line);
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).not.toMatch(/early|late/);
  }, 20_000);

  test('a second turn() while one is in flight resolves failed at once', async () => {
    const { session } = await open({ FAKE_TEXT_MS: '300' });
    const p = session.turn('first', opts());
    expect(await session.turn('second', opts())).toMatchObject({ ok: false, error: 'a turn is already in flight' });
    expect(await p).toMatchObject({ ok: true, finalText: 'got: first' });
  }, 20_000);

  test('abort sends interrupt with cancel_queued, resolves canceled, and the next turn works', async () => {
    const { session, events, logged, written } = await open({ FAKE_TEXT_MS: '1500' });
    const ac = new AbortController();
    const p = session.turn('first', opts(10_000, ac.signal));
    await waitFor(() => events.some((e) => e.kind === 'assistant_text'), 10_000);
    expect(session.interject('queued')).toBe('sent');
    const started = Date.now();
    ac.abort();
    const out = await p;
    expect(Date.now() - started).toBeLessThan(INTERRUPT_GRACE_MS);
    expect(out).toMatchObject({ ok: false, canceled: true, timedOut: false, error: 'canceled', sessionId: 's-1' });
    expect(session.alive).toBe(true);
    expect(written().filter((m) => m.type === 'control_request')).toEqual([
      { type: 'control_request', request_id: 'trellis-int-1', request: { subtype: 'interrupt', cancel_queued: true } },
    ]);
    expect(events.some((e) => e.kind === 'raw_unparsed')).toBe(false);
    expect(session.interject('after')).toBe('no_turn');
    const next = await session.turn('again', opts());
    expect(next).toMatchObject({ ok: true, finalText: 'got: again' });
    expect(new Set(logged().map((l) => l.pid)).size).toBe(1);
  }, 20_000);

  test('interjections an aborted turn never took in are reported in outcome.undelivered, in send order', async () => {
    const { session, events } = await open({ FAKE_TEXT_MS: '1500' });
    const ac = new AbortController();
    const p = session.turn('first', opts(10_000, ac.signal));
    await waitFor(() => events.some((e) => e.kind === 'assistant_text'), 10_000);
    expect(session.interject('second')).toBe('sent'); // queued behind the streaming text: not taken in yet
    expect(session.interject('third')).toBe('sent');
    ac.abort(); // cancel_queued drops both
    const out = await p;
    expect(out).toMatchObject({ ok: false, canceled: true, undelivered: ['second', 'third'] });
    expect(await session.turn('again', opts())).not.toHaveProperty('undelivered');
  }, 20_000);

  test('an interjection the turn took in is not reported as undelivered when the turn is then aborted', async () => {
    const { session, events, logged } = await open({ FAKE_TOOL_MS: '30000' });
    const ac = new AbortController();
    const p = session.turn('first', opts(60_000, ac.signal));
    await waitFor(() => events.some((e) => e.kind === 'tool_call'), 10_000);
    expect(session.interject('second')).toBe('sent'); // joins the turn during the tool call (echoed at once)
    await waitFor(() => logged().length === 2, 10_000);
    await new Promise((r) => setTimeout(r, 200)); // the echo is back
    ac.abort();
    const out = await p;
    expect(out).toMatchObject({ ok: false, canceled: true });
    expect(out).not.toHaveProperty('undelivered');
  }, 20_000);

  test('without interrupt_receipt_v1 an abort kills the process and alive becomes false', async () => {
    const { session, events, logged } = await open({ FAKE_CAPS: 'msg_lifecycle_v1', FAKE_TEXT_MS: '30000' });
    const ac = new AbortController();
    const p = session.turn('first', opts(60_000, ac.signal));
    await waitFor(() => events.some((e) => e.kind === 'session_started'), 10_000);
    const pid = logged()[0]!.pid;
    ac.abort();
    const out = await p;
    expect(out).toMatchObject({ ok: false, canceled: true, timedOut: false, error: 'canceled' });
    expect(session.alive).toBe(false);
    expect(logged().some((l) => l.line.includes('control_request'))).toBe(false);
    await waitFor(() => !isAlive(pid), 10_000);
    expect((await session.turn('again', opts())).ok).toBe(false);
  }, 20_000);

  test('a timeout interrupts and resolves timedOut', async () => {
    // Turn 1 is quick, so the capabilities are known before turn 2 runs into its timeout.
    const { session, written } = await open({ FAKE_TEXT_MS: '30000', FAKE_SLOW_FROM: '2' });
    expect((await session.turn('first', opts())).ok).toBe(true);
    const out = await session.turn('second', opts(1_000));
    expect(out).toMatchObject({ ok: false, timedOut: true, canceled: false, error: 'timed out after 1000ms' });
    expect(session.alive).toBe(true);
    expect(written().filter((m) => m.type === 'control_request')).toHaveLength(1);
  }, 20_000);

  test('the process dying mid-turn resolves failed with the stderr tail and alive false', async () => {
    const { session } = await open({ FAKE_EXIT_AFTER: '2' });
    expect((await session.turn('first', opts())).ok).toBe(true);
    const out = await session.turn('second', opts());
    expect(out).toMatchObject({ ok: false, exitCode: 1, canceled: false, timedOut: false });
    expect(out.error).toContain('boom');
    expect(session.alive).toBe(false);
    const after = await session.turn('third', opts());
    expect(after.ok).toBe(false);
    expect(after.error).toContain('boom');
  }, 20_000);

  test('a missing CLI surfaces as the first turn failing, with alive false', async () => {
    const file = 'trellis-no-such-cli-xyz';
    const session = await openClaudeSession({ req, ctx: {}, cwd: tmp, onEvent: () => undefined, spec: { file, args: [], env: {} } });
    opened.push(session);
    const out = await session.turn('hi', opts());
    expect(out).toMatchObject({ ok: false, error: `CLI not found: ${file}`, canceled: false, timedOut: false });
    expect(session.alive).toBe(false);
  }, 20_000);

  test('close() interrupts a turn in flight, ends the process, and is idempotent', async () => {
    const { session, events, logged } = await open({ FAKE_TEXT_MS: '30000' });
    const p = session.turn('first', opts(60_000));
    await waitFor(() => events.some((e) => e.kind === 'session_started'), 10_000);
    const pid = logged()[0]!.pid;
    await session.close();
    expect(await p).toMatchObject({ ok: false, canceled: true });
    expect(session.alive).toBe(false);
    await waitFor(() => !isAlive(pid), 10_000);
    expect(await session.turn('again', opts())).toMatchObject({ ok: false, error: 'session closed' });
    expect(session.interject('x')).toBe('no_turn');
    await session.close();
  }, 20_000);
});

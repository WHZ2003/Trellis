import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTurn } from '../../src/proc/runTurn.js';
import { parseFakeLine } from '../helpers/fakeCliParse.js';
import { isAlive, waitFor, writeLines as writeLinesIn } from '../helpers/proc.js';
import type { AgentEvent, CommandSpec } from '../../src/core/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeCli = path.join(here, '..', 'fixtures', 'fake-cli.mjs');
let tmp: string;
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-runturn-')); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const writeLines = (name: string, objs: unknown[]): string => writeLinesIn(tmp, name, objs);
function fakeSpec(env: Record<string, string | undefined>, stdin = ''): CommandSpec {
  return { file: process.execPath, args: [fakeCli], env, stdin };
}
function run(spec: CommandSpec, extra: { timeoutMs?: number; signal?: AbortSignal; cwd?: string } = {}) {
  const events: AgentEvent[] = [];
  const p = runTurn(spec, parseFakeLine, {
    cwd: extra.cwd ?? tmp, timeoutMs: extra.timeoutMs ?? 20_000, signal: extra.signal, onEvent: (e) => events.push(e),
  });
  return { events, p };
}

describe('runTurn', () => {
  test('streams events in order, handling CRLF and split chunks', async () => {
    const lines = writeLines('a.jsonl', [{ type: 'text', text: '一' }, { type: 'text', text: 'two' }, { type: 'done', ok: true, session: 's1' }]);
    const { events, p } = run(fakeSpec({ FAKE_LINES: lines, FAKE_CRLF: '1' }));
    const out = await p;
    expect(events.map((e) => e.kind)).toEqual(['assistant_text', 'assistant_text', 'session_started', 'turn_completed']);
    expect(out).toMatchObject({ ok: true, sessionId: 's1', finalText: 'two', exitCode: 0 });
  });

  test('a throwing parse becomes raw_unparsed and the run continues', async () => {
    const lines = writeLines('b.jsonl', ['garbage', { type: 'text', text: 'after' }, { type: 'done', ok: true, session: 's' }]);
    const { events, p } = run(fakeSpec({ FAKE_LINES: lines }));
    const out = await p;
    expect(events[0]).toEqual({ kind: 'raw_unparsed', line: 'garbage' });
    expect(out.ok).toBe(true);
  });

  test('delivers a 100k-character prompt via stdin intact', async () => {
    const lines = writeLines('c.jsonl', [{ type: 'done', ok: true, session: 's' }]);
    const { events, p } = run(fakeSpec({ FAKE_LINES: lines, FAKE_ECHO_STDIN_LEN: '1' }, 'x'.repeat(100_000)));
    await p;
    expect(events).toContainEqual({ kind: 'assistant_text', text: '100000' });
  });

  test('missing executable reports CLI not found', async () => {
    const events: AgentEvent[] = [];
    const out = await runTurn({ file: 'definitely-not-a-real-cli-ga', args: [], env: {}, stdin: '' }, parseFakeLine,
      { cwd: tmp, timeoutMs: 5000, onEvent: (e) => events.push(e) });
    expect(out).toMatchObject({ ok: false, error: 'CLI not found: definitely-not-a-real-cli-ga' });
  });

  test('timeout kills the whole process tree', async () => {
    const pidfile = path.join(tmp, 'grandchild.pid');
    const { p } = run(fakeSpec({ FAKE_SPAWN_CHILD: pidfile, FAKE_SLEEP_MS: '60000' }), { timeoutMs: 1500 });
    const out = await p;
    expect(out).toMatchObject({ ok: false, timedOut: true });
    expect(out.error).toContain('timed out after 1500ms');
    const pid = Number(fs.readFileSync(pidfile, 'utf8'));
    await waitFor(() => !isAlive(pid), 5000);
  }, 15_000);

  test('abort signal cancels the run', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const { p } = run(fakeSpec({ FAKE_SLEEP_MS: '60000' }), { signal: ac.signal });
    const out = await p;
    expect(out).toMatchObject({ ok: false, canceled: true, error: 'canceled' });
  }, 15_000);

  test('an already-aborted signal resolves canceled without spawning', async () => {
    const marker = path.join(tmp, 'pre-abort.marker');
    const ac = new AbortController();
    ac.abort();
    const { events, p } = run(fakeSpec({ FAKE_SPAWN_CHILD: marker, FAKE_SLEEP_MS: '60000' }), { signal: ac.signal });
    const out = await p;
    expect(out).toEqual({ ok: false, error: 'canceled', exitCode: null, timedOut: false, canceled: true });
    expect(events).toEqual([]);
    expect(fs.existsSync(marker)).toBe(false);
  });

  test('abort kills the whole process tree', async () => {
    const pidfile = path.join(tmp, 'abort-grandchild.pid');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const { p } = run(fakeSpec({ FAKE_SPAWN_CHILD: pidfile, FAKE_SLEEP_MS: '60000' }), { signal: ac.signal });
    const out = await p;
    expect(out).toMatchObject({ ok: false, canceled: true });
    await waitFor(() => fs.existsSync(pidfile), 5000);
    const pid = Number(fs.readFileSync(pidfile, 'utf8'));
    await waitFor(() => !isAlive(pid), 5000);
  }, 15_000);

  test('falls back to SIGKILL when the tree killer reports an error', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const events: AgentEvent[] = [];
    const started = Date.now();
    const out = await runTurn(fakeSpec({ FAKE_SLEEP_MS: '60000' }), parseFakeLine, {
      cwd: tmp, timeoutMs: 20_000, signal: ac.signal, onEvent: (e) => events.push(e),
      killTree: (_pid, cb) => cb(new Error('tree-kill failed')),
    });
    expect(out).toMatchObject({ ok: false, canceled: true });
    // resolved via the process exit (SIGKILL fallback), not the 5 s kill-grace timer
    expect(Date.now() - started).toBeLessThan(4000);
  }, 15_000);

  test('non-zero exit reports stderr tail', async () => {
    const { p } = run(fakeSpec({ FAKE_STDERR: 'boom', FAKE_EXIT_CODE: '3' }));
    const out = await p;
    expect(out.ok).toBe(false);
    expect(out.exitCode).toBe(3);
    expect(out.error).toContain('boom');
  });

  test('works when cwd has spaces and Chinese characters', async () => {
    const cwd = path.join(tmp, '带 空格 的 目录');
    fs.mkdirSync(cwd, { recursive: true });
    const lines = writeLines('d.jsonl', [{ type: 'done', ok: true, session: 's' }]);
    const { p } = run(fakeSpec({ FAKE_LINES: lines }), { cwd });
    expect((await p).ok).toBe(true);
  });

  test('finishes with the real exit code when a descendant keeps stdout open after the CLI exits', async () => {
    const pidfile = path.join(tmp, 'leak.pid');
    const lines = writeLines('e.jsonl', [{ type: 'text', text: 'hi' }, { type: 'done', ok: true, session: 's9' }]);
    const started = Date.now();
    const { events, p } = run(fakeSpec({ FAKE_LINES: lines, FAKE_LEAK_CHILD: pidfile }), { timeoutMs: 15_000 });
    try {
      const out = await p;
      expect(Date.now() - started).toBeLessThan(8000);
      expect(out).toMatchObject({ ok: true, timedOut: false, canceled: false, exitCode: 0, sessionId: 's9', finalText: 'hi' });
      const n = events.length;
      await new Promise((r) => setTimeout(r, 200));
      expect(events.length).toBe(n); // nothing emitted after settling
    } finally {
      const pid = Number(fs.readFileSync(pidfile, 'utf8'));
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }, 20_000);

  test('missing working directory is not reported as CLI not found', async () => {
    const cwd = path.join(tmp, 'no-such-dir');
    const { p } = run(fakeSpec({}), { cwd });
    const out = await p;
    expect(out).toMatchObject({ ok: false, error: `working directory not found: ${cwd}` });
  });

  test('host-session env markers do not reach the child, but spec.env can set them', async () => {
    const prev = process.env.CLAUDECODE;
    process.env.CLAUDECODE = '1';
    try {
      const a = run(fakeSpec({ FAKE_PRINT_ENV: 'CLAUDECODE' }));
      await a.p;
      expect(a.events).toContainEqual({ kind: 'assistant_text', text: '<unset>' });
      const b = run(fakeSpec({ FAKE_PRINT_ENV: 'CLAUDECODE', CLAUDECODE: 'deliberate' }));
      await b.p;
      expect(b.events).toContainEqual({ kind: 'assistant_text', text: 'deliberate' });
    } finally {
      if (prev === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = prev;
    }
  });
});

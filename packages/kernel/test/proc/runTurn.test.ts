import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTurn } from '../../src/proc/runTurn.js';
import { parseFakeLine } from '../helpers/fakeCliParse.js';
import type { AgentEvent, CommandSpec } from '../../src/core/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeCli = path.join(here, '..', 'fixtures', 'fake-cli.mjs');
let tmp: string;
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-runturn-')); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function writeLines(name: string, objs: unknown[]): string {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, objs.map((o) => (typeof o === 'string' ? o : JSON.stringify(o))).join('\n') + '\n');
  return p;
}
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
const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function waitFor(fn: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error('waitFor timed out');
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
});

import { afterEach, expect, test } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildClaudeCommand } from '../../src/adapters/claude/command.js';
import { forkTurn, type ForkRequest } from '../../src/adapters/fork.js';
import { forkCodexTurn } from '../../src/adapters/codex/fork.js';

const DRAFTER = { file: process.execPath, args: [path.resolve('test/fixtures/fake-drafter.mjs')] };
const APP = { file: process.execPath, args: [path.resolve('test/fixtures/fake-codex-app-server.mjs')] };
const dirs: string[] = [];
const tmp = (): string => { const d = mkdtempSync(path.join(tmpdir(), 'ga-fork-')); dirs.push(d); return d; };
const KEYS = ['FAKE_DRAFT_TEXT', 'FAKE_DRAFT_COST', 'FAKE_DRAFT_MS', 'FAKE_DRAFT_MODE', 'FAKE_FORK_FILE', 'FAKE_FORK_FAIL', 'FAKE_LOG',
  'FAKE_ITEM_MS', 'FAKE_EXIT_IN_TURN', 'FAKE_IGNORE_INTERRUPT', 'FAKE_SERVER_REQ', 'FAKE_REPLY_FILE'];
afterEach(() => {
  for (const k of KEYS) delete process.env[k];
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const req = (vendor: 'claude' | 'codex', over: Partial<ForkRequest> = {}): ForkRequest =>
  ({ vendor, sessionId: 'sess-1', cwd: tmp(), prompt: 'what is the codename? 你好', timeoutMs: 10_000, ...over });
const records = (file: string): Record<string, unknown>[] =>
  readFileSync(file, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Record<string, unknown>);
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('the Claude fork resumes with --fork-session, read-only, without MCP or hooks', () => {
  const spec = buildClaudeCommand({ prompt: 'q', autonomy: 'read', resumeSessionId: 'abc', forkSession: true, noSubagents: true, model: 'haiku' }, {});
  const a = spec.args;
  expect(a.slice(a.indexOf('--resume'), a.indexOf('--resume') + 3)).toEqual(['--resume', 'abc', '--fork-session']);
  expect(a[a.indexOf('--permission-mode') + 1]).toBe('default');
  expect(a).toContain('--disallowedTools');
  for (const t of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Task', 'Agent']) expect(a).toContain(t);
  for (const f of ['--mcp-config', '--settings', '--append-system-prompt-file', '--permission-prompt-tool', '--allowedTools']) expect(a).not.toContain(f);
  expect(spec.stdin).toContain('"text":"q"');
  const plain = buildClaudeCommand({ prompt: 'q', autonomy: 'read', resumeSessionId: 'abc' }, {});
  expect(plain.args).not.toContain('--fork-session');
});

test("forkTurn returns the fork's answer and cost", async () => {
  process.env.FAKE_DRAFT_TEXT = 'the codename is KIWI';
  process.env.FAKE_DRAFT_COST = '0.009';
  const r = await forkTurn(req('claude'), { command: DRAFTER });
  expect(r).toMatchObject({ ok: true, text: 'the codename is KIWI', costUsd: 0.009, inputTokens: 10, outputTokens: 5 });
  expect(r.error).toBeUndefined();
});

test('the Codex fork forks the thread ephemerally and runs one turn', async () => {
  const file = path.join(tmp(), 'fork.jsonl');
  process.env.FAKE_FORK_FILE = file;
  const cwd = tmp();
  const r = await forkCodexTurn(req('codex', { cwd, model: 'gpt-x' }), { command: APP });
  expect(r.ok).toBe(true);
  expect(r.text).toBe('got: what is the codename? 你好; approval=none');
  expect(r.costUsd).toBeNull();
  expect(r.inputTokens).toBe(20);
  expect(r.outputTokens).toBe(10);
  const recs = records(file);
  expect(recs[0]).toMatchObject({ method: 'thread/fork', threadId: 'sess-1', ephemeral: true, excludeTurns: true, cwd,
    sandbox: 'read-only', approvalPolicy: 'never', model: 'gpt-x' });
  expect(recs[1]).toEqual({ method: 'turn/start', threadId: 'fork-1' });
});

test('forkTurn routes a codex request to the Codex fork', async () => {
  const r = await forkTurn(req('codex'), { command: APP });
  expect(r).toMatchObject({ ok: true, costUsd: null });
});

test('Codex approvals and other server requests are declined', async () => {
  const replies = path.join(tmp(), 'replies.jsonl');
  process.env.FAKE_SERVER_REQ = 'item/commandExecution/requestApproval';
  process.env.FAKE_REPLY_FILE = replies;
  const r = await forkCodexTurn(req('codex'), { command: APP });
  expect(r.ok).toBe(true);
  expect((records(replies)[0] as { reply: { result: unknown } }).reply.result).toEqual({ decision: 'decline' });
});

test('a fork that fails, exits early or times out resolves with ok false and an error', async () => {
  // Claude: CLI error, timeout, missing CLI, missing cwd
  process.env.FAKE_DRAFT_MODE = 'fail';
  let r = await forkTurn(req('claude'), { command: DRAFTER });
  expect(r.ok).toBe(false);
  expect(r.error).toMatch(/boom/);
  process.env.FAKE_DRAFT_MODE = 'hang';
  r = await forkTurn(req('claude', { timeoutMs: 400 }), { command: DRAFTER });
  expect(r).toMatchObject({ ok: false, text: '', costUsd: null });
  expect(r.error).toMatch(/timed out/);
  delete process.env.FAKE_DRAFT_MODE;
  r = await forkTurn(req('claude'), { command: { file: 'no-such-cli-xyz', args: [] } });
  expect(r.ok).toBe(false);
  expect(r.error).toBeTruthy();
  r = await forkTurn(req('claude', { cwd: path.join(tmp(), 'gone') }), { command: DRAFTER });
  expect(r.ok).toBe(false);
  // Codex: thread/fork refused (e.g. unknown session), exit inside the turn, timeout, missing CLI
  process.env.FAKE_FORK_FAIL = 'no rollout found for thread id sess-1';
  r = await forkCodexTurn(req('codex'), { command: APP });
  expect(r.ok).toBe(false);
  expect(r.error).toMatch(/no rollout found/);
  delete process.env.FAKE_FORK_FAIL;
  process.env.FAKE_EXIT_IN_TURN = '1';
  r = await forkCodexTurn(req('codex'), { command: APP });
  expect(r.ok).toBe(false);
  expect(r.error).toMatch(/boom|exited/);
  delete process.env.FAKE_EXIT_IN_TURN;
  process.env.FAKE_ITEM_MS = '30000';
  const started = Date.now();
  r = await forkCodexTurn(req('codex', { timeoutMs: 500 }), { command: APP });
  expect(r.ok).toBe(false);
  expect(r.error).toMatch(/timed out/);
  expect(Date.now() - started).toBeLessThan(8000);
  delete process.env.FAKE_ITEM_MS;
  r = await forkCodexTurn(req('codex'), { command: { file: 'no-such-cli-xyz', args: [] } });
  expect(r.ok).toBe(false);
  expect(r.error).toBeTruthy();
}, 60_000);

test('an abort ends the fork and its process', async () => {
  const log = path.join(tmp(), 'log.jsonl');
  process.env.FAKE_LOG = log;
  process.env.FAKE_ITEM_MS = '30000';
  process.env.FAKE_IGNORE_INTERRUPT = '1'; // the process must be ended even when it ignores turn/interrupt
  const ac = new AbortController();
  const p = forkCodexTurn(req('codex', { signal: ac.signal, timeoutMs: 60_000 }), { command: APP });
  for (let i = 0; i < 100 && !(existsSync(log) && readFileSync(log, 'utf8').includes('turn/start')); i++) await new Promise((r) => setTimeout(r, 50));
  ac.abort();
  const r = await p;
  expect(r.ok).toBe(false);
  expect(r.error).toMatch(/abort|cancel/i);
  const pid = (records(log)[0] as { pid: number }).pid;
  expect(alive(pid)).toBe(false);
  // an already aborted signal never starts anything
  const done = new AbortController();
  done.abort();
  expect((await forkTurn(req('claude', { signal: done.signal }), { command: DRAFTER })).ok).toBe(false);
}, 30_000);

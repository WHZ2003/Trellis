import { afterAll, beforeAll, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck } from '../../src/gate/runCheck.js';
import { isAlive, waitFor } from '../helpers/proc.js';

const FAKE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/fake-cli.mjs');
const nodeCmd = (code: string) => `node -e "${code}"`;
let dir: string;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis 测试 gate ')); });
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

test('a passing command', async () => {
  expect(await runCheck(nodeCmd('process.exit(0)'), dir, { timeoutMs: 10_000 }))
    .toMatchObject({ exitCode: 0, timedOut: false, canceled: false });
});

test('a failing command keeps the tail of combined output', async () => {
  const r = await runCheck(nodeCmd("console.log('x'.repeat(10000)); console.error('BOOM'); process.exit(3)"), dir, { timeoutMs: 10_000 });
  expect(r.exitCode).toBe(3);
  expect(r.outputTail).toContain('BOOM');
  expect(r.outputTail.length).toBeLessThanOrEqual(4000);
});

test('runs in the given cwd', async () => {
  const r = await runCheck(nodeCmd('console.log(process.cwd())'), dir, { timeoutMs: 10_000 });
  expect(fs.realpathSync(r.outputTail.trim())).toBe(fs.realpathSync(dir));
});

test('timeout kills the whole process tree', async () => {
  const pidFile = path.join(dir, 'child.pid');
  const r = await runCheck(`node "${FAKE}"`, dir, {
    timeoutMs: 1500,
    env: { FAKE_SPAWN_CHILD: pidFile, FAKE_SLEEP_MS: '60000' },
  });
  expect(r.timedOut).toBe(true);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await waitFor(() => !isAlive(pid), 5000);
});

test('abort signal cancels a running check', async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 300);
  const r = await runCheck(`node "${FAKE}"`, dir, { timeoutMs: 30_000, signal: ac.signal, env: { FAKE_SLEEP_MS: '60000' } });
  expect(r.canceled).toBe(true);
  expect(r.timedOut).toBe(false);
});

test('an already aborted signal cancels without running', async () => {
  const ac = new AbortController();
  ac.abort();
  const r = await runCheck(nodeCmd('process.exit(0)'), dir, { timeoutMs: 10_000, signal: ac.signal });
  expect(r).toMatchObject({ canceled: true, exitCode: null });
});

test('checks see CI=1', async () => {
  expect((await runCheck(nodeCmd("process.exit(process.env.CI==='1'?0:1)"), dir, { timeoutMs: 10_000, env: { CI: '1' } })).exitCode).toBe(0);
});

test('a missing cwd does not reject', async () => {
  const r = await runCheck(nodeCmd('process.exit(0)'), path.join(dir, 'nope'), { timeoutMs: 10_000 });
  expect(r.exitCode).not.toBe(0);
});

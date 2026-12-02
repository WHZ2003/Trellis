import { afterAll, beforeAll, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gateEvidence, runGate, type GateResult } from '../../src/gate/doneGate.js';

const nodeCmd = (code: string) => `node -e "${code}"`;
let dir: string;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis 测试 gate ')); });
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

test('runGate stops at the first failure', async () => {
  const g = await runGate([nodeCmd('process.exit(1)'), nodeCmd('process.exit(0)')], dir, { timeoutMs: 10_000 });
  expect(g).toMatchObject({ kind: 'commands', passed: false });
  expect(g.checks).toHaveLength(1);
});

test('runGate passes when all commands pass', async () => {
  const g = await runGate([nodeCmd('process.exit(0)'), nodeCmd('process.exit(0)')], dir, { timeoutMs: 10_000 });
  expect(g).toMatchObject({ kind: 'commands', passed: true });
  expect(g.checks).toHaveLength(2);
});

test('every gate check sees CI=1', async () => {
  const g = await runGate([nodeCmd("process.exit(process.env.CI==='1'?0:1)")], dir, { timeoutMs: 10_000 });
  expect(g.passed).toBe(true);
});

test('every gate check sees PYTHONDONTWRITEBYTECODE=1, so Python checks leave no bytecode behind', async () => {
  const prev = process.env.PYTHONDONTWRITEBYTECODE;
  delete process.env.PYTHONDONTWRITEBYTECODE; // the kernel sets it even when the user's environment does not
  try {
    const g = await runGate([nodeCmd("process.exit(process.env.PYTHONDONTWRITEBYTECODE==='1'?0:1)")], dir, { timeoutMs: 10_000 });
    expect(g.passed).toBe(true);
  } finally {
    if (prev !== undefined) process.env.PYTHONDONTWRITEBYTECODE = prev;
  }
});

test('no commands means a passing gate of kind none', async () => {
  expect(await runGate([], dir, { timeoutMs: 1000 })).toEqual({ kind: 'none', passed: true, checks: [] });
});

const check = (command: string, exitCode: number | null, outputTail: string, timedOut = false) =>
  ({ command, exitCode, timedOut, canceled: false, durationMs: 5, outputTail });

test('gateEvidence names each command and its exit code, capped', () => {
  const r: GateResult = { kind: 'commands', passed: false, checks: [
    check('npm test', 1, 'FAIL one'),
    check('npm run build', null, 'slow output', true),
  ] };
  const e = gateEvidence(r);
  expect(e).toContain('npm test');
  expect(e).toContain('exit code 1');
  expect(e).toContain('FAIL one');
  expect(e).toContain('npm run build');
  expect(e).toContain('timed out');
  const big: GateResult = { kind: 'commands', passed: false, checks: [check('c', 1, 'a'.repeat(20000) + 'END')] };
  const capped = gateEvidence(big, 1000);
  expect(capped.length).toBeLessThanOrEqual(1000);
  expect(capped).toContain('[truncated]');
  expect(capped).toContain('END');
});

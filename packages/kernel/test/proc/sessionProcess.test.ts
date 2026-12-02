import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSessionProcess, type SessionProcess } from '../../src/proc/sessionProcess.js';
import { isAlive, waitFor } from '../helpers/proc.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const echoSession = path.join(here, '..', 'fixtures', 'echo-session.mjs');
let tmp: string;
const started: SessionProcess[] = [];
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-session-')); });
afterAll(() => {
  for (const p of started) p.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function start(env: Record<string, string | undefined> = {}) {
  const lines: string[] = [];
  const proc = startSessionProcess(
    { file: process.execPath, args: [echoSession], env },
    { cwd: tmp, onLine: (l) => lines.push(l) },
  );
  started.push(proc);
  return { proc, lines };
}

describe('startSessionProcess', () => {
  test('echoes each line written, across chunk boundaries and CRLF', async () => {
    const { proc, lines } = start({ ECHO_CHUNKED: '1' });
    expect(proc.writeLine('hello')).toBe(true);
    expect(proc.writeLine('wörld ✓')).toBe(true);
    await waitFor(() => lines.length === 2, 10_000);
    expect(lines).toEqual([JSON.stringify({ echo: 'hello' }), JSON.stringify({ echo: 'wörld ✓' })]);
    await proc.close();
  });

  test('close() ends stdin and resolves with exit code 0', async () => {
    const { proc } = start();
    expect(proc.alive).toBe(true);
    const exit = await proc.close();
    expect(exit.code).toBe(0);
    expect(exit.spawnError).toBeUndefined();
    expect(proc.alive).toBe(false);
    expect((await proc.close()).code).toBe(0); // idempotent
  });

  test('close() kills the whole tree when the process ignores stdin EOF', async () => {
    const { proc } = start({ ECHO_IGNORE_EOF: '1' });
    const pidFile = path.join(tmp, 'grandchild.pid');
    proc.writeLine(`child:${pidFile}`);
    await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').length > 0, 10_000);
    const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
    const parent = proc.pid!;
    expect(isAlive(grandchild)).toBe(true);
    const exit = await proc.close(300);
    expect(exit.spawnError).toBeUndefined();
    await waitFor(() => !isAlive(grandchild), 10_000);
    expect(isAlive(parent)).toBe(false);
  });

  test('writeLine returns false once the process has exited', async () => {
    const { proc } = start();
    await proc.close();
    expect(proc.writeLine('late')).toBe(false);
  });

  test('a process that exits by itself resolves exited with its code and stderr tail', async () => {
    const { proc } = start();
    proc.writeLine('exit:3');
    const exit = await proc.exited;
    expect(exit.code).toBe(3);
    expect(exit.stderrTail).toContain('bye');
    expect(proc.alive).toBe(false);
  });

  test('a missing executable resolves exited with spawnError "CLI not found: <file>"', async () => {
    const file = 'trellis-no-such-cli-xyz';
    const proc = startSessionProcess({ file, args: [], env: {} }, { cwd: tmp, onLine: () => undefined });
    const exit = await proc.exited;
    expect(exit.spawnError).toBe(`CLI not found: ${file}`);
    expect(exit.code).toBeNull();
    expect(proc.writeLine('x')).toBe(false);
  });
});

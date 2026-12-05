import os from 'node:os';
import { expect, test, vi } from 'vitest';

const started: { cwd: string }[] = [];
vi.mock('../../src/proc/sessionProcess.js', () => ({
  startSessionProcess: (_spec: unknown, opts: { cwd: string }) => {
    started.push({ cwd: opts.cwd });
    return { writeLine: () => false, exited: Promise.resolve({ code: 1, spawnError: 'test', stderrTail: '' }), close: () => undefined, kill: () => undefined };
  },
}));

test('the short-lived codex app-server starts in the temp directory, never in the service cwd', async () => {
  const { loadCodexModels } = await import('../../src/models/codexModels.js');
  await expect(loadCodexModels({ timeoutMs: 50 })).rejects.toBeDefined();
  expect(started).toHaveLength(1);
  expect(started[0]!.cwd).toBe(os.tmpdir());
});

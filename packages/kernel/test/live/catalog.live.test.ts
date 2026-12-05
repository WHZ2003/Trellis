import { execFileSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { claudeAdapter } from '../../src/adapters/claude/index.js';
import { CLAUDE_MODELS } from '../../src/models/catalog.js';
import { loadCodexModels } from '../../src/models/codexModels.js';
import { runTurn } from '../../src/proc/runTurn.js';
import { LIVE_TIMEOUT_MS, removeDir, scratchDir } from './sharedCases.js';

// Real CLIs; runs only with TRELLIS_LIVE=1 (see vitest.config.ts).

/** Ids of processes whose command line mentions both `codex` and `app-server` (empty when the listing is unavailable). */
function appServerPids(): string[] {
  try {
    if (process.platform === 'win32') {
      // The words are split in the script text and this process is excluded, so the lister's own command line never matches.
      const out = execFileSync('powershell', ['-NoProfile', '-Command',
        "Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match ('cod'+'ex') -and $_.CommandLine -match ('app'+'-server') } | ForEach-Object { $_.ProcessId }"],
      { encoding: 'utf8' });
      return out.split(/\s+/).filter((s) => s !== '');
    }
    // `[c]odex` matches "codex" but not its own text, so pgrep's arguments never match (pgrep also skips itself).
    return execFileSync('pgrep', ['-f', '[c]odex.*app-server'], { encoding: 'utf8' }).split(/\s+/).filter((s) => s !== '');
  } catch { return []; }
}

test('the real codex app-server lists at least one model with efforts, and no codex process is left', async () => {
  const before = new Set(appServerPids());
  const v = await loadCodexModels();
  expect(v.source).toBe('cli');
  expect(v.models.length).toBeGreaterThan(0);
  expect(v.models.some((m) => m.efforts.length > 0)).toBe(true);
  expect(v.efforts.length).toBeGreaterThan(0);
  await new Promise((r) => setTimeout(r, 1500));
  expect(appServerPids().filter((p) => !before.has(p))).toEqual([]);
}, LIVE_TIMEOUT_MS);

// An alias the CLI rejects must be removed from CLAUDE_MODELS (and noted in the ledger).
test.each(CLAUDE_MODELS.map((m) => m.value))('claude accepts the built-in alias %s', async (alias) => {
  const cwd = scratchDir('ga-live-');
  try {
    const out = await runTurn(
      claudeAdapter.buildCommand({ prompt: 'Reply with the single word OK.', autonomy: 'read', model: alias }, {}),
      (l) => claudeAdapter.parseLine(l),
      { cwd, timeoutMs: 120_000, onEvent: () => undefined },
    );
    expect(out.error).toBeUndefined();
    expect(out.ok).toBe(true);
  } finally {
    removeDir(cwd);
  }
}, LIVE_TIMEOUT_MS);

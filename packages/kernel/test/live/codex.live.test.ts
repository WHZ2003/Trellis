import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { codexAdapter } from '../../src/adapters/codex/index.js';
import { LIVE_TIMEOUT_MS, notLoggedInCase, pongAndResumeCase, removeDir } from './sharedCases.js';

// Real Codex CLI; runs only with TRELLIS_LIVE=1. Uses the user's default (logged-in) config for the first test.
test('live: PONG, then resume the same session', async () => {
  await pongAndResumeCase(codexAdapter);
}, LIVE_TIMEOUT_MS);

test('live: not logged in (empty CODEX_HOME, no API keys) fails fast', async () => {
  const emptyHome = mkdtempSync(join(tmpdir(), 'ga-codex-home-'));
  try {
    await notLoggedInCase(codexAdapter, {
      configDir: emptyHome,
      extraEnv: { OPENAI_API_KEY: undefined, CODEX_API_KEY: undefined },
    });
  } finally {
    removeDir(emptyHome);
  }
}, LIVE_TIMEOUT_MS);

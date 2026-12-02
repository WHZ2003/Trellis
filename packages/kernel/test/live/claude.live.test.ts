import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { claudeAdapter } from '../../src/adapters/claude/index.js';
import { LIVE_TIMEOUT_MS, notLoggedInCase, pongAndResumeCase, removeDir } from './sharedCases.js';

// Real Claude Code CLI; runs only with TRELLIS_LIVE=1. Uses the user's default (logged-in) config for the first test.
test('live: PONG, then resume the same session', async () => {
  await pongAndResumeCase(claudeAdapter);
}, LIVE_TIMEOUT_MS);

test('live: not logged in (empty CLAUDE_CONFIG_DIR, no API key) fails fast', async () => {
  const emptyDir = mkdtempSync(join(tmpdir(), 'ga-claude-noauth-'));
  try {
    await notLoggedInCase(claudeAdapter, {
      configDir: emptyDir,
      extraEnv: { ANTHROPIC_API_KEY: undefined },
    });
  } finally {
    removeDir(emptyDir);
  }
}, LIVE_TIMEOUT_MS);

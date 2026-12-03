import { expect, test } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderDraftPrompt } from '../../src/memory/cards.js';
import { createCliDrafter, DEFAULT_DRAFTER_MODEL, extractJson } from '../../src/memory/drafter.js';
import { LIVE_TIMEOUT_MS, removeDir } from './sharedCases.js';

// Real Claude (haiku) drafts a card; runs only with TRELLIS_LIVE=1.
test('haiku drafts a correction card from a Chinese correction', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'ga-live-drafter-'));
  try {
    const draft = createCliDrafter({ model: DEFAULT_DRAFTER_MODEL, scratchDir: join(scratch, 'memory', 'scratch') });
    const r = await draft(renderDraftPrompt({
      userText: '不是 auth.signInWithToken()，要用 auth.login(email, pw)', nodeTitle: '登录模块',
      lastAssistantText: '我会在登录处理里调用 auth.signInWithToken() 来完成认证。',
    }));
    console.log('drafter reply:', r.text, 'cost:', r.costUsd);
    const o = extractJson(r.text) as Record<string, unknown> | null;
    expect(o).not.toBeNull();
    expect(o?.isCorrection).toBe(true);
    expect(String(o?.right)).toContain('auth.login');
  } finally {
    removeDir(scratch);
  }
}, LIVE_TIMEOUT_MS);

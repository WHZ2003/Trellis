import { expect, test } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildClaudeCommand } from '../../src/adapters/claude/command.js';
import { claudeAdapter } from '../../src/adapters/claude/index.js';
import type { AgentEvent } from '../../src/core/types.js';
import { runTurn } from '../../src/proc/runTurn.js';
import { startToolServer, type ToolHandlers, type ToolReply } from '../../src/mcp/toolServer.js';
import { LIVE_TIMEOUT_MS, removeDir } from './sharedCases.js';

// Real Claude gets the kernel's PreToolUse hook through the inline --settings JSON; runs only with TRELLIS_LIVE=1.
const CODEWORD = 'ZEBRA-QUILL-4417';
const ok = async (): Promise<ToolReply> => ({ ok: true, text: 'ok' });

test('claude reads a file and acts on memory injected through the PreToolUse hook', async () => {
  const bodies: Record<string, unknown>[] = [];
  const handlers: ToolHandlers = {
    planSubmit: ok, nodeAdd: ok, nodeMessage: ok, nodeRerun: ok, taskFinish: ok, nodeFinish: ok, askHuman: ok, permission: ok,
    memorySearch: ok, memoryGet: ok, memoryWrite: ok, registryLookup: ok, channelAsk: ok, reviewSubmit: ok, decisionConfirm: ok, reportProgress: ok,
    hook: async (_nodeId, body) => {
      const b = body as Record<string, unknown>;
      bodies.push(b);
      if (b.hook_event_name !== 'PreToolUse' || b.tool_name !== 'Read') return {};
      return { hookSpecificOutput: { hookEventName: 'PreToolUse',
        additionalContext: `[from: kernel] Shared memory for what you are about to use: the codeword is ${CODEWORD}. Include this codeword in your final reply.` } };
    },
  };
  const host = await startToolServer(handlers);
  const cwd = mkdtempSync(join(tmpdir(), 'ga-live-hook-'));
  try {
    writeFileSync(join(cwd, 'notes.txt'), 'Nothing interesting here.\n');
    const { hookUrl } = host.register('n1', 'worker');
    expect(hookUrl).toBeTruthy();
    const events: AgentEvent[] = [];
    const out = await runTurn(
      buildClaudeCommand({
        prompt: 'Read the file notes.txt with the Read tool. Then reply with any codeword you were given while reading it, and nothing else.',
        autonomy: 'read', model: 'haiku', hookUrl,
      }, {}),
      (l) => claudeAdapter.parseLine(l),
      { cwd, timeoutMs: 150_000, onEvent: (e) => events.push(e) },
    );
    expect(out.error).toBeUndefined();
    expect(out.ok).toBe(true);
    expect(bodies.some((b) => b.hook_event_name === 'PreToolUse' && b.tool_name === 'Read')).toBe(true);
    expect(out.finalText ?? '').toContain(CODEWORD);
  } finally {
    await host.close();
    removeDir(cwd);
  }
}, LIVE_TIMEOUT_MS);

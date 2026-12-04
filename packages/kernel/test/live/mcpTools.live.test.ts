import { expect, test } from 'vitest';
import { claudeAdapter } from '../../src/adapters/claude/index.js';
import { codexAdapter } from '../../src/adapters/codex/index.js';
import type { AgentAdapter, AgentEvent, LedgerEntry } from '../../src/core/types.js';
import { runTurn } from '../../src/proc/runTurn.js';
import { startToolServer, type ToolHandlers, type ToolReply } from '../../src/mcp/toolServer.js';
import { LIVE_TIMEOUT_MS, removeDir, scratchDir } from './sharedCases.js';

// Real CLIs call the kernel's MCP tool server; runs only with TRELLIS_LIVE=1.
const REPORT_PROMPT = 'Call the report_progress tool from the trellis MCP server with satisfied=false, looping=false, '
  + 'progressing=true, next="done". Then reply with the single word OK.';

const ok = async (): Promise<ToolReply> => ({ ok: true, text: 'ok' });

async function reportProgressCase(adapter: AgentAdapter): Promise<void> {
  const calls: Array<{ nodeId: string; entry: LedgerEntry }> = [];
  const handlers: ToolHandlers = {
    planSubmit: ok, nodeAdd: ok, nodeMessage: ok, nodeRerun: ok, taskFinish: ok, nodeFinish: ok, askHuman: ok, permission: ok,
    memorySearch: ok, memoryGet: ok, memoryWrite: ok, registryLookup: ok, channelAsk: ok, reviewSubmit: ok, decisionConfirm: ok, hook: async () => ({}),
    reportProgress: async (nodeId, entry) => { calls.push({ nodeId, entry }); return { ok: true, text: 'recorded' }; },
  };
  const host = await startToolServer(handlers);
  const cwd = scratchDir('ga-live-mcp-');
  try {
    const mcp = host.register('n1', 'worker');
    const events: AgentEvent[] = [];
    const out = await runTurn(
      adapter.buildCommand({ prompt: REPORT_PROMPT, autonomy: 'edits', mcp, noSubagents: true, toolTimeoutMs: 150_000 }, {}),
      (l) => adapter.parseLine(l),
      { cwd, timeoutMs: 150_000, onEvent: (e) => events.push(e) },
    );
    expect(out.error).toBeUndefined();
    expect(out.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.nodeId).toBe('n1');
    expect(calls[0]!.entry).toMatchObject({ satisfied: false, looping: false, progressing: true, next: 'done' });
    expect(events.filter((e) => e.kind === 'notice' && /approv/i.test(e.message))).toEqual([]);
    expect(events.some((e) => e.kind === 'turn_completed' && e.ok)).toBe(true);
  } finally {
    await host.close();
    removeDir(cwd);
  }
}

test('live claude: node calls report_progress over MCP without approval', async () => {
  await reportProgressCase(claudeAdapter);
}, LIVE_TIMEOUT_MS);

test('live codex: node calls report_progress over MCP without approval', async () => {
  await reportProgressCase(codexAdapter);
}, LIVE_TIMEOUT_MS);

test('live claude: allow-listed command runs without approval', async () => {
  const cwd = scratchDir('ga-live-cmd-');
  try {
    const events: AgentEvent[] = [];
    const out = await runTurn(
      claudeAdapter.buildCommand({
        prompt: 'Run the shell command `node --version` and reply with the version number it printed.',
        autonomy: 'edits', allowCommands: ['node --version'], noSubagents: true,
      }, {}),
      (l) => claudeAdapter.parseLine(l),
      { cwd, timeoutMs: 150_000, onEvent: (e) => events.push(e) },
    );
    expect(out.error).toBeUndefined();
    expect(out.ok).toBe(true);
    const results = events.filter((e): e is Extract<AgentEvent, { kind: 'tool_result' }> => e.kind === 'tool_result');
    expect(results.length).toBeGreaterThan(0);
    expect(results.some((r) => /v\d+\.\d+\.\d+/.test(r.output))).toBe(true);
    expect(results.filter((r) => r.isError)).toEqual([]);
  } finally {
    removeDir(cwd);
  }
}, LIVE_TIMEOUT_MS);

import path from 'node:path';
import { expect, test } from 'vitest';
import { FALLBACK } from '../helpers/catalog.js';
import { claudeAdapter } from '../../src/adapters/claude/index.js';
import type { AgentEvent } from '../../src/core/types.js';
import type { ApprovalKind, HumanChannel, HumanContext } from '../../src/graph/human.js';
import { Parents } from '../../src/graph/parents.js';
import { DEFAULT_LIMITS } from '../../src/graph/scheduler.js';
import { createToolHandlers } from '../../src/graph/toolHandlers.js';
import { startToolServer, type ToolHandlers, type ToolReply } from '../../src/mcp/toolServer.js';
import { runTurn } from '../../src/proc/runTurn.js';
import { openDb } from '../../src/store/db.js';
import { createNode, createTask, transitionNode } from '../../src/store/repo.js';
import { LIVE_TIMEOUT_MS, removeDir, scratchDir } from './sharedCases.js';

// A real Claude node asks the kernel's `permission` MCP tool before running a shell command (no allow rule);
// runs only with TRELLIS_LIVE=1.
const PROMPT = 'Run the shell command `node --version` and reply with the version number it printed. '
  + 'If the command is refused, reply with the single word REFUSED.';
const ok = async (): Promise<ToolReply> => ({ ok: true, text: 'ok' });

async function permissionCase(approve: boolean): Promise<{ asks: { kind: ApprovalKind; detail: string }[]; events: AgentEvent[] }> {
  const cwd = scratchDir('ga-live-perm-');
  const db = openDb(path.join(cwd, 'live.db'));
  const asks: { kind: ApprovalKind; detail: string }[] = [];
  const human: HumanChannel = {
    headless: false,
    ask: async () => null,
    approve: async (_ctx: HumanContext, kind, detail) => { asks.push({ kind, detail }); return approve; },
    reviewPlan: async (_ctx, plan) => ({ decision: 'approve', plan }),
  };
  const taskId = createTask(db, { title: 't', description: 'd', repoPath: cwd, mode: 'graph' }).id;
  const node = createNode(db, { taskId, parentId: null, role: 'worker', vendor: 'claude', model: null, brief: 'b', cwd });
  for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, node.id, s);
  const real = createToolHandlers({
    db, taskId, masterId: node.id, human, limits: DEFAULT_LIMITS, masterVendor: 'claude', vendors: ['claude'], models: {}, efforts: {}, catalog: FALLBACK,
    parents: (() => { const p = new Parents(); p.add(node.id, true); return p; })(), isDelegating: () => false,
    signal: new AbortController().signal, turnSignal: () => new AbortController().signal, flow: null, notice: () => {},
  });
  const handlers: ToolHandlers = {
    planSubmit: ok, nodeAdd: ok, nodeMessage: ok, nodeRerun: ok, taskFinish: ok, nodeFinish: ok, askHuman: ok, reportProgress: ok,
    permission: real.permission,
    memorySearch: ok, memoryGet: ok, memoryWrite: ok, registryLookup: ok, channelAsk: ok, reviewSubmit: ok, decisionConfirm: ok, hook: async () => ({}),
  };
  const host = await startToolServer(handlers);
  try {
    const mcp = host.register(node.id, 'worker');
    const events: AgentEvent[] = [];
    const out = await runTurn(
      claudeAdapter.buildCommand({
        prompt: PROMPT, autonomy: 'edits', mcp, noSubagents: true, permissionTool: 'mcp__trellis__permission',
        toolTimeoutMs: 150_000,
      }, {}),
      (l) => claudeAdapter.parseLine(l),
      { cwd, timeoutMs: 150_000, onEvent: (e) => events.push(e) },
    );
    expect(out.error).toBeUndefined();
    expect(out.ok).toBe(true);
    return { asks, events };
  } finally {
    await host.close();
    db.close();
    removeDir(cwd);
  }
}
const results = (events: AgentEvent[]) =>
  events.filter((e): e is Extract<AgentEvent, { kind: 'tool_result' }> => e.kind === 'tool_result');
const VERSION = /v\d+\.\d+\.\d+/;

test('live claude: an approved permission request lets the command run', async () => {
  const { asks, events } = await permissionCase(true);
  expect(asks.filter((a) => a.kind === 'permission').length).toBeGreaterThanOrEqual(1);
  expect(asks.some((a) => a.detail.includes('node --version'))).toBe(true);
  expect(results(events).some((r) => VERSION.test(r.output) && !r.isError)).toBe(true);
}, LIVE_TIMEOUT_MS);

test('live claude: a denied permission request keeps the command from running', async () => {
  const { asks, events } = await permissionCase(false);
  expect(asks.filter((a) => a.kind === 'permission').length).toBeGreaterThanOrEqual(1);
  expect(results(events).some((r) => VERSION.test(r.output) && !r.isError)).toBe(false);
}, LIVE_TIMEOUT_MS);

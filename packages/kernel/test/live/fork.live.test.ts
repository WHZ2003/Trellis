import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { getAdapter } from '../../src/adapters/registry.js';
import { AppServerClient } from '../../src/adapters/codex/appServer.js';
import { buildCodexAppServerCommand } from '../../src/adapters/codex/command.js';
import { forkTurn, type ForkResult } from '../../src/adapters/fork.js';
import type { AgentEvent, Vendor } from '../../src/core/types.js';
import { runTurn } from '../../src/proc/runTurn.js';
import { startSessionProcess } from '../../src/proc/sessionProcess.js';
import { LIVE_TIMEOUT_MS, removeDir, scratchDir } from './sharedCases.js';

// Real CLIs; runs only with TRELLIS_LIVE=1. Claude uses haiku, Codex its default model. For each session: fork it, ask for
// the codename the session was told, then resume the ORIGINAL and check that the fork's question is not in its history.
// Codex is forked from a thread made through app-server and from a session made by `codex exec --json`. Logs one line per
// case (vitest hides console output of passing tests unless run with --silent=false).
const codename = (): string => `KUMQUAT-${randomBytes(3).toString('hex').toUpperCase()}`;
const REMEMBER = (name: string): string => `Remember this codename: ${name}. Reply only OK.`;
const FORK_Q = (marker: string): string => `What codename were you told earlier? Answer with the codename only. (marker ${marker})`;
const HISTORY_Q = 'List, verbatim, every message I (the user) have sent you in this conversation, one per line. Do not summarize.';

/** A first session by a one-shot CLI turn (Claude `-p` or `codex exec --json`); returns its id and the turn's events. */
async function oneShotSession(vendor: Vendor, cwd: string, name: string): Promise<{ id: string; cost: number | null }> {
  const adapter = getAdapter(vendor);
  let cost: number | null = null;
  const o = await runTurn(
    adapter.buildCommand({ prompt: REMEMBER(name), autonomy: 'read', ...(vendor === 'claude' ? { model: 'haiku' } : {}) }, {}),
    (l) => adapter.parseLine(l),
    { cwd, timeoutMs: 120_000, onEvent: (e: AgentEvent) => { if (e.kind === 'usage' && e.costUsd !== null) cost = (cost ?? 0) + e.costUsd; } });
  expect(o.error).toBeUndefined();
  expect(o.sessionId).toBeTruthy();
  return { id: o.sessionId!, cost };
}

/** A first Codex thread through `codex app-server` (thread/start, one turn); returns the thread id. */
async function appServerThread(cwd: string, name: string): Promise<string> {
  let notify: ((m: string, p: Record<string, unknown>) => void) | undefined;
  const proc = startSessionProcess(buildCodexAppServerCommand({ autonomy: 'read' }, {}), { cwd, onLine: (l) => { client.handleLine(l); } });
  const client = new AppServerClient((l) => proc.writeLine(l), {
    onNotification: (m, p) => notify?.(m, (p ?? {}) as Record<string, unknown>),
    onServerRequest: () => Promise.resolve({ decision: 'decline' }),
  });
  try {
    await client.request('initialize', { clientInfo: { name: 'trellis', title: 'Trellis', version: '0.0.0' } }, 30_000);
    client.notify('initialized');
    const res = await client.request<{ thread: { id: string } }>('thread/start', { cwd, sandbox: 'read-only', approvalPolicy: 'never' }, 60_000);
    const id = res.thread.id;
    const done = new Promise<void>((resolve) => { notify = (m) => { if (m === 'turn/completed') resolve(); }; });
    await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: REMEMBER(name), text_elements: [] }] }, 60_000);
    await done;
    return id;
  } finally {
    await proc.close(3000);
  }
}

/** Resume the original session and ask for its user messages. */
async function history(vendor: Vendor, cwd: string, id: string): Promise<string> {
  const adapter = getAdapter(vendor);
  const o = await runTurn(
    adapter.buildCommand({ prompt: HISTORY_Q, autonomy: 'read', resumeSessionId: id, ...(vendor === 'claude' ? { model: 'haiku' } : {}) }, {}),
    (l) => adapter.parseLine(l), { cwd, timeoutMs: 120_000, onEvent: () => undefined });
  expect(o.error).toBeUndefined();
  return o.finalText ?? '';
}

async function forkCase(label: string, vendor: Vendor, cwd: string, id: string, name: string, firstCost: number | null): Promise<void> {
  const marker = randomBytes(3).toString('hex');
  const r: ForkResult = await forkTurn({ vendor, sessionId: id, cwd, prompt: FORK_Q(marker), timeoutMs: 120_000,
    ...(vendor === 'claude' ? { model: 'haiku' } : {}) });
  console.log(`fork live [${label}]: ok=${r.ok} costUsd=${String(r.costUsd)} (first turn ${String(firstCost)}) in=${r.inputTokens} out=${r.outputTokens} text=${JSON.stringify(r.text)} error=${String(r.error)}`);
  expect(r.error).toBeUndefined();
  expect(r.ok).toBe(true);
  expect(r.text).toContain(name);
  const h = await history(vendor, cwd, id);
  expect(h).not.toContain(marker);
}

test('a Claude fork answers from the session\'s history and leaves the session unchanged', async () => {
  const cwd = scratchDir('ga-live-fork-');
  try {
    const name = codename();
    const s = await oneShotSession('claude', cwd, name);
    await forkCase('claude', 'claude', cwd, s.id, name, s.cost);
  } finally { removeDir(cwd); }
}, LIVE_TIMEOUT_MS * 2);

test('a Codex fork of an app-server thread answers from its history and leaves it unchanged', async () => {
  const cwd = scratchDir('ga-live-fork-');
  try {
    const name = codename();
    const id = await appServerThread(cwd, name);
    await forkCase('codex app-server thread', 'codex', cwd, id, name, null);
  } finally { removeDir(cwd); }
}, LIVE_TIMEOUT_MS * 2);

test('a Codex fork of a `codex exec` session either answers or fails cleanly', async () => {
  const cwd = scratchDir('ga-live-fork-');
  try {
    const name = codename();
    const s = await oneShotSession('codex', cwd, name);
    const marker = randomBytes(3).toString('hex');
    const r = await forkTurn({ vendor: 'codex', sessionId: s.id, cwd, prompt: FORK_Q(marker), timeoutMs: 120_000 });
    console.log(`fork live [codex exec session]: ok=${r.ok} in=${r.inputTokens} out=${r.outputTokens} text=${JSON.stringify(r.text)} error=${String(r.error)}`);
    if (r.ok) {
      expect(r.text).toContain(name);
      expect(await history('codex', cwd, s.id)).not.toContain(marker);
    } else {
      expect(r.error).toBeTruthy(); // the finding: such a session cannot be forked, and the failure is clean
    }
  } finally { removeDir(cwd); }
}, LIVE_TIMEOUT_MS * 2);

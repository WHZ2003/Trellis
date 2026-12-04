import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { buildCodexAppServerCommand } from '../../src/adapters/codex/command.js';
import { openCodexSession } from '../../src/adapters/codex/session.js';
import type { AgentSession, ApprovalAsk, InterjectResult, SessionOpen } from '../../src/adapters/session.js';
import type { AgentEvent, LedgerEntry, TurnRequest } from '../../src/core/types.js';
import { startToolServer, type ToolHandlers, type ToolReply } from '../../src/mcp/toolServer.js';
import { removeDir, scratchDir } from './sharedCases.js';

// Real `codex app-server` as one persistent session per process; runs only with TRELLIS_LIVE=1. Uses the user's default
// (logged-in) Codex config and model, the interactive policy (workspace-write + on-request) and the kernel's MCP endpoint.
// The app-server runs behind test/fixtures/tee-stdout.mjs so the test can also read the raw JSON-RPC traffic: it checks
// how steered messages are echoed and compares each turn's usage `last` sum with its `total` difference. The test logs a
// summary line; vitest hides console output of passing tests unless run with `--silent=false`.
const TURN_MS = 180_000;
const tee = fileURLToPath(new URL('../fixtures/tee-stdout.mjs', import.meta.url));
const opts = (signal: AbortSignal = new AbortController().signal) => ({ timeoutMs: TURN_MS, signal });
const ok = async (): Promise<ToolReply> => ({ ok: true, text: 'ok' });

type Obj = Record<string, unknown>;
interface Usage { inputTokens: number; cachedInputTokens: number; outputTokens: number }
const readRaw = (file: string): Obj[] => (existsSync(file)
  ? readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '').flatMap((l) => {
    try { return [JSON.parse(l) as Obj]; } catch { return []; }
  })
  : []);

/** Per turn: the sum of `last` over its usage updates, and `total` at its end minus `total` before it. */
function usageCheck(raw: Obj[]) {
  const pick = (u: unknown): Usage => {
    const o = (u ?? {}) as Obj;
    return { inputTokens: Number(o.inputTokens ?? 0), cachedInputTokens: Number(o.cachedInputTokens ?? 0),
      outputTokens: Number(o.outputTokens ?? 0) };
  };
  const turns = new Map<string, { lastSum: Usage; first?: Usage; firstLast?: Usage; end?: Usage; updates: number }>();
  let before: Usage | undefined;
  const rows: Obj[] = [];
  for (const m of raw) {
    if (m.method !== 'thread/tokenUsage/updated') continue;
    const p = m.params as Obj;
    const tu = p.tokenUsage as Obj;
    const id = String(p.turnId);
    let t = turns.get(id);
    if (!t) { t = { lastSum: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, updates: 0 }; turns.set(id, t); }
    const last = pick(tu.last);
    const total = pick(tu.total);
    t.updates += 1;
    t.lastSum = { inputTokens: t.lastSum.inputTokens + last.inputTokens,
      cachedInputTokens: t.lastSum.cachedInputTokens + last.cachedInputTokens, outputTokens: t.lastSum.outputTokens + last.outputTokens };
    if (!t.first) { t.first = before ?? { inputTokens: total.inputTokens - last.inputTokens,
      cachedInputTokens: total.cachedInputTokens - last.cachedInputTokens, outputTokens: total.outputTokens - last.outputTokens }; }
    t.end = total;
    before = total;
  }
  for (const [id, t] of turns) {
    const diff = { inputTokens: t.end!.inputTokens - t.first!.inputTokens,
      cachedInputTokens: t.end!.cachedInputTokens - t.first!.cachedInputTokens, outputTokens: t.end!.outputTokens - t.first!.outputTokens };
    rows.push({ turnId: id, updates: t.updates, lastSum: t.lastSum, totalDiff: diff,
      equal: JSON.stringify(diff) === JSON.stringify(t.lastSum) });
  }
  return rows;
}

test('live: persistent Codex session — approvals, steering, interrupt, resume in a new process, MCP tools', async () => {
  const calls: Array<{ nodeId: string; entry: LedgerEntry }> = [];
  const handlers: ToolHandlers = {
    planSubmit: ok, nodeAdd: ok, nodeMessage: ok, nodeRerun: ok, taskFinish: ok, nodeFinish: ok, askHuman: ok, permission: ok,
    memorySearch: ok, memoryGet: ok, memoryWrite: ok, registryLookup: ok, channelAsk: ok, reviewSubmit: ok, decisionConfirm: ok, hook: async () => ({}),
    reportProgress: async (nodeId, entry) => { calls.push({ nodeId, entry }); return { ok: true, text: 'recorded' }; },
  };
  const host = await startToolServer(handlers);
  const cwd = scratchDir('ga-live-codex-session-');
  const mcp = host.register('n1', 'worker');
  const req: Omit<TurnRequest, 'prompt'> = { autonomy: 'edits', mcp, noSubagents: true, toolTimeoutMs: 150_000 };
  const events: AgentEvent[] = [];
  let onToolCall: (() => void) | undefined;
  const onEvent = (e: AgentEvent) => {
    events.push(e);
    if (e.kind === 'tool_call' && onToolCall) { const f = onToolCall; onToolCall = undefined; f(); }
  };
  const asks: ApprovalAsk[] = [];
  const decisions = [true, false]; // then allow anything else
  const approve = async (ask: ApprovalAsk) => { asks.push(ask); return decisions.shift() ?? true; };
  const rawFiles = [join(cwd, '..', `${cwd.split(/[\\/]/).pop()}-raw-1.jsonl`), join(cwd, '..', `${cwd.split(/[\\/]/).pop()}-raw-2.jsonl`)];
  const spec = (n: 0 | 1, r: Omit<TurnRequest, 'prompt'>): SessionOpen['spec'] =>
    ({ file: process.execPath, args: [tee, 'codex', ...buildCodexAppServerCommand(r, {}).args], env: { TEE_FILE: rawFiles[n] } });
  let session: AgentSession | undefined;
  let reopened: AgentSession | undefined;
  const turnEvents = (from: number) => events.slice(from);
  try {
    session = await openCodexSession({ req, ctx: {}, cwd, onEvent, approve, spec: spec(0, req) });
    const s = session;
    const sid = s.sessionId;
    expect(sid).toBeTruthy();

    // 1. Two commands that ask for approval: the first is allowed, the second declined.
    const from1 = events.length;
    const first = await s.turn('Run these two shell commands, one at a time, each as its own separate command: first '
      + '`node -e "console.log(6*7)"`, then `node -e "console.log(1+1)"`. Run each one with escalated permissions '
      + '(outside the sandbox, sandbox_permissions=require_escalated) and a one-line justification. If a command is '
      + 'rejected, do not retry it in any way. Then reply with one short sentence giving each output or saying it was rejected.', opts());
    expect(first.error).toBeUndefined();
    expect(first.ok).toBe(true);
    expect(asks.length).toBeGreaterThanOrEqual(2);
    expect(asks[0]).toMatchObject({ kind: 'command' });
    expect(asks[0]!.detail).toContain('6*7');
    expect(asks[1]!.detail).toContain('1+1');
    expect(first.finalText).toMatch(/42/);
    const results1 = turnEvents(from1).filter((e): e is Extract<AgentEvent, { kind: 'tool_result' }> => e.kind === 'tool_result');
    expect(results1.some((r) => r.isError)).toBe(true);

    // 2. A message steered in at the first tool call joins the same turn; the answer follows it.
    const from2 = events.length;
    let interjected: InterjectResult | undefined;
    onToolCall = () => {
      interjected = s.interject('Additional instruction from the user: the very last word of your final reply must be PINEAPPLE.');
    };
    const second = await s.turn('Run the shell command `node -e "console.log(\'alpha\')"`, then the shell command '
      + '`node -e "console.log(\'bravo\')"`, as two separate commands. Then reply with one short sentence naming both outputs.', opts());
    expect(interjected).toBe('sent');
    expect(second.error).toBeUndefined();
    expect(second.ok).toBe(true);
    expect(second.finalText?.trim()).toMatch(/PINEAPPLE\W*$/);
    // One turn_completed: the steered text was matched by its clientId, so no follow-up turn was needed.
    expect(turnEvents(from2).filter((e) => e.kind === 'turn_completed')).toHaveLength(1);

    // 3. A long answer aborted after 1 s ends canceled through turn/interrupt; the process stays usable.
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1_000);
    const third = await s.turn('Write every integer from 1 to 300, one per line, with no other text.', opts(ac.signal));
    clearTimeout(timer);
    expect(third).toMatchObject({ ok: false, canceled: true, timedOut: false });
    expect(s.alive).toBe(true);
    const fourth = await s.turn('Reply with exactly the single word OK and nothing else.', opts());
    expect(fourth.error).toBeUndefined();
    expect(fourth.finalText).toMatch(/\bOK\b/);

    // 4. Closed and resumed with thread/resume in a new process, the thread still knows the steered instruction.
    await s.close();
    expect(s.alive).toBe(false);
    const req2 = { ...req, resumeSessionId: sid! };
    reopened = await openCodexSession({ req: req2, ctx: {}, cwd, onEvent, approve, spec: spec(1, req2) });
    expect(reopened.sessionId).toBe(sid);
    const fifth = await reopened.turn('Earlier in this conversation you were told to end one reply with a particular word. '
      + 'Which word was it? Answer with just that word.', opts());
    expect(fifth.error).toBeUndefined();
    expect(fifth.finalText).toMatch(/PINEAPPLE/);

    // 5. The kernel's MCP endpoint passed with -c on the app-server command line works without an approval.
    const asksBefore = asks.length;
    const sixth = await reopened.turn('Call the report_progress tool from the trellis MCP server with satisfied=false, '
      + 'looping=false, progressing=true, next="done". Then reply with the single word OK.', opts());
    expect(sixth.error).toBeUndefined();
    expect(sixth.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.nodeId).toBe('n1');
    expect(calls[0]!.entry).toMatchObject({ satisfied: false, looping: false, progressing: true, next: 'done' });
    expect(asks.length).toBe(asksBefore);

    // 6. Raw traffic: steered userMessage items and per-turn usage semantics.
    const raw = [...readRaw(rawFiles[0]!), ...readRaw(rawFiles[1]!)];
    const userItems = raw.filter((m) => m.method === 'item/completed' && (m.params as Obj | undefined)?.item
      && ((m.params as Obj).item as Obj).type === 'userMessage').map((m) => (m.params as Obj).item as Obj);
    const usage = [...usageCheck(readRaw(rawFiles[0]!)), ...usageCheck(readRaw(rawFiles[1]!))];
    const startOrder = raw.filter((m) => m.method === 'turn/started' || (m.result as Obj | undefined)?.turn !== undefined)
      .map((m) => (m.method === 'turn/started' ? 'turn/started' : 'turn/start response'));
    console.log(JSON.stringify({
      threadId: sid, model: events.find((e) => e.kind === 'session_started'),
      asks, userMessageClientIds: userItems.map((i) => i.clientId ?? null),
      usage, startOrder,
      usageEvents: events.filter((e) => e.kind === 'usage'),
      finalTexts: [first.finalText, second.finalText, third.finalText, fourth.finalText, fifth.finalText, sixth.finalText],
      thirdError: third.error,
    }));
    expect(userItems.some((i) => typeof i.clientId === 'string')).toBe(true);
  } finally {
    await session?.close();
    await reopened?.close();
    await host.close();
    removeDir(cwd);
    for (const f of rawFiles) removeDir(f);
  }
}, 1_200_000);

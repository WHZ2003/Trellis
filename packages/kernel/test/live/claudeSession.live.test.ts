import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { openClaudeSession } from '../../src/adapters/claude/session.js';
import type { AgentSession, InterjectResult } from '../../src/adapters/session.js';
import type { AgentEvent, TurnRequest } from '../../src/core/types.js';
import { removeDir, scratchDir } from './sharedCases.js';

// Real Claude Code CLI as one persistent stream-json process; runs only with TRELLIS_LIVE=1. Uses the user's default
// (logged-in) config and the cheap `haiku` model. noSubagents puts the variadic `--disallowedTools` list right before
// `--replay-user-messages`, so this also checks that the flag order is accepted. The test logs a cost summary line;
// vitest hides console output of passing tests unless run with `--silent=false`.
const TURN_MS = 120_000;
const OK_PROMPT = 'Reply with exactly the single word OK and nothing else.';
const opts = (signal: AbortSignal = new AbortController().signal) => ({ timeoutMs: TURN_MS, signal });

test('live: persistent Claude session — two turns, mid-turn interjection, interrupt, resume', async () => {
  const cwd = scratchDir('ga-live-claude-session-');
  writeFileSync(join(cwd, 'a.txt'), 'alpha\n');
  writeFileSync(join(cwd, 'b.txt'), 'bravo\n');
  writeFileSync(join(cwd, 'c.txt'), 'charlie\n');
  const req: Omit<TurnRequest, 'prompt'> = { autonomy: 'edits', model: 'haiku', noSubagents: true };
  const events: AgentEvent[] = [];
  let onToolCall: (() => void) | undefined;
  const onEvent = (e: AgentEvent) => {
    events.push(e);
    if (e.kind === 'tool_call' && onToolCall) { const f = onToolCall; onToolCall = undefined; f(); }
  };
  let session: AgentSession | undefined;
  let reopened: AgentSession | undefined;
  try {
    session = await openClaudeSession({ req, ctx: {}, cwd, onEvent });
    const s = session;

    // 1. A plain turn.
    const first = await s.turn(OK_PROMPT, opts());
    expect(first.error).toBeUndefined();
    expect(first.ok).toBe(true);
    expect(first.finalText).toMatch(/\bOK\b/);
    expect(first.sessionId).toBeTruthy();

    // 2. A message interjected at the first tool call joins the same turn: one result, and the answer follows it.
    const before2 = events.length;
    let interjected: InterjectResult | undefined;
    onToolCall = () => {
      interjected = s.interject('Additional instruction from the user: the very last word of your final reply must be PINEAPPLE.');
    };
    const second = await s.turn('Use the Read tool to read a.txt, then b.txt, then c.txt: one file per tool call, in that order. '
      + 'Then reply with one short sentence naming the word found in each file.', opts());
    expect(interjected).toBe('sent');
    expect(second.error).toBeUndefined();
    expect(second.ok).toBe(true);
    expect(second.finalText?.trim()).toMatch(/PINEAPPLE\W*$/);
    expect(events.slice(before2).filter((e) => e.kind === 'turn_completed')).toHaveLength(1);

    // 3. A long answer aborted after 1 s ends canceled through the protocol interrupt; the process stays usable.
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1_000);
    const third = await s.turn('Write every integer from 1 to 300, one per line, with no other text.', opts(ac.signal));
    clearTimeout(timer);
    expect(third).toMatchObject({ ok: false, canceled: true, timedOut: false });
    expect(s.alive).toBe(true);
    const fourth = await s.turn(OK_PROMPT, opts());
    expect(fourth.error).toBeUndefined();
    expect(fourth.ok).toBe(true);
    expect(fourth.finalText).toMatch(/\bOK\b/);

    // 4. Closed and reopened with --resume in a new process, the session still knows the interjected instruction.
    const sid = s.sessionId;
    expect(sid).toBeTruthy();
    await s.close();
    expect(s.alive).toBe(false);
    reopened = await openClaudeSession({ req: { ...req, resumeSessionId: sid! }, ctx: {}, cwd, onEvent });
    const fifth = await reopened.turn('Earlier in this conversation you were told to end one reply with a particular word. '
      + 'Which word was it? Answer with just that word.', opts());
    expect(fifth.error).toBeUndefined();
    expect(fifth.ok).toBe(true);
    expect(fifth.finalText).toMatch(/PINEAPPLE/);

    const cost = events.reduce((sum, e) => sum + (e.kind === 'usage' ? e.costUsd ?? 0 : 0), 0);
    console.log(JSON.stringify({
      cost: Number(cost.toFixed(4)), sessionId: sid, resumedSessionId: reopened.sessionId,
      finalTexts: [first.finalText, second.finalText, third.finalText, fourth.finalText, fifth.finalText],
      thirdError: third.error,
    }));
  } finally {
    await session?.close();
    await reopened?.close();
    removeDir(cwd);
  }
}, 600_000);

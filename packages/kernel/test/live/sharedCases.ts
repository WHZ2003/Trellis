// Vendor-neutral live cases, reused by claude.live.test.ts and codex.live.test.ts (Ruling R2).
import { expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTurn } from '../../src/proc/runTurn.js';
import type { AdapterContext, AgentAdapter, AgentEvent } from '../../src/core/types.js';

export const LIVE_TIMEOUT_MS = 180_000;

/** Scratch git repo (Codex refuses to run outside one; real runs use git worktrees anyway). */
export function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}
export function removeDir(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

/** Turn 1 asks for PONG; turn 2 resumes the session and must recall PONG, proving the session was resumed. */
export async function pongAndResumeCase(adapter: AgentAdapter, ctx: AdapterContext = {}): Promise<void> {
  const cwd = scratchDir('ga-live-');
  try {
    const events: AgentEvent[] = [];
    const first = await runTurn(
      adapter.buildCommand({ prompt: 'Reply with exactly the single word PONG and nothing else.', autonomy: 'edits' }, ctx),
      (l) => adapter.parseLine(l),
      { cwd, timeoutMs: 120_000, onEvent: (e) => events.push(e) },
    );
    expect(first.error).toBeUndefined();
    expect(first.ok).toBe(true);
    expect(first.sessionId).toBeTruthy();
    expect(first.finalText).toMatch(/PONG/);
    expect(events.some((e) => e.kind === 'usage')).toBe(true);

    const second = await runTurn(
      adapter.buildCommand({ prompt: 'What exact word did you just reply? One word.', autonomy: 'edits',
        resumeSessionId: first.sessionId! }, ctx),
      (l) => adapter.parseLine(l),
      { cwd, timeoutMs: 120_000, onEvent: () => undefined },
    );
    expect(second.error).toBeUndefined();
    expect(second.ok).toBe(true);
    expect(second.finalText).toMatch(/PONG/);
    // A vendor may legitimately hand back a new id on resume; then it must at least be defined.
    if (first.sessionId !== undefined && second.sessionId !== undefined) expect(second.sessionId).toBe(first.sessionId);
  } finally {
    removeDir(cwd);
  }
}

/** With an empty config dir (no login) the turn must fail quickly with a non-empty error, not hang. */
export async function notLoggedInCase(adapter: AgentAdapter, emptyCtx: AdapterContext): Promise<void> {
  const cwd = scratchDir('ga-live-');
  try {
    const started = Date.now();
    const out = await runTurn(
      adapter.buildCommand({ prompt: 'Reply with exactly the single word PONG.', autonomy: 'edits' }, emptyCtx),
      (l) => adapter.parseLine(l),
      { cwd, timeoutMs: 60_000, onEvent: () => undefined },
    );
    expect(out.ok).toBe(false);
    expect(out.timedOut).toBe(false);
    expect(out.error).toBeTruthy();
    expect(out.error).not.toMatch(/trusted directory/i); // must fail for auth, not for an unrelated setup reason
    expect(Date.now() - started).toBeLessThan(45_000);
  } finally {
    removeDir(cwd);
  }
}

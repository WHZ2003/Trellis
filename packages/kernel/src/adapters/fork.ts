import { getAdapter } from './registry.js';
import { forkCodexTurn } from './codex/fork.js';
import type { AgentEvent, Vendor } from '../core/types.js';
import { runTurn } from '../proc/runTurn.js';

/** One read-only question put to a copy of an existing CLI session; the original session is not touched. */
export interface ForkRequest {
  vendor: Vendor; sessionId: string; cwd: string; model?: string | null;
  prompt: string; timeoutMs: number; signal?: AbortSignal;
}
export interface ForkResult {
  ok: boolean; text: string; costUsd: number | null; inputTokens: number; outputTokens: number; error?: string;
}
/** Never rejects: every failure (missing session, CLI error, exit, timeout, abort) comes back as ok:false with an error. */
export type ForkRunner = (r: ForkRequest) => Promise<ForkResult>;

export const failedFork = (error: string): ForkResult => ({ ok: false, text: '', costUsd: null, inputTokens: 0, outputTokens: 0, error });
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Claude: `claude -p --resume <id> --fork-session` in `cwd`, read-only, no MCP tools, hooks or sub-agents, prompt on stdin.
 * Codex: a one-shot `codex app-server` and `thread/fork` (codex/fork.ts). `command` replaces the CLI file and arguments
 * (tests only).
 */
export async function forkTurn(r: ForkRequest, o?: { command?: { file: string; args: string[] } }): Promise<ForkResult> {
  try {
    if (r.signal?.aborted) return failedFork('canceled');
    if (r.vendor === 'codex') return await forkCodexTurn(r, o);
    const adapter = getAdapter(r.vendor);
    const built = adapter.buildCommand({ prompt: r.prompt, autonomy: 'read', resumeSessionId: r.sessionId, forkSession: true,
      noSubagents: true, ...(r.model ? { model: r.model } : {}) }, {});
    const spec = o?.command ? { ...built, file: o.command.file, args: o.command.args } : built;
    let cost = 0;
    let costSeen = false;
    let inputTokens = 0;
    let outputTokens = 0;
    const outcome = await runTurn(spec, adapter.parseLine, {
      cwd: r.cwd, timeoutMs: r.timeoutMs, ...(r.signal ? { signal: r.signal } : {}),
      onEvent: (e: AgentEvent) => {
        if (e.kind !== 'usage') return;
        inputTokens += e.inputTokens;
        outputTokens += e.outputTokens;
        if (e.costUsd !== null) { cost += e.costUsd; costSeen = true; }
      },
    });
    const costUsd = costSeen ? cost : null;
    if (!outcome.ok) {
      const error = outcome.error ?? (outcome.timedOut ? `timed out after ${r.timeoutMs}ms` : outcome.canceled ? 'canceled' : 'the fork failed');
      return { ...failedFork(error), costUsd, inputTokens, outputTokens };
    }
    return { ok: true, text: outcome.finalText ?? '', costUsd, inputTokens, outputTokens };
  } catch (e) {
    return failedFork(errText(e));
  }
}

import fs from 'node:fs/promises';
import { getAdapter } from '../adapters/registry.js';
import type { AgentEvent, Vendor } from '../core/types.js';
import { runTurn } from '../proc/runTurn.js';
import type { Drafter } from './types.js';

/** The model of a one-shot drafting call: a vendor and optionally one of its model names. */
export interface DrafterModel { vendor: Vendor; model?: string }
export const DEFAULT_DRAFTER_MODEL: DrafterModel = { vendor: 'claude', model: 'haiku' };
const DEFAULT_TIMEOUT_MS = 120_000;

/** `claude`, `claude:<model>`, `codex` or `codex:<model>` (the `--memory-model` value); any other text throws an Error. */
export function parseMemoryModel(s: string): DrafterModel {
  const m = /^(claude|codex)(?::([^:\s]+))?$/.exec(s.trim());
  if (!m) throw new Error('memory model must be claude, codex, or <vendor>:<model> (for example claude:haiku)');
  const vendor = m[1] as Vendor;
  return m[2] !== undefined ? { vendor, model: m[2] } : { vendor };
}

/**
 * A Drafter that runs one read-only CLI turn in an empty scratch directory (prompt on stdin, no MCP tools, no sub-agents).
 * Rejects when the CLI fails, times out or is canceled. `command` replaces the CLI's file and arguments (tests only).
 */
export function createCliDrafter(o: {
  model: DrafterModel; scratchDir: string; timeoutMs?: number; command?: { file: string; args: string[] };
}): Drafter {
  return async (prompt, signal) => {
    await fs.mkdir(o.scratchDir, { recursive: true });
    const adapter = getAdapter(o.model.vendor);
    const built = adapter.buildCommand({ prompt, autonomy: 'read', ...(o.model.model ? { model: o.model.model } : {}), noSubagents: true }, {});
    const spec = o.command ? { ...built, file: o.command.file, args: o.command.args } : built;
    let cost = 0;
    let costSeen = false;
    const outcome = await runTurn(spec, adapter.parseLine, {
      cwd: o.scratchDir, timeoutMs: o.timeoutMs ?? DEFAULT_TIMEOUT_MS, ...(signal ? { signal } : {}),
      onEvent: (e: AgentEvent) => {
        if (e.kind === 'usage' && e.costUsd !== null) { cost += e.costUsd; costSeen = true; }
      },
    });
    if (!outcome.ok) throw new Error(outcome.error ?? (outcome.timedOut ? 'timed out' : 'the drafting call failed'));
    return { text: outcome.finalText ?? '', costUsd: costSeen ? cost : null };
  };
}

/** The first JSON object in the text that parses (prose and code fences around it are ignored); null when there is none. */
export function extractJson(text: string): unknown | null {
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i]!;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try {
          const v: unknown = JSON.parse(text.slice(start, i + 1));
          if (typeof v === 'object' && v !== null && !Array.isArray(v)) return v;
        } catch { /* not JSON: try the next brace */ }
        break;
      }
    }
  }
  return null;
}

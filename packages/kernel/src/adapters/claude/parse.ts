import type { AgentEvent } from '../../core/types.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function contentBlocks(o: Obj): Obj[] {
  const m = o.message;
  if (!isObj(m) || !Array.isArray(m.content)) return [];
  return m.content.filter(isObj);
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => (isObj(b) && typeof b.text === 'string' ? b.text : '')).join('');
  }
  return '';
}

/**
 * Verified on CLI 2.1.325 (2026-12-01): on a resumed session `usage` is per-run, but `total_cost_usd` and
 * `modelUsage` are CUMULATIVE for the whole session (2nd turn 0.2377 vs 1st 0.2276, real turn cost 0.0101).
 * `model_usage_since_last_result[model].costUSD` is the per-run cost, so prefer its sum to avoid double counting
 * when NodeMetrics adds up usage events; fall back to total_cost_usd if that field is absent.
 */
function perRunCost(o: Obj): number | null {
  const since = o.model_usage_since_last_result;
  if (isObj(since)) {
    let sum = 0;
    let found = false;
    for (const m of Object.values(since)) {
      if (isObj(m) && typeof m.costUSD === 'number') { sum += m.costUSD; found = true; }
    }
    if (found) return sum;
  }
  return typeof o.total_cost_usd === 'number' ? o.total_cost_usd : null;
}

export function parseClaudeLine(line: string): AgentEvent[] {
  const raw: AgentEvent[] = [{ kind: 'raw_unparsed', line }];
  try {
    const o: unknown = JSON.parse(line);
    if (!isObj(o)) return raw;
    const parent = str(o.parent_tool_use_id);
    const withParent = parent !== undefined ? { parentToolUseId: parent } : {};
    switch (o.type) {
      case 'system': {
        const sid = str(o.session_id);
        // Real CLI 2.1.325 also emits system/commands_changed etc.: nothing we use, so no events (not raw noise).
        if (o.subtype !== 'init') return [];
        if (!sid) return raw;
        const model = str(o.model);
        return [{ kind: 'session_started', sessionId: sid, ...(model !== undefined ? { model } : {}) }];
      }
      case 'assistant': {
        const out: AgentEvent[] = [];
        for (const b of contentBlocks(o)) {
          if (b.type === 'text' && typeof b.text === 'string') {
            out.push({ kind: 'assistant_text', text: b.text, ...withParent });
          } else if (b.type === 'tool_use') {
            const id = str(b.id) ?? '';
            const name = str(b.name) ?? '';
            out.push({ kind: 'tool_call', id, name, input: b.input, ...withParent });
            const p = isObj(b.input) ? str(b.input.file_path) : undefined;
            if (p !== undefined) {
              if (name === 'Write') out.push({ kind: 'file_change', op: 'create_or_overwrite', path: p });
              else if (name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') {
                out.push({ kind: 'file_change', op: 'edit', path: p });
              }
            }
          }
        }
        return out;
      }
      case 'user': {
        const out: AgentEvent[] = [];
        for (const b of contentBlocks(o)) {
          if (b.type === 'tool_result') {
            out.push({ kind: 'tool_result', toolCallId: str(b.tool_use_id) ?? '', isError: b.is_error === true,
              output: toolResultText(b.content), ...withParent });
          }
        }
        return out;
      }
      case 'result': {
        const u = isObj(o.usage) ? o.usage : {};
        const subtype = str(o.subtype);
        const result = str(o.result);
        const ok = subtype === 'success' && o.is_error !== true;
        const done: AgentEvent = { kind: 'turn_completed', ok };
        if (result !== undefined) done.resultText = result;
        if (!ok) done.error = result || subtype || 'unknown_error';
        return [
          // Anthropic's input_tokens excludes cache traffic; normalise to total prompt tokens (see AgentEvent usage).
          { kind: 'usage', inputTokens: num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens), outputTokens: num(u.output_tokens),
            cachedInputTokens: num(u.cache_read_input_tokens),
            costUsd: perRunCost(o) },
          done,
        ];
      }
      case 'rate_limit_event':
        return []; // verified on CLI 2.1.325: quota telemetry only
      default:
        return raw;
    }
  } catch {
    return raw;
  }
}

import type { AgentEvent } from '../../core/types.js';

/**
 * Maps `codex app-server` notifications (codex-cli 0.172.0, verified 2026-12-02) to internal AgentEvents.
 * Tool naming follows the exec-mode parser (parse.ts) so the web UI shows Codex tools the same way.
 * One instance per session: it remembers token totals so each turn's usage is the difference of totals (D7).
 * Usage semantics verified live 2026-12-02 (codex-cli 0.172.0, test/live/codexSession.live.test.ts): in each completed
 * turn (1 to 4 updates each) the sum of `last` equalled the turn's `total` difference for input, cached
 * input and output tokens. Two updates where summing `last` would over-count: the only update of a turn interrupted
 * after 1 s kept `total` unchanged while `last` was non-zero, and on thread/resume in a new process the server re-sent
 * the previous turn's update (its turnId, `last` and `total`) before any new turn. So the total difference stays (D7):
 * the interrupted turn counts 0, and the re-sent update only sets the baseline for the next turn.
 */
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

const OPS: Record<string, 'create_or_overwrite' | 'edit' | 'delete'> = {
  add: 'create_or_overwrite', update: 'edit', delete: 'delete',
};

interface Totals { input: number; output: number; cached: number }
const readTotals = (v: unknown): Totals | undefined => isObj(v)
  ? { input: num(v.inputTokens), output: num(v.outputTokens), cached: num(v.cachedInputTokens) } : undefined;

export class CodexEventMapper {
  /** Latest cumulative total seen on this thread. */
  private latestTotal: Totals | undefined;
  /** Total at the start of the current turn; unknown until the first usage of a turn when no total was seen before. */
  private baseline: Totals | undefined;
  private lastAnswer: string | undefined;

  /** Never throws: malformed params map to nothing. */
  map(method: string, params: unknown): AgentEvent[] {
    try {
      return this.dispatch(method, isObj(params) ? params : {});
    } catch {
      return [];
    }
  }

  private dispatch(method: string, p: Obj): AgentEvent[] {
    switch (method) {
      case 'item/started': return isObj(p.item) ? this.itemStarted(p.item) : [];
      case 'item/completed': return isObj(p.item) ? this.itemCompleted(p.item) : [];
      case 'thread/tokenUsage/updated': {
        const usage = isObj(p.tokenUsage) ? p.tokenUsage : {};
        const total = readTotals(usage.total);
        if (!total) return [];
        if (this.baseline === undefined) {
          // First usage of the very first turn (or of a resumed thread): the total before it is total - last.
          const last = readTotals(usage.last);
          this.baseline = last
            ? { input: total.input - last.input, output: total.output - last.output, cached: total.cached - last.cached }
            : { input: 0, output: 0, cached: 0 };
        }
        this.latestTotal = total;
        return [];
      }
      case 'turn/started':
        this.baseline = this.latestTotal;
        this.lastAnswer = undefined;
        return [];
      case 'turn/completed': return this.turnCompleted(isObj(p.turn) ? p.turn : {});
      case 'error': {
        if (p.willRetry === true) return [];
        const e = isObj(p.error) ? str(p.error.message) : undefined;
        return [{ kind: 'notice', level: 'error', message: e ?? 'unknown error' }];
      }
      case 'warning': {
        const m = str(p.message);
        return m !== undefined ? [{ kind: 'notice', level: 'warning', message: m }] : [];
      }
      case 'configWarning':
      case 'deprecationNotice': {
        const s = str(p.summary);
        if (s === undefined) return [];
        const d = str(p.details);
        return [{ kind: 'notice', level: 'warning', message: d ? `${s}: ${d}` : s }];
      }
      default:
        return [];
    }
  }

  private itemStarted(item: Obj): AgentEvent[] {
    const id = str(item.id) ?? '';
    switch (item.type) {
      case 'commandExecution':
        return [{ kind: 'tool_call', id, name: 'shell', input: { command: str(item.command) ?? '' } }];
      case 'mcpToolCall':
        return [{ kind: 'tool_call', id, name: `mcp:${str(item.server) ?? ''}/${str(item.tool) ?? ''}`,
          input: item.arguments }];
      default:
        return [];
    }
  }

  private itemCompleted(item: Obj): AgentEvent[] {
    const id = str(item.id) ?? '';
    switch (item.type) {
      case 'agentMessage': {
        const text = str(item.text);
        if (text === undefined) return [];
        this.lastAnswer = text;
        return [{ kind: 'assistant_text', text }];
      }
      case 'commandExecution':
        return [{ kind: 'tool_result', toolCallId: id,
          isError: item.status !== 'completed' || item.exitCode !== 0, output: str(item.aggregatedOutput) ?? '' }];
      case 'fileChange': {
        const changes: { path: string; op: 'create_or_overwrite' | 'edit' | 'delete' }[] = [];
        if (Array.isArray(item.changes)) {
          for (const c of item.changes) {
            if (!isObj(c)) continue;
            const path = str(c.path);
            const op = OPS[(isObj(c.kind) ? str(c.kind.type) : undefined) ?? ''];
            if (path !== undefined && op !== undefined) changes.push({ path, op });
          }
        }
        const ok = item.status === 'completed';
        const out: AgentEvent[] = [
          { kind: 'tool_call', id, name: 'apply_patch', input: { paths: changes.map((c) => c.path) } },
          { kind: 'tool_result', toolCallId: id, isError: !ok, output: '' },
        ];
        // Like exec mode: a failed or declined patch changed nothing.
        if (ok) for (const c of changes) out.push({ kind: 'file_change', path: c.path, op: c.op });
        return out;
      }
      case 'mcpToolCall':
        return [{ kind: 'tool_result', toolCallId: id, isError: item.status === 'failed',
          output: JSON.stringify(item.result ?? item.error ?? '') }];
      default:
        return [];
    }
  }

  private turnCompleted(turn: Obj): AgentEvent[] {
    const base = this.baseline ?? this.latestTotal ?? { input: 0, output: 0, cached: 0 };
    const end = this.latestTotal ?? base;
    const diff = (a: number, b: number): number => Math.max(0, a - b);
    const status = str(turn.status);
    const err = isObj(turn.error) ? str(turn.error.message) : undefined;
    const error = err ?? (status === 'interrupted' ? 'interrupted' : undefined);
    const out: AgentEvent[] = [
      { kind: 'usage', inputTokens: diff(end.input, base.input), outputTokens: diff(end.output, base.output),
        cachedInputTokens: diff(end.cached, base.cached), costUsd: null },
      { kind: 'turn_completed', ok: status === 'completed',
        ...(this.lastAnswer !== undefined ? { resultText: this.lastAnswer } : {}),
        ...(error !== undefined ? { error } : {}) },
    ];
    this.baseline = this.latestTotal;
    this.lastAnswer = undefined;
    return out;
  }
}

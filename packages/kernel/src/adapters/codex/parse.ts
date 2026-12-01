import type { AgentEvent } from '../../core/types.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

const OPS: Record<string, 'create_or_overwrite' | 'edit' | 'delete'> = {
  add: 'create_or_overwrite', update: 'edit', delete: 'delete',
};

export function parseCodexLine(line: string): AgentEvent[] {
  const raw: AgentEvent[] = [{ kind: 'raw_unparsed', line }];
  try {
    const o: unknown = JSON.parse(line);
    if (!isObj(o)) return raw;
    switch (o.type) {
      case 'thread.started': {
        const sid = str(o.thread_id);
        return sid ? [{ kind: 'session_started', sessionId: sid }] : raw;
      }
      case 'item.updated':
        return [];
      case 'item.started':
      case 'item.completed': {
        const item = o.item;
        if (!isObj(item)) return raw;
        const started = o.type === 'item.started';
        const id = str(item.id) ?? '';
        switch (item.type) {
          case 'agent_message': {
            const text = str(item.text);
            return !started && text !== undefined ? [{ kind: 'assistant_text', text }] : [];
          }
          case 'command_execution':
            if (started) return [{ kind: 'tool_call', id, name: 'shell', input: { command: str(item.command) ?? '' } }];
            return [{ kind: 'tool_result', toolCallId: id, isError: item.exit_code !== 0,
              output: str(item.aggregated_output) ?? '' }];
          case 'file_change': {
            if (started || !Array.isArray(item.changes)) return [];
            const changes: { path: string; op: 'create_or_overwrite' | 'edit' | 'delete' }[] = [];
            for (const c of item.changes) {
              if (!isObj(c)) continue;
              const path = str(c.path);
              const op = OPS[str(c.kind) ?? ''];
              if (path !== undefined && op !== undefined) changes.push({ path, op });
            }
            // Comparable with Claude's Write/Edit tool_call: one apply_patch call per completed file_change item.
            const out: AgentEvent[] = [
              { kind: 'tool_call', id, name: 'apply_patch', input: { paths: changes.map((c) => c.path) } },
            ];
            if (item.status === 'failed') {
              out.push({ kind: 'tool_result', toolCallId: id, isError: true, output: '' });
              return out;
            }
            for (const c of changes) out.push({ kind: 'file_change', path: c.path, op: c.op });
            return out;
          }
          case 'mcp_tool_call':
            if (started) {
              return [{ kind: 'tool_call', id, name: `mcp:${str(item.server) ?? ''}/${str(item.tool) ?? ''}`,
                input: item.arguments }];
            }
            return [{ kind: 'tool_result', toolCallId: id, isError: item.status === 'failed',
              output: str(item.output) ?? '' }];
          default:
            return [];
        }
      }
      case 'turn.started':
        return [];
      case 'turn.completed': {
        const u = isObj(o.usage) ? o.usage : {};
        return [
          { kind: 'usage', inputTokens: num(u.input_tokens), outputTokens: num(u.output_tokens),
            cachedInputTokens: num(u.cached_input_tokens), costUsd: null },
          { kind: 'turn_completed', ok: true },
        ];
      }
      case 'turn.failed': {
        const e = isObj(o.error) ? str(o.error.message) : undefined;
        return [{ kind: 'turn_completed', ok: false, error: e || 'unknown_error' }];
      }
      case 'error': {
        const m = str(o.message);
        return m !== undefined ? [{ kind: 'notice', level: 'error', message: m }] : raw;
      }
      default:
        return raw;
    }
  } catch {
    return raw;
  }
}

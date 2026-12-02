import type { AgentEvent, NodeMetrics } from '../core/types.js';

export function computeNodeMetrics(events: AgentEvent[], startedAtMs: number, endedAtMs: number): NodeMetrics {
  const m: NodeMetrics = { durationMs: endedAtMs - startedAtMs, turns: 0, inputTokens: 0, outputTokens: 0,
    cachedInputTokens: 0, costUsd: null, toolCalls: 0, fileChanges: 0 };
  for (const e of events) {
    switch (e.kind) {
      case 'usage':
        m.inputTokens += e.inputTokens;
        m.outputTokens += e.outputTokens;
        m.cachedInputTokens += e.cachedInputTokens;
        if (e.costUsd !== null) m.costUsd = (m.costUsd ?? 0) + e.costUsd;
        break;
      case 'turn_completed': m.turns += 1; break;
      case 'tool_call': m.toolCalls += 1; break;
      case 'file_change': m.fileChanges += 1; break;
      default: break; // includes 'prompt'
    }
  }
  return m;
}

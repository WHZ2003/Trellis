import type { AgentEvent } from '../../src/core/types.js';

/** Test-only parser for the output of test/fixtures/fake-cli.mjs. Throws on `garbage`. */
export function parseFakeLine(line: string): AgentEvent[] {
  if (line === 'garbage') throw new Error('garbage line');
  const o = JSON.parse(line) as { type: string; text?: string; ok?: boolean; session?: string; n?: number };
  switch (o.type) {
    case 'text':
      return [{ kind: 'assistant_text', text: String(o.text) }];
    case 'done':
      return [
        { kind: 'session_started', sessionId: String(o.session) },
        { kind: 'turn_completed', ok: o.ok === true },
      ];
    case 'stdin_len':
      return [{ kind: 'assistant_text', text: String(o.n) }];
    default:
      return [];
  }
}

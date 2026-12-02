import fs from 'node:fs';
import path from 'node:path';
import type { TurnOutcome } from '../../src/core/types.js';
import type { TurnExecutor, TurnInput } from '../../src/graph/nodeRunner.js';

export type ScriptResult = Partial<TurnOutcome> & { writes?: Record<string, string> };

/** Scripted TurnExecutor: writes files into the node's cwd, records every call, never touches the database. */
export function scriptedExecutor(
  script: (input: TurnInput) => Promise<ScriptResult>,
): TurnExecutor & { calls: TurnInput[] } {
  const calls: TurnInput[] = [];
  return {
    calls,
    async run(input: TurnInput): Promise<TurnOutcome> {
      calls.push(input);
      const { writes, ...result } = await script(input);
      for (const [rel, content] of Object.entries(writes ?? {})) {
        const file = path.join(input.node.cwd, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
      }
      return {
        ok: true, finalText: 'did it', sessionId: `s-${input.node.key ?? input.node.id}`,
        exitCode: 0, timedOut: false, canceled: false, ...result,
      };
    },
  };
}

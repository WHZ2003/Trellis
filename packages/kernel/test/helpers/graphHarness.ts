import fs from 'node:fs';
import path from 'node:path';
import type { TurnOutcome } from '../../src/core/types.js';
import type { TurnExecutor, TurnInput } from '../../src/graph/nodeRunner.js';
import type { StartTools, ToolHandlers, Toolset } from '../../src/mcp/toolServer.js';

export type ScriptResult = Partial<TurnOutcome> & { writes?: Record<string, string> };

const CANCELED: TurnOutcome = { ok: false, exitCode: null, timedOut: false, canceled: true };

/**
 * Scripted TurnExecutor: writes files into the node's cwd, records every call, never touches the database.
 * Like the real executor it honours `input.signal`: an abort before the script settles resolves `canceled`.
 */
export function scriptedExecutor(
  script: (input: TurnInput) => Promise<ScriptResult>,
): TurnExecutor & { calls: TurnInput[] } {
  const calls: TurnInput[] = [];
  return {
    calls,
    async run(input: TurnInput): Promise<TurnOutcome> {
      calls.push(input);
      if (input.signal.aborted) return { ...CANCELED };
      let onAbort = (): void => {};
      const aborted = new Promise<null>((resolve) => { onAbort = () => resolve(null); });
      input.signal.addEventListener('abort', onAbort, { once: true });
      let scripted: ScriptResult | null;
      try {
        scripted = await Promise.race([script(input), aborted]);
      } finally {
        input.signal.removeEventListener('abort', onAbort);
      }
      if (scripted === null) return { ...CANCELED };
      const { writes, ...result } = scripted;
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

/**
 * In-memory ToolHost: no server, endpoints are fake `memory://<nodeId>` addresses. Scripts reach the
 * orchestrator's handlers through `handlers()` to simulate the model calling tools. With `mint`, each registration
 * gets an address of its own, `memory://<nodeId>/<n>`, like the real server's new token per registration.
 */
export function memoryToolHost(opts: { mint?: boolean } = {}): {
  start: StartTools; handlers(): ToolHandlers; registered(): Map<string, Toolset>; closed(): boolean;
} {
  let current: ToolHandlers | undefined;
  const endpoints = new Map<string, Toolset>();
  let isClosed = false;
  let minted = 0;
  return {
    start: async (h) => {
      current = h;
      return {
        register(nodeId, toolset) {
          endpoints.set(nodeId, toolset);
          return { name: 'trellis', url: opts.mint ? `memory://${nodeId}/${++minted}` : `memory://${nodeId}` };
        },
        unregister(nodeId) { endpoints.delete(nodeId); },
        async close() { isClosed = true; },
      };
    },
    handlers() {
      if (!current) throw new Error('memoryToolHost: the orchestrator has not started the tool host');
      return current;
    },
    registered: () => endpoints,
    closed: () => isClosed,
  };
}

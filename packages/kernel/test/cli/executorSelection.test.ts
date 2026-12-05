import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { FALLBACK, sourceOf } from '../helpers/catalog.js';
import { setRoute } from '../../src/roles/store.js';
import { ORCHESTRATOR_ROLE } from '../../src/roles/types.js';
import type { GraphArgs, RunArgs, SessionsMode } from '../../src/cli/args.js';
import { runGraph } from '../../src/cli/graphRun.js';
import type { GraphRunInput, GraphRunResult } from '../../src/graph/orchestrator.js';
import type { TurnExecutor } from '../../src/graph/nodeRunner.js';
import { createTaskRunner } from '../../src/server/taskRunner.js';
import { openDb, type Db } from '../../src/store/db.js';

// Only the wiring is under test: the graph run is replaced by a stub that records what it was given and ends at once.
const stub = vi.hoisted(() => ({ runs: [] as GraphRunInput[] }));
vi.mock('../../src/graph/orchestrator.js', () => ({
  runGraphTask: async (input: GraphRunInput): Promise<GraphRunResult> => {
    stub.runs.push(input);
    input.onControl?.({} as never, 'task-1');
    return { taskId: '', masterNodeId: '', status: 'canceled', mergedToTarget: false, keptWorktrees: false };
  },
}));

let tmp: string;
let db: Db;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis-exec-'));
  db = openDb(path.join(tmp, 'trellis.db'));
  stub.runs.length = 0;
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true); // runGraph's progress lines
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

/** The executor the last graph run was given, by its methods: the session executor also interjects and releases. */
const executorKind = (): 'session' | 'per-turn' => {
  const exec: TurnExecutor | undefined = stub.runs.at(-1)?.exec;
  expect(exec).toBeDefined();
  const methods = Object.keys(exec!).sort();
  if (methods.join() === 'run') return 'per-turn';
  expect(methods).toEqual(['interject', 'release', 'run', 'steer', 'takeUndelivered']);
  return 'session';
};

test('trellis run --mode graph: --sessions persistent builds the session executor, per-turn the per-turn one', async () => {
  for (const [sessions, kind] of [['persistent', 'session'], ['per-turn', 'per-turn']] as const) {
    const args: RunArgs = { task: 't.md', repo: tmp, mode: 'graph', autonomy: 'edits', timeoutMin: 1, out: path.join(tmp, 'metrics.json') };
    const graph: GraphArgs = { master: 'claude', vendors: ['claude'], models: {}, maxParallel: 1, gateFixMax: 0, taskTimeoutMin: 1, sessions,
      review: sessions === 'persistent' };
    await runGraph({ db, args, graph, dataDir: tmp, title: 't', text: 'x', signal: new AbortController().signal });
    expect(executorKind()).toBe(kind);
    expect(stub.runs.at(-1)!.review).toBe(sessions === 'persistent'); // --no-review reaches the run
  }
  expect(stub.runs).toHaveLength(2);
});

test('trellis run --mode graph: without --master the master vendor is the 主控 card\'s, else claude; --vendors codex alone is a usage error', async () => {
  const args: RunArgs = { task: 't.md', repo: tmp, mode: 'graph', autonomy: 'edits', timeoutMin: 1, out: path.join(tmp, 'metrics.json') };
  const graph = (vendors: GraphArgs['vendors']): GraphArgs => ({ vendors, models: {}, maxParallel: 1, gateFixMax: 0, taskTimeoutMin: 1, sessions: 'persistent', review: true });
  const go = (vendors: GraphArgs['vendors']) => runGraph({ db, args, graph: graph(vendors), dataDir: tmp, title: 't', text: 'x', signal: new AbortController().signal });
  await expect(go(['codex'])).rejects.toThrow('--vendors must include the master vendor (claude)');
  expect(stub.runs).toHaveLength(0);
  await go(['claude', 'codex']);
  expect(stub.runs.at(-1)!.masterVendor).toBe('claude');
  setRoute(db, { role: ORCHESTRATOR_ROLE, vendor: 'codex', model: null, effort: null }, FALLBACK);
  await go(['codex']);
  expect(stub.runs.at(-1)!.masterVendor).toBe('codex');
  await go(['claude']);
  expect(stub.runs.at(-1)!.masterVendor).toBe('claude');
});

test('the web task runner: persistent sessions by default and with persistent, the per-turn executor with per-turn', async () => {
  const cases: [SessionsMode | undefined, 'session' | 'per-turn'][] = [[undefined, 'session'], ['persistent', 'session'], ['per-turn', 'per-turn']];
  for (const [sessions, kind] of cases) {
    const runner = createTaskRunner({ db, repoPath: tmp, dataDir: tmp, catalog: sourceOf(), ...(sessions ? { sessions } : {}) });
    expect(await runner.start({ text: 'x', masterVendor: 'claude', vendors: ['claude'] })).toEqual({ taskId: 'task-1' });
    expect(executorKind()).toBe(kind);
    await runner.closeAll();
  }
  expect(stub.runs).toHaveLength(3);
  // The new-task request reviews unless it says review: false.
  expect(stub.runs.map((r) => r.review)).toEqual([true, true, true]);
  const runner = createTaskRunner({ db, repoPath: tmp, dataDir: tmp, catalog: sourceOf() });
  await expect(runner.start({ text: 'x', masterVendor: 'claude', vendors: ['claude'], review: 'no' as never })).rejects.toThrow('review must be true or false');
  await runner.start({ text: 'x', masterVendor: 'claude', vendors: ['claude'], review: false });
  expect(stub.runs.at(-1)!.review).toBe(false);
  await runner.closeAll();
});

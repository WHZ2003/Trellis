import path from 'node:path';
import type { AgentEvent } from '../core/types.js';
import { computeGraphMetrics } from '../graph/metrics.js';
import { headlessHuman } from '../graph/human.js';
import { createCliExecutor } from '../graph/nodeRunner.js';
import { createCliDrafter, DEFAULT_DRAFTER_MODEL } from '../memory/drafter.js';
import { runGraphTask } from '../graph/orchestrator.js';
import { DEFAULT_LIMITS } from '../graph/scheduler.js';
import { createSessionExecutor } from '../graph/sessionExecutor.js';
import { taskWorktreeRoot } from '../graph/workspace.js';
import { startToolServer } from '../mcp/toolServer.js';
import { defaultMasterVendor } from '../roles/master.js';
import { catalogFor, createModelCatalog, defaultsProblem, type CatalogSource } from '../models/catalog.js';
import type { ModelCatalog } from '../server/apiTypes.js';
import type { Db } from '../store/db.js';
import { getNode } from '../store/repo.js';
import { UsageError, type GraphArgs, type RunArgs } from './args.js';
import { graphExitCode, summarize, writeMetrics } from './output.js';

/**
 * The catalog for a graph run, with `--claude-model`, `--codex-model`, `--claude-effort` and `--codex-effort` checked
 * against it (D11): a usage error naming the values allowed. Codex's list is fetched only when the task uses Codex (D3).
 */
export async function checkGraphSettings(graph: GraphArgs, source: CatalogSource): Promise<ModelCatalog> {
  const catalog = await catalogFor(source, graph.vendors);
  const problem = defaultsProblem(catalog, graph.models, graph.efforts ?? {}, (v, what) => `--${v}-${what}`);
  if (problem) throw new UsageError(problem);
  return catalog;
}

/**
 * `trellis run --mode graph`: runs the task headless with the real CLIs, prints `[<node key>] <event>` and
 * `[trellis] <notice>` lines on stderr, writes the metrics JSON and returns the exit code (3: done, not merged).
 * A model or effort the catalog does not offer is a usage error before the task starts.
 */
export async function runGraph(input: {
  db: Db; args: RunArgs; graph: GraphArgs; dataDir: string; title: string; text: string; signal: AbortSignal;
  /** Internal (tests): the catalog; a new one (Codex's list fetched from `codex app-server`) when left out. */
  catalog?: CatalogSource;
}): Promise<number> {
  const { db, args, graph, dataDir } = input;
  const masterVendor = graph.master ?? defaultMasterVendor(db, graph.vendors);
  if (!graph.vendors.includes(masterVendor)) throw new UsageError(`--vendors must include the master vendor (${masterVendor})`);
  const catalog = await checkGraphSettings(graph, input.catalog ?? createModelCatalog());
  const say = (line: string): void => { process.stderr.write(`${line}\n`); };
  const keys = new Map<string, string>();
  const keyOf = (nodeId: string): string => {
    let key = keys.get(nodeId);
    if (key === undefined) {
      key = getNode(db, nodeId)?.key ?? nodeId.slice(0, 8);
      keys.set(nodeId, key);
    }
    return key;
  };
  const onEvent = (nodeId: string, e: AgentEvent): void => say(`[${keyOf(nodeId)}] ${summarize(e)}`);
  const startedAt = Date.now();
  // The run closes every node's session before it returns, however it ends (also on Ctrl+C, the signal).
  const drafter = createCliDrafter({ model: graph.memoryModel ?? DEFAULT_DRAFTER_MODEL, scratchDir: path.join(dataDir, 'memory', 'scratch') });
  const result = await runGraphTask({
    db, repoPath: args.repo, dataDir, taskTitle: input.title, taskText: input.text,
    masterVendor, vendors: graph.vendors, models: graph.models, efforts: graph.efforts ?? {}, catalog,
    autonomy: args.autonomy, review: graph.review,
    exec: graph.sessions === 'per-turn' ? createCliExecutor({ db, onEvent }) : createSessionExecutor({ db, onEvent }),
    startTools: startToolServer, human: headlessHuman(),
    limits: { ...DEFAULT_LIMITS, maxParallel: graph.maxParallel, gateFixMax: graph.gateFixMax, maxDepth: graph.maxDepth ?? DEFAULT_LIMITS.maxDepth },
    turnTimeoutMs: args.timeoutMin * 60_000, taskTimeoutMs: graph.taskTimeoutMin * 60_000,
    signal: input.signal, onNotice: (text) => say(`[trellis] ${text}`), drafter,
  });
  const metrics = computeGraphMetrics(db, result, startedAt, Date.now());
  say(`[trellis] task ${result.status}${result.error ? `: ${result.error}` : ''}`);
  if (result.keptWorktrees) say(`[trellis] worktrees kept in ${taskWorktreeRoot(dataDir, result.taskId)}`);
  writeMetrics(metrics, args.out);
  return graphExitCode(result);
}

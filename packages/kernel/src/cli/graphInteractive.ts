import { computeGraphMetrics } from '../graph/metrics.js';
import { taskWorktreeRoot } from '../graph/workspace.js';
import type { GraphArgs, RunArgs } from './args.js';
import { checkGraphSettings } from './graphRun.js';
import { graphExitCode, writeMetrics } from './output.js';
import { resolveMasterVendor } from '../roles/master.js';
import { checkWebRoot, webRootFor, withService, type ServeInput, type ServiceOptions } from './serve.js';

/** How long the service stays up after the task ends, so the page can show the result. */
export const LINGER_MS = 10_000;

export interface InteractiveInput {
  args: RunArgs; graph: GraphArgs; dataDir: string; title: string; text: string; signal: AbortSignal;
  webRoot?: string; print?: (line: string) => void; printErr?: (line: string) => void;
  /** Internal (tests): the wait after the task ends. */
  lingerMs?: number;
  /** Internal (tests): replaces the task runner, e.g. to give it a scripted turn executor. */
  createRunner?: ServeInput['createRunner'];
  /** Internal (tests): the service's catalog, instead of a new one that fetches Codex's list from `codex app-server`. */
  catalog?: ServiceOptions['catalog'];
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal.aborted) { resolve(); return; }
  const done = (): void => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener('abort', done, { once: true });
});

/**
 * `trellis run --mode graph` without `--no-human`: the same web service as `trellis serve`, with the task made from
 * the `--task` file. Prints the access link and the kernel's `[trellis] <notice>` lines, waits for the task to end,
 * stays up `lingerMs` longer and returns the headless graph mode's exit code (0 / 1 / 3 / 130). Ctrl+C (the signal)
 * cancels the task.
 */
export async function runGraphInteractive(input: InteractiveInput): Promise<number> {
  const { args, graph, signal } = input;
  const print = input.print ?? ((l: string) => { process.stdout.write(`${l}\n`); });
  const printErr = input.printErr ?? ((l: string) => { process.stderr.write(`${l}\n`); });
  const webRoot = input.webRoot ?? webRootFor();
  if (!checkWebRoot(webRoot, printErr)) return 1;

  return withService({
    repo: args.repo, dataDir: input.dataDir, webRoot, printErr,
    turnTimeoutMs: args.timeoutMin * 60_000, taskTimeoutMs: graph.taskTimeoutMin * 60_000, sessions: graph.sessions,
    onNotice: (text) => printErr(`[trellis] ${text}`), // as in the headless graph mode; the page shows them too
    ...(input.createRunner ? { createRunner: input.createRunner } : {}),
    ...(input.catalog ? { catalog: input.catalog } : {}),
  }, async ({ runner, db, dataDir, link, catalog }) => {
    // The flags are checked as a usage error before anything is shown; the runner checks the request again (400).
    resolveMasterVendor(db, graph);
    await checkGraphSettings(graph, catalog);
    print(`Trellis is running at ${link}`);
    const startedAt = Date.now();
    const { taskId } = await runner.start({
      title: input.title, text: input.text, ...(graph.master ? { masterVendor: graph.master } : {}), vendors: graph.vendors, models: graph.models,
      ...(graph.efforts ? { efforts: graph.efforts } : {}),
      autonomy: args.autonomy, maxParallel: graph.maxParallel, gateFixMax: graph.gateFixMax, review: graph.review,
      ...(graph.maxDepth === undefined ? {} : { maxDepth: graph.maxDepth }),
    });
    const onAbort = (): void => { runner.cancel(taskId); };
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    const finished = runner.finished(taskId);
    if (!finished) throw new Error('the task ended before it could be followed');
    let result;
    try { result = await finished; } finally { signal.removeEventListener('abort', onAbort); }
    const metrics = computeGraphMetrics(db, result, startedAt, Date.now());
    printErr(`[trellis] task ${result.status}${result.error ? `: ${result.error}` : ''}`);
    if (result.keptWorktrees) printErr(`[trellis] worktrees kept in ${taskWorktreeRoot(dataDir, result.taskId)}`);
    writeMetrics(metrics, args.out);
    await sleep(input.lingerMs ?? LINGER_MS, signal);
    return graphExitCode(result);
  });
}

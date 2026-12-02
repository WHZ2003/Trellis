import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { assertRepoDir, UsageError } from './args.js';
import { projectDataDir } from './dataDir.js';

export interface ServeArgs { repo: string; port?: number; dataDir?: string }

export function parseServeArgs(argv: string[]): ServeArgs {
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({
      args: argv, strict: true, allowPositionals: false,
      options: { repo: { type: 'string' }, port: { type: 'string' }, 'data-dir': { type: 'string' } },
    }).values;
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
  const args: ServeArgs = { repo: typeof values.repo === 'string' ? values.repo : '.' };
  if (typeof values.port === 'string') {
    const n = Number(values.port);
    if (values.port.trim() === '' || !Number.isInteger(n) || n < 0 || n > 65535) throw new UsageError('port must be an integer from 0 to 65535');
    args.port = n;
  }
  if (typeof values['data-dir'] === 'string') args.dataDir = values['data-dir'];
  return args;
}

/**
 * The built web app: `packages/web/dist` next to this package. The same relative path holds when running from the
 * sources (src/cli), from a build (dist/cli) and from an installed copy (node_modules/@trellis/kernel/dist/cli, with
 * @trellis/web a sibling in node_modules/@trellis).
 */
export function webRootFor(moduleUrl: string = import.meta.url): string {
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), '../../../web/dist');
}

export interface ServeInput {
  argv: string[]; cwd: string; signal: AbortSignal;
  /** Where the built web app is; the default is found from this package's location (tests point it at a temp dir). */
  webRoot?: string;
  print?: (line: string) => void; printErr?: (line: string) => void;
  /** Internal (tests): replaces the task runner, to make shutdown fail on purpose. */
  createRunner?: typeof import('../server/taskRunner.js').createTaskRunner;
  /** Internal (tests): wraps the opened database, to observe that it is closed. */
  onDb?: (db: import('../store/db.js').Db) => void;
}

/**
 * `trellis serve`: the local web service for one repository. Resolves with the exit code once `signal` aborts (130)
 * or at once when the web app has not been built (1); the access link is printed once, on `print`.
 */
export async function runServe(input: ServeInput): Promise<number> {
  const print = input.print ?? ((l: string) => { process.stdout.write(`${l}\n`); });
  const printErr = input.printErr ?? ((l: string) => { process.stderr.write(`${l}\n`); });
  const args = parseServeArgs(input.argv);
  const repo = path.resolve(input.cwd, args.repo);
  assertRepoDir(repo);
  const webRoot = input.webRoot ?? webRootFor();
  if (!fs.existsSync(path.join(webRoot, 'index.html'))) {
    printErr(`the web app is not built (missing ${path.join(webRoot, 'index.html')}): run npm run build first`);
    return 1;
  }
  const dataDir = args.dataDir !== undefined ? path.resolve(input.cwd, args.dataDir) : projectDataDir(repo);

  // Lazy: `doctor` must work even if the better-sqlite3 native module does not load.
  const { openDb } = await import('../store/db.js');
  const { createTaskRunner } = await import('../server/taskRunner.js');
  const { startHttpServer } = await import('../server/http.js');
  const db = openDb(path.join(dataDir, 'trellis.db'));
  input.onDb?.(db);
  const runner = (input.createRunner ?? createTaskRunner)({ db, repoPath: repo, dataDir });
  let server: Awaited<ReturnType<typeof startHttpServer>> | undefined;
  let bodyError: unknown;
  try {
    server = await startHttpServer({ db, repoPath: repo, webRoot, runner, ...(args.port !== undefined ? { port: args.port } : {}) });
    print(`Trellis is running at ${server.url}/?t=${server.token}`);
    if (!input.signal.aborted) {
      await new Promise<void>((resolve) => { input.signal.addEventListener('abort', () => resolve(), { once: true }); });
    }
  } catch (e) { bodyError = e; }

  // Every cleanup step runs even when an earlier one fails; the first failure is reported.
  const failures: unknown[] = [];
  for (const step of [() => runner.closeAll(), () => server?.close(), () => db.close()]) {
    try { await step(); } catch (e) { failures.push(e); }
  }
  for (const f of failures) printErr(`error while shutting down: ${f instanceof Error ? f.message : String(f)}`);
  if (bodyError !== undefined) throw bodyError;
  // Ctrl+C ended the run, so 130 stands even when shutting down went wrong (the failure is on stderr).
  return 130;
}

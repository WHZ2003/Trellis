import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { assertRepoDir, parseMemoryModelFlag, parseSessions, UsageError, type SessionsMode } from './args.js';
import type { DrafterModel } from '../memory/drafter.js';
import { projectDataDir } from './dataDir.js';

export interface ServeArgs { repo: string; port?: number; dataDir?: string; sessions: SessionsMode; memoryModel?: DrafterModel }

export function parseServeArgs(argv: string[]): ServeArgs {
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({
      args: argv, strict: true, allowPositionals: false,
      options: { repo: { type: 'string' }, port: { type: 'string' }, 'data-dir': { type: 'string' }, sessions: { type: 'string' }, 'memory-model': { type: 'string' } },
    }).values;
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
  const args: ServeArgs = {
    repo: typeof values.repo === 'string' ? values.repo : '.',
    sessions: parseSessions(typeof values.sessions === 'string' ? values.sessions : undefined),
  };
  const memoryModel = parseMemoryModelFlag(typeof values['memory-model'] === 'string' ? values['memory-model'] : undefined);
  if (memoryModel) args.memoryModel = memoryModel;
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

export interface Service {
  runner: ReturnType<typeof import('../server/taskRunner.js').createTaskRunner>;
  db: import('../store/db.js').Db; repo: string; dataDir: string;
  /** The service's one catalog, shared by the task runner and `GET /api/models`. */
  catalog: import('../models/catalog.js').CatalogSource;
  /** The access link, with the token. */
  link: string;
}
export interface ServiceOptions {
  repo: string; dataDir: string; webRoot: string; port?: number | undefined;
  /** Per-turn and whole-task timeouts handed to the task runner. */
  turnTimeoutMs?: number; taskTimeoutMs?: number;
  /** How the task runner runs the nodes' CLIs (default persistent sessions, D1). */
  sessions?: SessionsMode;
  /** The model that drafts correction cards (default claude:haiku). */
  memoryModel?: DrafterModel;
  /** Also hears the kernel's notices (the runner stores them on the task's master node in any case). */
  onNotice?: (text: string) => void;
  createRunner?: ServeInput['createRunner']; onDb?: ServeInput['onDb']; printErr: (line: string) => void;
  /** Internal (tests): the catalog, instead of a new one that fetches Codex's list from `codex app-server`. */
  catalog?: import('../models/catalog.js').CatalogSource;
}

/**
 * Starts the web service for one repository, runs `body` with it and always shuts it down afterwards (runner, server,
 * database; every step runs even when an earlier one fails, the failures go to `printErr`). The body's exit code is
 * returned; an error thrown by the body is rethrown after the shutdown.
 */
export async function withService(opts: ServiceOptions, body: (svc: Service) => Promise<number>): Promise<number> {
  // Lazy: `doctor` must work even if the better-sqlite3 native module does not load.
  const { openDb } = await import('../store/db.js');
  const { createTaskRunner } = await import('../server/taskRunner.js');
  const { startHttpServer } = await import('../server/http.js');
  const { createCardService } = await import('../memory/cards.js');
  const { createModelCatalog } = await import('../models/catalog.js');
  const { createCliDrafter, DEFAULT_DRAFTER_MODEL } = await import('../memory/drafter.js');
  const db = openDb(path.join(opts.dataDir, 'trellis.db'));
  opts.onDb?.(db);
  const drafter = createCliDrafter({ model: opts.memoryModel ?? DEFAULT_DRAFTER_MODEL, scratchDir: path.join(opts.dataDir, 'memory', 'scratch') });
  const catalog = opts.catalog ?? createModelCatalog();
  const cards = createCardService({ db, repoPath: opts.repo, drafter });
  const runner = (opts.createRunner ?? createTaskRunner)({
    db, repoPath: opts.repo, dataDir: opts.dataDir, drafter, cards, catalog,
    ...(opts.turnTimeoutMs !== undefined ? { turnTimeoutMs: opts.turnTimeoutMs } : {}),
    ...(opts.taskTimeoutMs !== undefined ? { taskTimeoutMs: opts.taskTimeoutMs } : {}),
    ...(opts.sessions !== undefined ? { sessions: opts.sessions } : {}),
    ...(opts.onNotice ? { onNotice: opts.onNotice } : {}),
  });
  let server: Awaited<ReturnType<typeof startHttpServer>> | undefined;
  let bodyError: unknown;
  let code = 1;
  try {
    server = await startHttpServer({
      db, repoPath: opts.repo, webRoot: opts.webRoot, runner, cards, catalog, ...(opts.port !== undefined ? { port: opts.port } : {}),
    });
    code = await body({ runner, db, repo: opts.repo, dataDir: opts.dataDir, catalog, link: `${server.url}/?t=${server.token}` });
  } catch (e) { bodyError = e; }

  const failures: unknown[] = [];
  // The card drafts go first: a draft in flight is aborted rather than awaited, its card ends `interrupted`.
  for (const step of [() => cards.close(), () => runner.closeAll(), () => server?.close(), () => db.close()]) {
    try { await step(); } catch (e) { failures.push(e); }
  }
  for (const f of failures) opts.printErr(`error while shutting down: ${f instanceof Error ? f.message : String(f)}`);
  if (bodyError !== undefined) throw bodyError;
  return code;
}

/** The built web app's index.html must exist; otherwise says so on `printErr` and returns false. */
export function checkWebRoot(webRoot: string, printErr: (line: string) => void): boolean {
  if (fs.existsSync(path.join(webRoot, 'index.html'))) return true;
  printErr(`the web app is not built (missing ${path.join(webRoot, 'index.html')}): run npm run build first`);
  return false;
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
  if (!checkWebRoot(webRoot, printErr)) return 1;
  const dataDir = args.dataDir !== undefined ? path.resolve(input.cwd, args.dataDir) : projectDataDir(repo);
  return withService({
    repo, dataDir, webRoot, port: args.port, printErr, sessions: args.sessions,
    ...(args.memoryModel ? { memoryModel: args.memoryModel } : {}),
    ...(input.createRunner ? { createRunner: input.createRunner } : {}), ...(input.onDb ? { onDb: input.onDb } : {}),
  }, async (svc) => {
    print(`Trellis is running at ${svc.link}`);
    if (!input.signal.aborted) {
      await new Promise<void>((resolve) => { input.signal.addEventListener('abort', () => resolve(), { once: true }); });
    }
    // Ctrl+C ended the run, so 130 stands even when shutting down went wrong (the failure is on stderr).
    return 130;
  });
}

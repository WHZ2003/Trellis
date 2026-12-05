import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { Autonomy, RunMode, Vendor } from '../core/types.js';
import { parseMemoryModel, type DrafterModel } from '../memory/drafter.js';

export class UsageError extends Error {
  constructor(message: string) { super(message); this.name = 'UsageError'; }
}

/**
 * How graph nodes run their CLI (D1): `persistent` keeps one long-lived session per node (the default), `per-turn`
 * starts one process per turn as Plan 3 did.
 */
export type SessionsMode = 'persistent' | 'per-turn';
const SESSIONS_MODES: readonly SessionsMode[] = ['persistent', 'per-turn'];

/** The `--sessions` value (`trellis run --mode graph`, `trellis serve`); `persistent` when it is left out. */
export function parseSessions(raw: string | undefined): SessionsMode {
  if (raw === undefined) return 'persistent';
  if (!(SESSIONS_MODES as readonly string[]).includes(raw)) throw new UsageError(`sessions must be one of ${SESSIONS_MODES.join(', ')}`);
  return raw as SessionsMode;
}

/** The `--memory-model` value (`<vendor>[:<model>]`); undefined when it is left out (the default drafter model applies). */
export function parseMemoryModelFlag(raw: string | undefined): DrafterModel | undefined {
  if (raw === undefined) return undefined;
  try { return parseMemoryModel(raw); } catch (e) { throw new UsageError(`--memory-model: ${e instanceof Error ? e.message : String(e)}`); }
}

/**
 * Graph-mode settings; `RunArgs.timeoutMin` is then the timeout of each single turn. `models` and `efforts` are only
 * checked for their vendor here; the catalog check comes before the task starts (`checkGraphSettings`).
 */
export interface GraphArgs {
  /** `--master`; left out: the 主控 card's route vendor when the task uses it, else claude (settled when the task starts). */
  master?: Vendor; vendors: Vendor[]; models: Partial<Record<Vendor, string>>;
  /** `--claude-effort` / `--codex-effort`; left out when neither is given. */
  efforts?: Partial<Record<Vendor, string>>;
  maxParallel: number; gateFixMax: number; taskTimeoutMin: number; sessions: SessionsMode;
  /** Cross-vendor review of the nodes that write code (§10); false with `--no-review`. */
  review: boolean;
  /** Which model drafts correction cards and curates memory; left out: the default (claude:haiku). */
  memoryModel?: DrafterModel;
  /** How many levels of nodes the plan may have (1–3, `--max-depth`); left out: the default, 1 (§7.8). */
  maxDepth?: number }

export interface RunArgs { task: string; repo: string; mode: RunMode; model?: string; autonomy: Exclude<Autonomy, 'read'>;
  configDir?: string; timeoutMin: number; dataDir?: string; out?: string; graph?: GraphArgs;
  /** Graph mode only: no web service, every approval is automatic (`auto_approval`). */
  noHuman?: boolean }

export const USAGE = `Usage:
  trellis run --task <file> --repo <dir> --mode single-claude|single-codex
                  [--model M] [--autonomy edits|full] [--config-dir D]
                  [--timeout-min N] [--data-dir D] [--out <file>] [--no-human]
  trellis run --task <file> --repo <dir> --mode graph [--no-human] [--no-review]
                  [--master claude|codex] [--vendors claude,codex] [--claude-model M] [--codex-model M]
                  [--claude-effort E] [--codex-effort E]
                  [--max-parallel 1-8] [--gate-fix-max 0-5] [--task-timeout-min N] [--timeout-min N (per turn)]
                  [--autonomy edits|full] [--data-dir D] [--out <file>] [--sessions persistent|per-turn]
                  [--memory-model claude|codex|<vendor>:<model>] [--max-depth 1-3]
                  (without --no-human: starts the web service, prints its link and waits for you to approve there)
  trellis serve [--repo <dir>] [--port <n>] [--data-dir <dir>] [--sessions persistent|per-turn]
                  [--memory-model claude|codex|<vendor>:<model>]
                  (the web UI; starts no task by itself)
  --sessions: persistent (default) keeps one CLI session per graph node; per-turn starts a CLI process per turn
  --master: the master's vendor (default: the orchestrator role's route vendor when the task uses it, else claude)
  --no-review: no cross-vendor review of the nodes that write code (it is on by default in graph mode)
  --max-depth: levels of nodes below the master (default 1); with 2 or 3, a node the plan marks may split its part further
  trellis doctor

Exit codes (trellis run):
  0 done (merged)
  1 failed
  2 usage error
  3 done but not merged into the target (branches kept); graph mode only
  130 canceled (also the exit code of trellis serve after Ctrl+C)`;

/** setTimeout's maximum delay is 2^31-1 ms. */
const MAX_TIMEOUT_MIN = 35791;
const MODES: readonly RunMode[] = ['single-claude', 'single-codex', 'graph'];
export const VENDORS: readonly Vendor[] = ['claude', 'codex'];
const GRAPH_FLAGS = ['master', 'vendors', 'claude-model', 'codex-model', 'claude-effort', 'codex-effort', 'max-parallel', 'gate-fix-max',
  'task-timeout-min', 'sessions', 'memory-model', 'max-depth'] as const;

type Values = Record<string, string | boolean | undefined>;
const str = (values: Values, name: string): string | undefined => {
  const v = values[name];
  return typeof v === 'string' ? v : undefined;
};
export const isVendor = (v: string): v is Vendor => (VENDORS as readonly string[]).includes(v);

function intFlag(values: Values, name: string, min: number, max: number, dflt: number): number {
  const raw = str(values, name);
  if (raw === undefined) return dflt;
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isInteger(n) || n < min || n > max) {
    throw new UsageError(`${name} must be an integer from ${min} to ${max}`);
  }
  return n;
}

export function parseRunArgs(argv: string[]): RunArgs {
  let values: Values;
  try {
    values = parseArgs({
      args: argv, strict: true, allowPositionals: false,
      options: {
        task: { type: 'string' }, repo: { type: 'string' }, mode: { type: 'string' }, model: { type: 'string' },
        autonomy: { type: 'string' }, 'config-dir': { type: 'string' }, 'timeout-min': { type: 'string' },
        'data-dir': { type: 'string' }, out: { type: 'string' }, 'no-human': { type: 'boolean' }, 'no-review': { type: 'boolean' },
        ...Object.fromEntries(GRAPH_FLAGS.map((f) => [f, { type: 'string' as const }])),
      },
    }).values;
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
  const task = str(values, 'task');
  if (!task) throw new UsageError('--task is required');
  const repo = str(values, 'repo');
  if (!repo) throw new UsageError('--repo is required');
  const mode = str(values, 'mode');
  if (!mode) throw new UsageError('--mode is required');
  if (!(MODES as readonly string[]).includes(mode)) throw new UsageError(`mode must be one of ${MODES.join(', ')}`);
  const autonomy = str(values, 'autonomy') ?? 'edits';
  if (autonomy !== 'edits' && autonomy !== 'full') throw new UsageError('autonomy must be one of edits, full');
  let timeoutMin = 120;
  const t = str(values, 'timeout-min');
  if (t !== undefined) {
    timeoutMin = Number(t);
    if (t.trim() === '' || !Number.isFinite(timeoutMin) || timeoutMin <= 0) throw new UsageError('timeout-min must be a positive number');
    if (timeoutMin > MAX_TIMEOUT_MIN) throw new UsageError(`timeout-min must be at most ${MAX_TIMEOUT_MIN}`);
  }
  const args: RunArgs = { task, repo, mode: mode as RunMode, autonomy, timeoutMin };
  const model = str(values, 'model'); if (model !== undefined) args.model = model;
  const configDir = str(values, 'config-dir'); if (configDir !== undefined) args.configDir = configDir;
  const dataDir = str(values, 'data-dir'); if (dataDir !== undefined) args.dataDir = dataDir;
  const out = str(values, 'out'); if (out !== undefined) args.out = out;
  // 'no-human' is a no-op in single modes: they never wait for a human.
  if (mode === 'graph') { args.graph = parseGraphArgs(values); args.noHuman = values['no-human'] === true; }
  else {
    const misplaced = [...GRAPH_FLAGS, 'no-review'].find((f) => values[f] !== undefined);
    if (misplaced !== undefined) throw new UsageError(`--${misplaced} is only for --mode graph`);
  }
  return args;
}

function parseGraphArgs(values: Values): GraphArgs {
  if (values['model'] !== undefined) {
    throw new UsageError('--model is not used in graph mode; use --claude-model or --codex-model');
  }
  if (values['config-dir'] !== undefined) {
    throw new UsageError('--config-dir is not available in graph mode; per-vendor config directories arrive with accounts support');
  }
  const rawMaster = str(values, 'master');
  if (rawMaster !== undefined && !isVendor(rawMaster)) throw new UsageError(`master must be one of ${VENDORS.join(', ')}`);
  const master = rawMaster as Vendor | undefined;
  let vendors: Vendor[] = [...VENDORS];
  const rawVendors = str(values, 'vendors');
  if (rawVendors !== undefined) {
    const list = rawVendors.split(',').map((v) => v.trim());
    if (!list.every(isVendor)) throw new UsageError(`vendors must be a comma-separated list of ${VENDORS.join(', ')}`);
    vendors = [...new Set(list)];
  }
  if (master !== undefined && !vendors.includes(master)) throw new UsageError(`--vendors must include the master vendor (${master})`);
  const perVendor = (what: 'model' | 'effort'): Partial<Record<Vendor, string>> => {
    const out: Partial<Record<Vendor, string>> = {};
    for (const v of VENDORS) {
      const m = str(values, `${v}-${what}`);
      if (m === undefined) continue;
      if (!vendors.includes(v)) throw new UsageError(`--${v}-${what} needs ${v} in --vendors`);
      out[v] = m;
    }
    return out;
  };
  const models = perVendor('model');
  const efforts = perVendor('effort');
  const maxParallel = intFlag(values, 'max-parallel', 1, 8, 2);
  const gateFixMax = intFlag(values, 'gate-fix-max', 0, 5, 2);
  let taskTimeoutMin = 480;
  const tt = str(values, 'task-timeout-min');
  if (tt !== undefined) {
    taskTimeoutMin = Number(tt);
    if (tt.trim() === '' || !Number.isFinite(taskTimeoutMin) || taskTimeoutMin < 1 || taskTimeoutMin > MAX_TIMEOUT_MIN) {
      throw new UsageError(`task-timeout-min must be a number from 1 to ${MAX_TIMEOUT_MIN}`);
    }
  }
  const memoryModel = parseMemoryModelFlag(str(values, 'memory-model'));
  const maxDepth = str(values, 'max-depth') === undefined ? undefined : intFlag(values, 'max-depth', 1, 3, 1);
  return { ...(master !== undefined ? { master } : {}), vendors, models, ...(Object.keys(efforts).length > 0 ? { efforts } : {}), maxParallel, gateFixMax, taskTimeoutMin,
    sessions: parseSessions(str(values, 'sessions')), review: values['no-review'] !== true, ...(memoryModel ? { memoryModel } : {}),
    ...(maxDepth === undefined ? {} : { maxDepth }) };
}

/** Resolves every path argument against cwd so no relative path leaks into a child process or the DB. */
export function resolveRunPaths(args: RunArgs, cwd: string): RunArgs {
  const r: RunArgs = { ...args, task: path.resolve(cwd, args.task), repo: path.resolve(cwd, args.repo) };
  if (args.configDir !== undefined) r.configDir = path.resolve(cwd, args.configDir);
  if (args.dataDir !== undefined) r.dataDir = path.resolve(cwd, args.dataDir);
  if (args.out !== undefined) r.out = path.resolve(cwd, args.out);
  return r;
}

/** A missing repository would otherwise surface as a confusing `spawn git ENOENT` (git cannot start in it). */
export function assertRepoDir(repo: string): void {
  let isDir = false;
  try { isDir = fs.statSync(repo).isDirectory(); } catch { /* missing or unreadable */ }
  if (!isDir) throw new UsageError(`repo directory not found: ${repo}`);
}

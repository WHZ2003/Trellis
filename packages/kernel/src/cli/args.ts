import path from 'node:path';
import { parseArgs } from 'node:util';
import type { Autonomy, RunMode } from '../core/types.js';

export class UsageError extends Error {
  constructor(message: string) { super(message); this.name = 'UsageError'; }
}

export interface RunArgs { task: string; repo: string; mode: RunMode; model?: string; autonomy: Exclude<Autonomy, 'read'>;
  configDir?: string; timeoutMin: number; dataDir?: string; out?: string }

export const USAGE = `Usage:
  trellis run --task <file> --repo <dir> --mode single-claude|single-codex
                  [--model M] [--autonomy edits|full] [--config-dir D]
                  [--timeout-min N] [--data-dir D] [--out <file>] [--no-human]
  trellis doctor`;

/** setTimeout's maximum delay is 2^31-1 ms. */
const MAX_TIMEOUT_MIN = 35791;
const MODES: readonly RunMode[] = ['single-claude', 'single-codex'];

export function parseRunArgs(argv: string[]): RunArgs {
  let values: Record<string, string | undefined>;
  try {
    values = parseArgs({
      args: argv, strict: true, allowPositionals: false,
      options: {
        task: { type: 'string' }, repo: { type: 'string' }, mode: { type: 'string' }, model: { type: 'string' },
        autonomy: { type: 'string' }, 'config-dir': { type: 'string' }, 'timeout-min': { type: 'string' },
        'data-dir': { type: 'string' }, out: { type: 'string' }, 'no-human': { type: 'boolean' },
      },
    }).values as Record<string, string | undefined>; // 'no-human' is a boolean no-op: single modes never wait for a human
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
  const task = values['task'];
  if (!task) throw new UsageError('--task is required');
  const repo = values['repo'];
  if (!repo) throw new UsageError('--repo is required');
  const mode = values['mode'];
  if (!mode) throw new UsageError('--mode is required');
  if (!(MODES as readonly string[]).includes(mode)) throw new UsageError(`mode must be one of ${MODES.join(', ')}`);
  const autonomy = values['autonomy'] ?? 'edits';
  if (autonomy !== 'edits' && autonomy !== 'full') throw new UsageError('autonomy must be one of edits, full');
  let timeoutMin = 120;
  const t = values['timeout-min'];
  if (t !== undefined) {
    timeoutMin = Number(t);
    if (t.trim() === '' || !Number.isFinite(timeoutMin) || timeoutMin <= 0) throw new UsageError('timeout-min must be a positive number');
    if (timeoutMin > MAX_TIMEOUT_MIN) throw new UsageError(`timeout-min must be at most ${MAX_TIMEOUT_MIN}`);
  }
  const args: RunArgs = { task, repo, mode: mode as RunMode, autonomy, timeoutMin };
  const model = values['model']; if (model !== undefined) args.model = model;
  const configDir = values['config-dir']; if (configDir !== undefined) args.configDir = configDir;
  const dataDir = values['data-dir']; if (dataDir !== undefined) args.dataDir = dataDir;
  const out = values['out']; if (out !== undefined) args.out = out;
  return args;
}

/** Resolves every path argument against cwd so no relative path leaks into a child process or the DB. */
export function resolveRunPaths(args: RunArgs, cwd: string): RunArgs {
  const r: RunArgs = { ...args, task: path.resolve(cwd, args.task), repo: path.resolve(cwd, args.repo) };
  if (args.configDir !== undefined) r.configDir = path.resolve(cwd, args.configDir);
  if (args.dataDir !== undefined) r.dataDir = path.resolve(cwd, args.dataDir);
  if (args.out !== undefined) r.out = path.resolve(cwd, args.out);
  return r;
}

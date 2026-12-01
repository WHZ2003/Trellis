import { parseArgs } from 'node:util';
import type { Autonomy, RunMode } from '../core/types.js';

export class UsageError extends Error {
  constructor(message: string) { super(message); this.name = 'UsageError'; }
}

export interface RunArgs { task: string; repo: string; mode: RunMode; model?: string; autonomy: Autonomy;
  configDir?: string; timeoutMin: number; dataDir?: string; out?: string }

export const USAGE = `Usage:
  graph-agent run --task <file> --repo <dir> --mode single-claude|single-codex
                  [--model M] [--autonomy edits|full] [--config-dir D]
                  [--timeout-min N] [--data-dir D] [--out <file>]
  graph-agent doctor`;

const MODES: readonly RunMode[] = ['single-claude', 'single-codex'];

export function parseRunArgs(argv: string[]): RunArgs {
  let values: Record<string, string | undefined>;
  try {
    values = parseArgs({
      args: argv, strict: true, allowPositionals: false,
      options: {
        task: { type: 'string' }, repo: { type: 'string' }, mode: { type: 'string' }, model: { type: 'string' },
        autonomy: { type: 'string' }, 'config-dir': { type: 'string' }, 'timeout-min': { type: 'string' },
        'data-dir': { type: 'string' }, out: { type: 'string' },
      },
    }).values as Record<string, string | undefined>;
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
  }
  const args: RunArgs = { task, repo, mode: mode as RunMode, autonomy, timeoutMin };
  const model = values['model']; if (model !== undefined) args.model = model;
  const configDir = values['config-dir']; if (configDir !== undefined) args.configDir = configDir;
  const dataDir = values['data-dir']; if (dataDir !== undefined) args.dataDir = dataDir;
  const out = values['out']; if (out !== undefined) args.out = out;
  return args;
}

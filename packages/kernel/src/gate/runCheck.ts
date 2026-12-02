import { spawn } from 'node:child_process';
import treeKill from 'tree-kill';
import { buildChildEnv } from '../proc/childEnv.js';

/** If the pipes never close after we killed the tree, give up waiting after this long. */
const KILL_GRACE_MS = 5000;
/** After the process exits, how long to wait for remaining output before finishing anyway. */
const EXIT_DRAIN_MS = 2000;
const DEFAULT_TAIL_CHARS = 4000;

export interface CheckResult {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  canceled: boolean;
  durationMs: number;
  outputTail: string;
}

export interface RunCheckOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
  tailChars?: number;
}

/**
 * Runs one check command line through the platform shell inside `cwd`. Never rejects: spawn failures,
 * timeouts and cancellation are all reported in the result.
 */
export function runCheck(command: string, cwd: string, opts: RunCheckOptions): Promise<CheckResult> {
  const tailChars = opts.tailChars ?? DEFAULT_TAIL_CHARS;
  const startedAt = Date.now();
  return new Promise<CheckResult>((resolve) => {
    let settled = false;
    let exited = false;
    let timedOut = false;
    let canceled = false;
    let timer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let tail = Buffer.alloc(0);
    let spawnError = '';
    let child: ReturnType<typeof spawn> | undefined;

    const onAbort = () => {
      if (settled || exited || canceled || timedOut) return;
      canceled = true;
      kill();
    };

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      let text = tail.toString('utf8');
      if (spawnError) text = text ? `${text}\n${spawnError}` : spawnError;
      resolve({
        command,
        exitCode,
        timedOut,
        canceled,
        durationMs: Date.now() - startedAt,
        outputTail: text.length > tailChars ? text.slice(text.length - tailChars) : text,
      });
    };

    if (opts.signal?.aborted) {
      canceled = true;
      finish(null);
      return;
    }

    try {
      child = spawn(command, {
        cwd,
        shell: true,
        env: buildChildEnv(process.env, opts.env ?? {}, process.platform),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      spawnError = `failed to start: ${(err as Error)?.message ?? String(err)}`;
      finish(null);
      return;
    }

    const proc = child;
    const kill = () => {
      // Never signal a pid once the child has exited: it may have been reused by an unrelated process.
      const alive = proc.exitCode === null && proc.signalCode === null;
      if (alive && proc.pid !== undefined) {
        treeKill(proc.pid, 'SIGKILL', (err) => {
          if (!err) return;
          if (proc.exitCode === null && proc.signalCode === null) {
            try { proc.kill('SIGKILL'); } catch { /* already gone */ }
          }
        });
      }
      if (!graceTimer) graceTimer = setTimeout(() => finish(proc.exitCode), KILL_GRACE_MS);
    };

    timer = setTimeout(() => {
      if (settled || exited || canceled) return;
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    // Combined output: keep only a bounded byte tail (a char is at most 4 bytes of UTF-8).
    const maxBytes = tailChars * 4;
    const collect = (chunk: Buffer) => {
      tail = Buffer.concat([tail, chunk]);
      if (tail.length > maxBytes) tail = tail.subarray(tail.length - maxBytes);
    };
    proc.stdout?.on('data', collect);
    proc.stderr?.on('data', collect);
    proc.stdout?.on('error', () => undefined);
    proc.stderr?.on('error', () => undefined);

    proc.on('error', (err) => {
      spawnError = `failed to start: ${err.message}`;
      finish(null);
    });

    // 'exit' fires when the process itself is gone; 'close' also waits for the stdio pipes, which a surviving
    // descendant can hold open indefinitely. After 'exit' allow only a short drain window.
    proc.on('exit', (code) => {
      exited = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      graceTimer = setTimeout(() => finish(code), EXIT_DRAIN_MS);
    });
    proc.on('close', (code) => finish(code));
  });
}

import { spawn } from 'cross-spawn';
import treeKill from 'tree-kill';
import { buildChildEnv } from './childEnv.js';
import { createLineSplitter, spawnFailureText } from './lineReader.js';

const STDERR_TAIL_BYTES = 8 * 1024;
/** After the process exits, how long to wait for remaining stdout before finishing anyway. */
const EXIT_DRAIN_MS = 2000;
/** If the pipes never close after we killed the tree, give up waiting after this long. */
const KILL_GRACE_MS = 5000;
const DEFAULT_CLOSE_GRACE_MS = 5000;

export interface ProcSpec { file: string; args: string[]; env: Record<string, string | undefined> }
export interface ProcExit { code: number | null; stderrTail: string; spawnError?: string }
export interface SessionProcess {
  readonly pid: number | undefined;
  readonly alive: boolean;
  /** Writes one line (newline appended); returns false, without throwing, once the process exited or stdin closed. */
  writeLine(line: string): boolean;
  /** Closes stdin, waits up to graceMs (default 5000) for exit, otherwise kills the tree; idempotent. */
  close(graceMs?: number): Promise<ProcExit>;
  /** Kills the process tree now (never signals an already-exited pid). */
  kill(): void;
  readonly exited: Promise<ProcExit>;
}

export function startSessionProcess(
  spec: ProcSpec,
  opts: { cwd: string; onLine: (line: string) => void; killTree?: (pid: number, cb: (err?: Error) => void) => void },
): SessionProcess {
  let stderrTail = Buffer.alloc(0);
  let done = false;
  let procExited = false;
  let stdinClosed = false;
  let resolveExited!: (e: ProcExit) => void;
  const exited = new Promise<ProcExit>((r) => { resolveExited = r; });
  let child: ReturnType<typeof spawn> | undefined;
  let drainTimer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;

  const splitter = createLineSplitter((line) => {
    if (line.trim() === '') return;
    try { opts.onLine(line); } catch { /* a faulty consumer must not break the session */ }
  });

  const finish = (code: number | null, spawnError?: string) => {
    if (done) return;
    done = true;
    procExited = true;
    if (drainTimer) clearTimeout(drainTimer);
    if (killTimer) clearTimeout(killTimer);
    if (spawnError === undefined) splitter.end();
    child?.stdout?.destroy();
    child?.stderr?.destroy();
    const exit: ProcExit = { code, stderrTail: stderrTail.toString('utf8').trim() };
    if (spawnError !== undefined) exit.spawnError = spawnError;
    resolveExited(exit);
  };

  const isAlive = () => !done && !procExited && child !== undefined && child.exitCode === null && child.signalCode === null;

  const kill = () => {
    const proc = child;
    if (!proc) return;
    // Never signal a pid once the child has exited: it may have been reused by an unrelated process.
    if (isAlive() && proc.pid !== undefined) {
      killTree(proc.pid, (err) => {
        if (!err) return;
        if (proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill('SIGKILL'); } catch { /* already gone */ }
        }
      });
    }
    if (!killTimer && !done) killTimer = setTimeout(() => finish(proc.exitCode), KILL_GRACE_MS);
  };
  const killTree = opts.killTree ?? ((pid: number, cb: (err?: Error) => void) => treeKill(pid, 'SIGKILL', cb));

  try {
    child = spawn(spec.file, spec.args, {
      cwd: opts.cwd,
      env: buildChildEnv(process.env, spec.env),
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    finish(null, spawnFailureText(spec.file, opts.cwd, err));
  }

  const proc = child;
  if (proc) {
    proc.stdout?.on('data', (chunk: Buffer) => splitter.write(chunk));
    proc.stdout?.on('error', () => undefined);
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = Buffer.concat([stderrTail, chunk]);
      if (stderrTail.length > STDERR_TAIL_BYTES) stderrTail = stderrTail.subarray(stderrTail.length - STDERR_TAIL_BYTES);
    });
    proc.stderr?.on('error', () => undefined);
    proc.stdin?.on('error', () => undefined);

    proc.on('error', (err) => finish(null, spawnFailureText(spec.file, opts.cwd, err)));
    // 'exit' fires when the process itself is gone; 'close' also waits for stdio pipes, which a surviving
    // descendant can hold open. So after 'exit' allow only a short drain window for remaining stdout.
    proc.on('exit', (code) => {
      procExited = true;
      if (killTimer) clearTimeout(killTimer);
      drainTimer = setTimeout(() => finish(code), EXIT_DRAIN_MS);
    });
    proc.on('close', (code) => finish(code));
  }

  let closing: Promise<ProcExit> | undefined;
  return {
    get pid() { return proc?.pid; },
    get alive() { return isAlive(); },
    writeLine(line: string): boolean {
      const stdin = proc?.stdin;
      if (!isAlive() || stdinClosed || !stdin || stdin.destroyed || !stdin.writable) return false;
      try { stdin.write(line + '\n'); return true; } catch { return false; }
    },
    close(graceMs = DEFAULT_CLOSE_GRACE_MS): Promise<ProcExit> {
      if (closing) return closing;
      if (done || !proc) return (closing = exited);
      if (!stdinClosed) {
        stdinClosed = true;
        try { proc.stdin?.end(); } catch { /* already closed */ }
      }
      const timer = setTimeout(kill, graceMs);
      closing = exited.finally(() => clearTimeout(timer));
      return closing;
    },
    kill,
    exited,
  };
}

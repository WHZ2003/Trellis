import { spawn } from 'cross-spawn';
import treeKill from 'tree-kill';
import { StringDecoder } from 'node:string_decoder';
import type { AgentEvent, CommandSpec, TurnOutcome } from '../core/types.js';

const STDERR_TAIL_BYTES = 8 * 1024;
/** If the pipes never close after we killed the tree, give up waiting after this long. */
const KILL_GRACE_MS = 5000;

export interface RunTurnOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onEvent: (e: AgentEvent) => void;
}

function mergeEnv(extra: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

export function runTurn(
  spec: CommandSpec,
  parseLine: (line: string) => AgentEvent[],
  opts: RunTurnOptions,
): Promise<TurnOutcome> {
  return new Promise<TurnOutcome>((resolve) => {
    let settled = false;
    let timedOut = false;
    let canceled = false;
    let timer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let sessionId: string | undefined;
    let lastAssistantText: string | undefined;
    let lastCompleted: Extract<AgentEvent, { kind: 'turn_completed' }> | undefined;
    let stderrTail = Buffer.alloc(0);

    const onAbort = () => {
      if (settled || canceled || timedOut) return;
      canceled = true;
      kill();
    };

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      opts.signal?.removeEventListener('abort', onAbort);
    };

    const finish = (outcome: TurnOutcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const emit = (e: AgentEvent) => {
      if (e.kind === 'session_started') sessionId = e.sessionId;
      else if (e.kind === 'assistant_text') lastAssistantText = e.text;
      else if (e.kind === 'turn_completed') lastCompleted = e;
      try {
        opts.onEvent(e);
      } catch {
        // a faulty consumer must not break the run
      }
    };

    const handleLine = (raw: string) => {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (line.trim() === '') return;
      let events: AgentEvent[];
      try {
        events = parseLine(line);
      } catch {
        emit({ kind: 'raw_unparsed', line });
        return;
      }
      for (const e of events) emit(e);
    };

    const buildOutcome = (exitCode: number | null): TurnOutcome => {
      const ok = exitCode === 0 && lastCompleted?.ok === true && !timedOut && !canceled;
      const outcome: TurnOutcome = { ok, exitCode, timedOut, canceled };
      if (sessionId !== undefined) outcome.sessionId = sessionId;
      const finalText = lastCompleted?.resultText ?? lastAssistantText;
      if (finalText !== undefined) outcome.finalText = finalText;
      if (!ok) {
        const tail = stderrTail.toString('utf8').trim();
        if (timedOut) outcome.error = `timed out after ${opts.timeoutMs}ms`;
        else if (canceled) outcome.error = 'canceled';
        else if (lastCompleted?.error) outcome.error = lastCompleted.error;
        else if (tail) outcome.error = tail;
        else outcome.error = `exited with code ${exitCode}`;
      }
      return outcome;
    };

    if (opts.signal?.aborted) {
      finish({ ok: false, error: 'canceled', exitCode: null, timedOut: false, canceled: true });
      return;
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spec.file, spec.args, {
        cwd: opts.cwd,
        env: mergeEnv(spec.env),
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish(spawnFailure(spec, err));
      return;
    }

    const kill = () => {
      if (child.pid !== undefined) treeKill(child.pid, 'SIGKILL', () => undefined);
      if (!graceTimer) {
        graceTimer = setTimeout(() => finish(buildOutcome(child.exitCode)), KILL_GRACE_MS);
      }
    };

    timer = setTimeout(() => {
      if (settled || canceled) return;
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    // stdout: split into lines, tolerating CRLF, multi-byte characters and lines split across chunks.
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        handleLine(line);
      }
    });
    child.stdout?.on('error', () => undefined);

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = Buffer.concat([stderrTail, chunk]);
      if (stderrTail.length > STDERR_TAIL_BYTES) stderrTail = stderrTail.subarray(stderrTail.length - STDERR_TAIL_BYTES);
    });
    child.stderr?.on('error', () => undefined);

    // stdin: end(data) handles backpressure internally; EPIPE just means the child exited early.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(spec.stdin);

    child.on('error', (err) => {
      finish(spawnFailure(spec, err));
    });

    child.on('close', (code) => {
      buffer += decoder.end();
      if (buffer.length > 0) {
        const rest = buffer;
        buffer = '';
        handleLine(rest);
      }
      finish(buildOutcome(code));
    });
  });
}

function spawnFailure(spec: CommandSpec, err: unknown): TurnOutcome {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const error = code === 'ENOENT' ? `CLI not found: ${spec.file}` : `failed to start ${spec.file}: ${(err as Error)?.message ?? String(err)}`;
  return { ok: false, error, exitCode: null, timedOut: false, canceled: false };
}

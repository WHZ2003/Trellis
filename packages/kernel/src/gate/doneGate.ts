import { runCheck, type CheckResult } from './runCheck.js';

export type { CheckResult };

export interface GateResult {
  kind: 'commands' | 'none';
  passed: boolean;
  checks: CheckResult[];
}

/** Every check runs as in CI, and Python checks write no bytecode (`__pycache__`) into the worktree. */
export const GATE_ENV: Readonly<Record<string, string>> = { CI: '1', PYTHONDONTWRITEBYTECODE: '1' };

/** Runs the node's check commands in order inside `cwd`; stops at the first failure. */
export async function runGate(
  commands: string[],
  cwd: string,
  opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<GateResult> {
  if (commands.length === 0) return { kind: 'none', passed: true, checks: [] };
  const checks: CheckResult[] = [];
  let passed = true;
  for (const command of commands) {
    const runOpts: Parameters<typeof runCheck>[2] = { timeoutMs: opts.timeoutMs, env: GATE_ENV };
    if (opts.signal) runOpts.signal = opts.signal;
    const r = await runCheck(command, cwd, runOpts);
    checks.push(r);
    if (r.exitCode !== 0 || r.timedOut || r.canceled) {
      passed = false;
      break;
    }
  }
  return { kind: 'commands', passed, checks };
}

const TRUNCATED = '[truncated]\n';

/** Human/agent-readable evidence of a gate run; over-long text is cut from the front. */
export function gateEvidence(r: GateResult, maxChars = 6000): string {
  const text = r.checks
    .map((c) => {
      const status = c.timedOut ? 'timed out' : c.canceled ? 'canceled' : `exit code ${c.exitCode}`;
      return `$ ${c.command}\n${status}\n${c.outputTail}`.trimEnd();
    })
    .join('\n\n');
  if (text.length <= maxChars) return text;
  return TRUNCATED + text.slice(text.length - (maxChars - TRUNCATED.length));
}

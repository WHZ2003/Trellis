import { redactSecrets } from '../memory/match.js';

/** What a reviewer submits with `review_submit`: its reasoning first, then the verdict and the findings. */
export interface ReviewSubmitArgs {
  reasoning: string; verdict: 'pass' | 'changes';
  findings: { title: string; detail: string; severity: 'red' | 'comment'; command?: string; file?: string; line?: number }[];
}

export const SUBMIT_LIMITS = { reasoningChars: 20_000, findings: 30, titleChars: 200, detailChars: 4000, commandChars: 2000, fileChars: 1000 } as const;

type Finding = ReviewSubmitArgs['findings'][number];
type Check<T> = { ok: true; value: T } | { ok: false; error: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function text(o: Record<string, unknown>, field: string, min: number, max: number, label: string): Check<string> {
  const v = o[field];
  if (typeof v !== 'string') return { ok: false, error: `${label} must be a string` };
  if (v.length < min || v.length > max) return { ok: false, error: `${label} must be ${min}-${max} characters` };
  return { ok: true, value: redactSecrets(v) };
}

function finding(v: unknown, i: number): Check<Finding> {
  const at = `finding ${i + 1}`;
  if (!isObject(v)) return { ok: false, error: `${at} must be an object` };
  const title = text(v, 'title', 1, SUBMIT_LIMITS.titleChars, `${at}: title`);
  if (!title.ok) return title;
  const detail = text(v, 'detail', 0, SUBMIT_LIMITS.detailChars, `${at}: detail`);
  if (!detail.ok) return detail;
  if (v.severity !== 'red' && v.severity !== 'comment') return { ok: false, error: `${at}: severity must be "red" or "comment"` };
  const out: Finding = { title: title.value, detail: detail.value, severity: v.severity };
  if (v.command !== undefined) {
    const c = text(v, 'command', 1, SUBMIT_LIMITS.commandChars, `${at}: command`);
    if (!c.ok) return c;
    out.command = c.value;
  }
  if (v.file !== undefined) {
    const f = text(v, 'file', 1, SUBMIT_LIMITS.fileChars, `${at}: file`);
    if (!f.ok) return f;
    out.file = f.value;
  }
  if (v.line !== undefined) {
    if (typeof v.line !== 'number' || !Number.isInteger(v.line) || v.line < 1) return { ok: false, error: `${at}: line must be a positive whole number` };
    out.line = v.line;
  }
  return { ok: true, value: out };
}

/**
 * Checks a `review_submit` call: reasoning of 1-20000 characters, a verdict of pass or changes, at most 30 findings
 * (title 1-200 characters, detail up to 4000, severity red or comment, optional command, file and positive line).
 * Missing findings count as none. Text that looks like a secret is redacted.
 */
export function validateSubmit(a: unknown): { ok: true; value: ReviewSubmitArgs } | { ok: false; error: string } {
  if (!isObject(a)) return { ok: false, error: 'the review must be an object with reasoning, verdict and findings' };
  const reasoning = text(a, 'reasoning', 1, SUBMIT_LIMITS.reasoningChars, 'reasoning');
  if (!reasoning.ok) return reasoning;
  if (a.verdict !== 'pass' && a.verdict !== 'changes') return { ok: false, error: 'verdict must be "pass" or "changes"' };
  const raw = a.findings ?? [];
  if (!Array.isArray(raw)) return { ok: false, error: 'findings must be a list' };
  if (raw.length > SUBMIT_LIMITS.findings) return { ok: false, error: `findings has at most ${SUBMIT_LIMITS.findings} items` };
  const findings: Finding[] = [];
  for (const [i, v] of raw.entries()) {
    const f = finding(v, i);
    if (!f.ok) return f;
    findings.push(f.value);
  }
  return { ok: true, value: { reasoning: reasoning.value, verdict: a.verdict, findings } };
}

/**
 * Characters that let a command line do more than run one program: shell operators, substitution, grouping, newlines,
 * and cmd.exe's variable expansion and escape (`%`, `!` under delayed expansion, `^`).
 */
const SHELL_META = /[;&|<>`$(){}%^!\r\n]/;

/**
 * True when the kernel may run `command` as review evidence: after trimming it is one of the node's done commands, or
 * a done command followed by a space and arguments without shell metacharacters (`; & | < > \` $ ( ) { } % ^ !`,
 * newlines).
 * A done command that itself ends in a metacharacter (`npm test;`, `make &&`) takes no arguments: anything after it
 * would be a command of its own.
 */
export function evidenceCommandOk(command: string, doneCommands: string[]): boolean {
  const c = command.trim();
  if (c === '') return false;
  return doneCommands.some((raw) => {
    const d = raw.trim();
    if (d === '') return false;
    if (c === d) return true;
    if (SHELL_META.test(d.slice(-1))) return false;
    return c.startsWith(`${d} `) && !SHELL_META.test(c.slice(d.length + 1));
  });
}

import { describe, expect, test } from 'vitest';
import { evidenceCommandOk, validateSubmit } from '../../src/review/submit.js';

const finding = (o: Record<string, unknown> = {}) => ({ title: 'Wrong sum', detail: 'add(2,2) returns 0', severity: 'red', command: 'npm test', ...o });
const valid = (o: Record<string, unknown> = {}) => ({ reasoning: 'I read the diff.', verdict: 'changes', findings: [finding()], ...o });
const error = (a: unknown): string => {
  const r = validateSubmit(a);
  if (r.ok) throw new Error('expected a refusal');
  return r.error;
};

describe('validateSubmit', () => {
  test('a well-formed submission comes back as it was given', () => {
    const r = validateSubmit(valid({ findings: [finding({ file: 'src/add.ts', line: 3 }), { title: 'Naming', detail: '', severity: 'comment' }] }));
    expect(r).toEqual({ ok: true, value: { reasoning: 'I read the diff.', verdict: 'changes', findings: [
      { title: 'Wrong sum', detail: 'add(2,2) returns 0', severity: 'red', command: 'npm test', file: 'src/add.ts', line: 3 },
      { title: 'Naming', detail: '', severity: 'comment' },
    ] } });
  });

  test('a pass without findings is fine; missing findings count as none', () => {
    expect(validateSubmit({ reasoning: 'Looks right.', verdict: 'pass', findings: [] })).toEqual({ ok: true, value: { reasoning: 'Looks right.', verdict: 'pass', findings: [] } });
    expect(validateSubmit({ reasoning: 'Looks right.', verdict: 'pass' })).toEqual({ ok: true, value: { reasoning: 'Looks right.', verdict: 'pass', findings: [] } });
  });

  test('reasoning must be 1-20000 characters and the verdict pass or changes', () => {
    expect(error(null)).toMatch(/object/);
    expect(error(valid({ reasoning: '' }))).toMatch(/reasoning/);
    expect(error(valid({ reasoning: 'x'.repeat(20_001) }))).toMatch(/reasoning/);
    expect(validateSubmit(valid({ reasoning: 'x'.repeat(20_000) })).ok).toBe(true);
    expect(error(valid({ reasoning: 7 }))).toMatch(/reasoning/);
    expect(error(valid({ verdict: 'approve' }))).toMatch(/verdict/);
  });

  test('at most 30 findings; titles 1-200, details up to 4000 characters, a known severity and a positive line', () => {
    expect(error(valid({ findings: Array.from({ length: 31 }, () => finding()) }))).toMatch(/30/);
    expect(validateSubmit(valid({ findings: Array.from({ length: 30 }, () => finding()) })).ok).toBe(true);
    expect(error(valid({ findings: 'none' }))).toMatch(/findings/);
    expect(error(valid({ findings: [finding({ title: '' })] }))).toMatch(/title/);
    expect(error(valid({ findings: [finding({ title: 't'.repeat(201) })] }))).toMatch(/title/);
    expect(error(valid({ findings: [finding({ detail: 'd'.repeat(4001) })] }))).toMatch(/detail/);
    expect(validateSubmit(valid({ findings: [finding({ detail: 'd'.repeat(4000) })] })).ok).toBe(true);
    expect(error(valid({ findings: [finding({ severity: 'blocker' })] }))).toMatch(/severity/);
    for (const line of [0, -1, 1.5, '3']) expect(error(valid({ findings: [finding({ line })] }))).toMatch(/line/);
    expect(error(valid({ findings: [finding({ command: 5 })] }))).toMatch(/command/);
    expect(error(valid({ findings: [finding({ file: '' })] }))).toMatch(/file/);
    expect(error(valid({ findings: [7] }))).toMatch(/finding/);
  });

  test('text that looks like a secret is redacted', () => {
    const key = 'sk-abcdefghijklmnopqrstuvwxyz123456';
    const r = validateSubmit(valid({ reasoning: `the key ${key} leaked`, findings: [finding({ title: `uses ${key}`, detail: `API_KEY=${key}` })] }));
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).not.toContain(key);
    expect(JSON.stringify(r)).toContain('[redacted]');
  });
});

describe('evidenceCommandOk', () => {
  test('evidenceCommandOk accepts a done command with plain arguments and refuses shell operators', () => {
    const done = ['npm test', 'node check.cjs', 'npm run build && npm test'];
    expect(evidenceCommandOk('npm test', done)).toBe(true);
    expect(evidenceCommandOk('  npm test\n', done)).toBe(true);
    expect(evidenceCommandOk('npm test -- -t "adds two numbers"', done)).toBe(true);
    expect(evidenceCommandOk('node check.cjs checks/r1.cjs', done)).toBe(true);
    // A done command may itself hold shell operators; only what the reviewer adds is checked.
    expect(evidenceCommandOk('npm run build && npm test', done)).toBe(true);
    expect(evidenceCommandOk('npm run build && npm test -- add', done)).toBe(true);

    expect(evidenceCommandOk('npm testx', done)).toBe(false);
    expect(evidenceCommandOk('npm run lint', done)).toBe(false);
    expect(evidenceCommandOk('', done)).toBe(false);
    expect(evidenceCommandOk('npm test', [])).toBe(false);
    for (const op of [';', '&', '|', '<', '>', '`', '$', '(', ')', '{', '}', '\n', '\r']) {
      expect(evidenceCommandOk(`npm test -- a${op}b`, done)).toBe(false);
    }
    expect(evidenceCommandOk('npm test && rm -rf src', done)).toBe(false);
    expect(evidenceCommandOk('npm test -- $(curl x)', done)).toBe(false);
  });

  test('a done command that ends in a shell operator takes no arguments', () => {
    expect(evidenceCommandOk('npm test;', ['npm test;'])).toBe(true);
    expect(evidenceCommandOk('npm test; rm -rf x', ['npm test;'])).toBe(false);
    expect(evidenceCommandOk('npm run build && rm -rf x', ['npm run build &&'])).toBe(false);
    expect(evidenceCommandOk('npm run build | cat', ['npm run build |'])).toBe(false);
    expect(evidenceCommandOk('npm test -- a', ['npm test;', 'npm test'])).toBe(true); // another done command still takes arguments
  });

  test("arguments with cmd.exe's expansion characters (% ^ !) are refused", () => {
    const done = ['npm test'];
    for (const op of ['%', '^', '!']) expect(evidenceCommandOk(`npm test -- a${op}b`, done)).toBe(false);
    expect(evidenceCommandOk('npm test -- %PATH%', done)).toBe(false);
    expect(evidenceCommandOk('npm test -- !x!', done)).toBe(false);
    // A done command may hold them itself, and still be run as it is.
    expect(evidenceCommandOk('node -e "process.exit(!1)"', ['node -e "process.exit(!1)"'])).toBe(true);
  });
});

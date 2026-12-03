import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkCodeRef, checkCodeRefSync, codeTokens, conflictsWithCorrection, correctionKey, globToRegExp, looksSecret, matchTriggers,
  pathKey, signatureHash, toRepoPath, touchFromEvent, touchFromText, touchFromTool,
} from '../../src/memory/match.js';

const win = process.platform === 'win32';
const base = path.join(os.tmpdir(), 'trellis-match');
const wt = path.join(base, 'wt');
const repo = path.join(base, 'repo');
const roots = [wt, repo];

test('toRepoPath normalizes absolute, relative, ./ and backslash paths under the worktree or the repo', () => {
  expect(toRepoPath(path.join(wt, 'src', 'a.ts'), roots)).toBe('src/a.ts');
  expect(toRepoPath(path.join(repo, 'src', 'b.ts'), roots)).toBe('src/b.ts');
  expect(toRepoPath('src/a.ts', roots)).toBe('src/a.ts');
  expect(toRepoPath('./src/a.ts', roots)).toBe('src/a.ts');
  expect(toRepoPath('src\\lib\\a.ts', roots)).toBe('src/lib/a.ts');
  expect(toRepoPath('src/x/../a.ts', roots)).toBe('src/a.ts');
  expect(toRepoPath(wt, roots)).toBeNull();
});

test('toRepoPath returns null outside the roots', () => {
  expect(toRepoPath(path.join(base, 'other', 'a.ts'), roots)).toBeNull();
  expect(toRepoPath('../escape.ts', roots)).toBeNull();
  expect(toRepoPath('src/../../escape.ts', roots)).toBeNull();
  expect(toRepoPath('a.ts', [])).toBeNull();
  expect(toRepoPath('', roots)).toBeNull();
});

test('pathKey and globToRegExp ignore case on win32 only', () => {
  expect(pathKey('Src/A.ts')).toBe(win ? 'src/a.ts' : 'Src/A.ts');
  expect(globToRegExp('src/*.ts').test('SRC/A.ts')).toBe(win);
  expect(globToRegExp('src/*.ts').test('src/a.ts')).toBe(true);
  if (win) expect(toRepoPath(path.join(wt.toUpperCase(), 'a.ts'), roots)).toBe('a.ts');
});

test('globToRegExp handles ** across directories, * within one, ? and {ts,tsx}', () => {
  const m = (g: string, p: string) => globToRegExp(g).test(p);
  expect(m('src/**/x.ts', 'src/x.ts')).toBe(true);
  expect(m('src/**/x.ts', 'src/a/b/x.ts')).toBe(true);
  expect(m('src/**/x.ts', 'lib/x.ts')).toBe(false);
  expect(m('src/**', 'src/a/b.ts')).toBe(true);
  expect(m('src/*.ts', 'src/a/b.ts')).toBe(false);
  expect(m('src/*.ts', 'src/a.ts')).toBe(true);
  expect(m('src/?.ts', 'src/a.ts')).toBe(true);
  expect(m('src/?.ts', 'src/ab.ts')).toBe(false);
  expect(m('src/*.{ts,tsx}', 'src/a.tsx')).toBe(true);
  expect(m('src/*.{ts,tsx}', 'src/a.js')).toBe(false);
  expect(m('a.b', 'aXb')).toBe(false);
  expect(m('src/*.ts', 'xsrc/a.ts')).toBe(false);
});

test('touchFromTool reads Claude Read/Grep/Glob/Edit/PowerShell inputs', () => {
  expect(touchFromTool('Read', { file_path: path.join(wt, 'src', 'a.ts') }, roots)).toEqual({ paths: ['src/a.ts'], text: '' });
  expect(touchFromTool('Edit', { file_path: 'src/a.ts' }, roots)?.paths).toEqual(['src/a.ts']);
  expect(touchFromTool('NotebookEdit', { notebook_path: 'n.ipynb' }, roots)?.paths).toEqual(['n.ipynb']);
  const g = touchFromTool('Grep', { pattern: 'signInWithToken', path: 'src' }, roots);
  expect(g?.text).toContain('signInWithToken');
  expect(g?.paths).toContain('src');
  const gl = touchFromTool('Glob', { pattern: 'src/**/*.ts', path: 'src' }, roots);
  expect(gl?.text).toContain('src/**/*.ts');
  expect(gl?.paths).toEqual(['src']);
  const ps = touchFromTool('PowerShell', { command: 'Get-Content "src\\auth\\login.ts" | Select -First 5' }, roots);
  expect(ps?.paths).toContain('src/auth/login.ts');
  expect(ps?.text).toContain('Get-Content');
  expect(touchFromTool('Unknown', {}, roots)).toBeNull();
  expect(touchFromTool('Read', null, roots)).toBeNull();
  expect(touchFromTool('Read', { file_path: 5 }, roots)).toBeNull();
});

test('touchFromTool reads a Codex shell command and apply_patch paths', () => {
  const s = touchFromTool('shell', { command: 'cat src/auth/login.ts' }, roots);
  expect(s?.paths).toContain('src/auth/login.ts');
  expect(s?.paths).not.toContain('cat');
  expect(touchFromTool('apply_patch', { paths: ['src/a.ts', '../out.ts'] }, roots)?.paths).toEqual(['src/a.ts']);
  expect(touchFromEvent({ kind: 'file_change', path: 'src/a.ts', op: 'edit' }, roots)).toEqual({ paths: ['src/a.ts'], text: '' });
  expect(touchFromEvent({ kind: 'tool_call', id: '1', name: 'shell', input: { command: 'ls src/x.ts' } }, roots)?.paths).toEqual(['src/x.ts']);
  expect(touchFromEvent({ kind: 'assistant_text', text: 'hi' }, roots)).toBeNull();
});

test('touchFromText picks path-like fragments from prose', () => {
  const t = touchFromText('请修改 src/auth/login.ts 和 `README.md`，别动 foo', roots);
  expect(t.paths).toEqual(['src/auth/login.ts', 'README.md']);
  expect(t.text).toContain('foo');
});

describe('matchTriggers', () => {
  const trig = (o: Partial<{ paths: string[]; symbols: string[]; keywords: string[] }>) => ({ paths: [], symbols: [], keywords: [], ...o });
  test('matchTriggers prefers path over symbol over keyword', () => {
    const touch = { paths: ['src/auth/login.ts'], text: 'call signInWithToken for Session' };
    expect(matchTriggers(trig({ paths: ['src/auth/**'], symbols: ['signInWithToken'], keywords: ['session'] }), touch)).toBe('path');
    expect(matchTriggers(trig({ paths: ['lib/**'], symbols: ['signInWithToken'], keywords: ['session'] }), touch)).toBe('symbol');
    expect(matchTriggers(trig({ keywords: ['session'] }), touch)).toBe('keyword');
    expect(matchTriggers(trig({ keywords: ['nope'] }), touch)).toBeNull();
    expect(matchTriggers(trig({}), touch)).toBeNull();
  });
  test('a bare glob matches the basename, a directory touch does not match globs below it', () => {
    expect(matchTriggers(trig({ paths: ['auth.js'] }), { paths: ['src/lib/auth.js'], text: '' })).toBe('path');
    expect(matchTriggers(trig({ paths: ['lib/auth.js'] }), { paths: ['src/lib/auth.js'], text: '' })).toBeNull();
    expect(matchTriggers(trig({ paths: ['src/**/*.ts'] }), { paths: ['src'], text: '' })).toBeNull();
  });
  test('F8: directory-style path triggers match every path under them', () => {
    const hit = (p: string, touched: string): string | null => matchTriggers(trig({ paths: [p] }), { paths: [touched], text: '' });
    expect(hit('src/auth/', 'src/auth/login.ts')).toBe('path');
    expect(hit('src/auth/', 'src/auth/deep/x.ts')).toBe('path');
    expect(hit('src/auth/', 'src/auth')).toBe('path'); // the directory itself (a Grep or Glob path)
    expect(hit('src/auth', 'src/auth/login.ts')).toBe('path');
    expect(hit('./src/auth', 'src/auth/login.ts')).toBe('path');
    expect(hit('src\\auth', 'src/auth/login.ts')).toBe('path');
    expect(hit('src/*/', 'src/auth/login.ts')).toBe('path');
    expect(hit('src/auth', 'src/authz/x.ts')).toBeNull();
    expect(hit('src/auth/', 'lib/src/auth/x.ts')).toBeNull();
    expect(hit('src/auth.ts', 'src/auth.ts/x')).toBeNull(); // a file name is no directory
    expect(hit('src/*.ts', 'src/a.ts/x')).toBeNull(); // nor is a glob without a trailing slash
    expect(hit('src/Auth', 'SRC/auth/login.ts')).toBe(win ? 'path' : null);
  });
  test('a symbol matches only as a whole word', () => {
    expect(matchTriggers(trig({ symbols: ['login'] }), { paths: [], text: 'loginUser(x)' })).toBeNull();
    expect(matchTriggers(trig({ symbols: ['login'] }), { paths: [], text: 'x.login(y)' })).toBe('symbol');
    expect(matchTriggers(trig({ symbols: ['auth.login'] }), { paths: [], text: 'authXlogin' })).toBeNull();
    expect(matchTriggers(trig({ symbols: ['login'] }), { paths: ['src/login/index.ts'], text: '' })).toBe('symbol');
  });
});

test('codeTokens and correctionKey', () => {
  const tokens = codeTokens('不是 auth.signInWithToken()，而是 `auth.login(email, pw)`');
  expect(tokens).toContain('auth.signInWithToken');
  expect(tokens).toContain('auth.login(email, pw)');
  expect(tokens).toContain('auth.login');
  expect(codeTokens('call foo(1) then foo(2) and `bar`')).toEqual(['foo', 'bar']);
  expect(correctionKey('use b.y and a.x')).toBe(correctionKey('a.x  then b.y'));
  expect(correctionKey('Plain   Words')).toBe('plain words');
});

test('conflictsWithCorrection', () => {
  const c = { wrong: 'auth.signInWithToken', right: 'auth.login' };
  expect(conflictsWithCorrection('I will call auth.signInWithToken(t)', c)).toBe(true);
  expect(conflictsWithCorrection('not auth.signInWithToken but auth.login', c)).toBe(false);
  expect(conflictsWithCorrection('something unrelated', c)).toBe(false);
  expect(conflictsWithCorrection('use auth.login', c)).toBe(false);
});

describe('code refs', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis-ref-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  test('signatureHash finds the definition line and ignores whitespace changes; checkCodeRef fails when the signature changed or the file is gone', async () => {
    const a = 'const x = 1;\nexport function login(email: string, pw: string) {\n  return 1;\n}\n';
    const b = 'const x = 1;\n  export   function login(email: string,   pw: string) {\n}\n';
    const c = 'export function login(email: string) {\n}\n';
    const h = signatureHash(a, 'auth.login');
    expect(h).toMatch(/^[0-9a-f]{16}$/);
    expect(signatureHash(b, 'login')).toBe(signatureHash(a, 'login'));
    expect(signatureHash(c, 'login')).not.toBe(h);
    expect(signatureHash('nothing here', 'login')).toBeNull();
    expect(signatureHash('loginUser(x)', 'login')).toBeNull();
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), a);
    const ref = { file: 'src/a.ts', symbol: 'auth.login', sigHash: h! };
    expect(await checkCodeRef(dir, ref)).toBe(true);
    expect(await checkCodeRef(dir, { file: 'src/a.ts', symbol: 'login' })).toBe(true);
    expect(await checkCodeRef(dir, { file: 'src/a.ts', symbol: 'logout' })).toBe(false);
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), c);
    expect(await checkCodeRef(dir, ref)).toBe(false);
    fs.rmSync(path.join(dir, 'src', 'a.ts'));
    expect(await checkCodeRef(dir, ref)).toBe(false);
  });

  test('F12: a code ref holds only in a regular file, read up to 2 MiB without a fixed 2 MiB buffer', async () => {
    fs.mkdirSync(path.join(dir, 'login'));
    fs.writeFileSync(path.join(dir, 'login', 'x.ts'), 'export function login() {}\n');
    const onDir = { file: 'login', symbol: 'login' };
    expect(await checkCodeRef(dir, onDir)).toBe(false);
    expect(checkCodeRefSync(dir, onDir)).toBe(false);
    const big = 'x'.repeat(2 * 1024 * 1024);
    fs.writeFileSync(path.join(dir, 'early.ts'), `export function login() {}\n${big}`);
    fs.writeFileSync(path.join(dir, 'late.ts'), `${big}\nexport function login() {}\n`);
    for (const check of [checkCodeRef, checkCodeRefSync]) {
      expect(await check(dir, { file: 'early.ts', symbol: 'login' })).toBe(true);
      expect(await check(dir, { file: 'late.ts', symbol: 'login' })).toBe(false);
    }
    fs.writeFileSync(path.join(dir, 'small.ts'), 'export function login() {}\n');
    const alloc = vi.spyOn(Buffer, 'alloc');
    try {
      expect(await checkCodeRef(dir, { file: 'small.ts', symbol: 'login' })).toBe(true);
      expect(checkCodeRefSync(dir, { file: 'small.ts', symbol: 'login' })).toBe(true);
      expect(alloc.mock.calls.filter(([size]) => size >= 1024 * 1024)).toEqual([]);
    } finally {
      alloc.mockRestore();
    }
  });
});

test('looksSecret flags sk- keys, *_API_KEY= assignments and long bearer tokens, not ordinary prose', () => {
  expect(looksSecret('key is sk-abcdefghijklmnopqrstuvwx')).toBe(true);
  expect(looksSecret('OPENAI_API_KEY=abc123')).toBe(true);
  expect(looksSecret('api_key=abc123')).toBe(true);
  expect(looksSecret('Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345')).toBe(true);
  expect(looksSecret('-----BEGIN RSA PRIVATE KEY-----')).toBe(true);
  expect(looksSecret('Rotate the API key monthly; use sk-short and a Bearer token header')).toBe(false);
  expect(looksSecret('use auth.login instead')).toBe(false);
  expect(looksSecret('see task-runner-configuration-loader and risk-assessment-for-the-release-branch')).toBe(false);
  expect(looksSecret('(sk-abcdefghijklmnopqrstuvwx)')).toBe(true);
});

test('looksSecret and codeTokens stay fast on a long alphanumeric blob', () => {
  const blob = 'a'.repeat(60000);
  for (const fn of [() => looksSecret(blob), () => codeTokens(blob)]) {
    const t0 = performance.now();
    fn();
    expect(performance.now() - t0).toBeLessThan(200);
  }
});

import { expect, test } from 'vitest';
import path from 'node:path';
import { parseRunArgs, resolveRunPaths, UsageError } from '../../src/cli/args.js';

test('parses required args with defaults', () => {
  expect(parseRunArgs(['--task', 't.md', '--repo', 'D:/仓库 一', '--mode', 'single-codex'])).toEqual(
    { task: 't.md', repo: 'D:/仓库 一', mode: 'single-codex', autonomy: 'edits', timeoutMin: 120 });
});
test('rejects bad mode and missing args', () => {
  expect(() => parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'graph'])).toThrow('mode must be one of single-claude, single-codex');
  expect(() => parseRunArgs(['--repo', 'r', '--mode', 'single-claude'])).toThrow(UsageError);
});
test('parses numbers and autonomy', () => {
  expect(parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'single-claude', '--timeout-min', '5', '--autonomy', 'full'])).toMatchObject({ timeoutMin: 5, autonomy: 'full' });
  expect(() => parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'single-claude', '--timeout-min', 'x'])).toThrow(UsageError);
});
test('rejects bad autonomy, unknown flags; accepts optional flags', () => {
  const base = ['--task', 't', '--repo', 'r', '--mode', 'single-claude'];
  expect(() => parseRunArgs([...base, '--autonomy', 'yolo'])).toThrow(UsageError);
  expect(() => parseRunArgs([...base, '--bogus'])).toThrow(UsageError);
  expect(parseRunArgs([...base, '--model', 'm', '--config-dir', 'c', '--data-dir', 'd', '--out', 'o.json']))
    .toMatchObject({ model: 'm', configDir: 'c', dataDir: 'd', out: 'o.json' });
});
test('the CLI still accepts only edits|full for --autonomy', () => {
  expect(() => parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'single-claude', '--autonomy', 'read'])).toThrow(/autonomy/);
});
test('accepts --no-human as a no-op', () => {
  const base = ['--task', 't', '--repo', 'r', '--mode', 'single-claude'];
  expect(parseRunArgs([...base, '--no-human'])).toEqual(parseRunArgs(base));
});
test('rejects timeout-min that is <= 0 or overflows setTimeout', () => {
  const base = ['--task', 't', '--repo', 'r', '--mode', 'single-claude'];
  for (const v of ['0', '-1', '35792', '1e9']) expect(() => parseRunArgs([...base, '--timeout-min', v])).toThrow(UsageError);
  expect(parseRunArgs([...base, '--timeout-min', '35791']).timeoutMin).toBe(35791);
});
test('resolveRunPaths makes every path absolute against cwd', () => {
  const cwd = path.resolve('/work/cwd');
  const args = parseRunArgs(['--task', 't.md', '--repo', 'repo', '--mode', 'single-codex', '--config-dir', 'cfg', '--data-dir', 'd', '--out', 'o/x.json']);
  expect(resolveRunPaths(args, cwd)).toMatchObject({
    task: path.resolve(cwd, 't.md'), repo: path.resolve(cwd, 'repo'), configDir: path.resolve(cwd, 'cfg'),
    dataDir: path.resolve(cwd, 'd'), out: path.resolve(cwd, 'o/x.json'),
  });
  const bare = resolveRunPaths(parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'single-codex']), cwd);
  expect('configDir' in bare || 'dataDir' in bare || 'out' in bare).toBe(false);
});

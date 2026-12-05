import { afterEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertRepoDir, parseRunArgs, resolveRunPaths, UsageError, USAGE } from '../../src/cli/args.js';
import { parseServeArgs } from '../../src/cli/serve.js';
import { checkGraphSettings } from '../../src/cli/graphRun.js';
import { catalogWith, codexModel, sourceOf } from '../helpers/catalog.js';

test('parses required args with defaults', () => {
  expect(parseRunArgs(['--task', 't.md', '--repo', 'D:/仓库 一', '--mode', 'single-codex'])).toEqual(
    { task: 't.md', repo: 'D:/仓库 一', mode: 'single-codex', autonomy: 'edits', timeoutMin: 120 });
});
test('rejects bad mode and missing args', () => {
  expect(() => parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'bogus'])).toThrow('mode must be one of single-claude, single-codex, graph');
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
  expect(resolveRunPaths(parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'graph', '--no-human']), cwd).graph)
    .toEqual(parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'graph', '--no-human']).graph);
  expect(resolveRunPaths(args, cwd)).toMatchObject({
    task: path.resolve(cwd, 't.md'), repo: path.resolve(cwd, 'repo'), configDir: path.resolve(cwd, 'cfg'),
    dataDir: path.resolve(cwd, 'd'), out: path.resolve(cwd, 'o/x.json'),
  });
  const bare = resolveRunPaths(parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'single-codex']), cwd);
  expect('configDir' in bare || 'dataDir' in bare || 'out' in bare).toBe(false);
});

test('single modes have no graph args', () => {
  expect('graph' in parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'single-claude'])).toBe(false);
});

test('graph mode parses its flags with defaults', () => {
  expect(parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'graph', '--no-human']).graph).toEqual(
    { vendors: ['claude', 'codex'], models: {}, maxParallel: 2, gateFixMax: 2, taskTimeoutMin: 480, sessions: 'persistent', review: true });
});
test.each([
  [['--mode', 'graph', '--no-human', '--model', 'x'], /--claude-model/],
  [['--mode', 'graph', '--no-human', '--vendors', 'codex', '--master', 'claude'], /master/],
  [['--mode', 'graph', '--no-human', '--max-parallel', '9'], /max-parallel/],
  [['--mode', 'single-codex', '--max-parallel', '2'], /only for --mode graph/],
])('rejects %j', (extra, re) => { expect(() => parseRunArgs(['--task', 't', '--repo', 'r', ...extra])).toThrow(re); });

test('--vendors codex without --master parses (the master vendor is settled when the task runs); an explicit --master must be in --vendors', () => {
  const g = parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'graph', '--no-human', '--vendors', 'codex']).graph!;
  expect('master' in g).toBe(false);
  expect(g.vendors).toEqual(['codex']);
  expect(() => parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'graph', '--no-human', '--master', 'codex', '--vendors', 'claude']))
    .toThrow('--vendors must include the master vendor (codex)');
});

test('graph mode parses explicit values', () => {
  const g = parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'graph', '--no-human', '--master', 'codex',
    '--vendors', 'codex', '--codex-model', 'gpt-x', '--max-parallel', '8', '--gate-fix-max', '0',
    '--task-timeout-min', '35791', '--timeout-min', '30', '--autonomy', 'full', '--no-review']);
  expect(g.graph).toEqual({
    master: 'codex', vendors: ['codex'], models: { codex: 'gpt-x' }, maxParallel: 8, gateFixMax: 0, taskTimeoutMin: 35791, sessions: 'persistent',
    review: false,
  });
  expect(g).toMatchObject({ mode: 'graph', timeoutMin: 30, autonomy: 'full' });
  expect(parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'graph', '--no-human', '--vendors', ' codex , claude,codex ',
    '--claude-model', 'opus', '--codex-model', 'gpt-x']).graph).toMatchObject(
    { vendors: ['codex', 'claude'], models: { claude: 'opus', codex: 'gpt-x' } });
});

test.each([
  [['--config-dir', 'c'], /--config-dir.*accounts/],
  [['--master', 'gemini'], /master must be one of claude, codex/],
  [['--vendors', 'claude,gemini'], /^vendors must be a comma-separated list of claude, codex$/],
  [['--vendors', 'claude,'], /^vendors must be a comma-separated list of claude, codex$/],
  [['--vendors', 'codex', '--master', 'codex', '--claude-model', 'opus'], /--claude-model needs claude in --vendors/],
  [['--max-parallel', '0'], /^max-parallel must be an integer from 1 to 8$/],
  [['--max-parallel', '1.5'], /^max-parallel must be an integer/],
  [['--gate-fix-max', '6'], /^gate-fix-max must be an integer from 0 to 5$/],
  [['--gate-fix-max=-1'], /^gate-fix-max must be an integer/],
  [['--task-timeout-min', '0'], /^task-timeout-min must be a number from 1 to 35791$/],
  [['--task-timeout-min', '35792'], /^task-timeout-min must be a number/],
  [['--task-timeout-min', 'x'], /^task-timeout-min must be a number/],
])('graph mode rejects %j', (extra, re) => {
  expect(() => parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'graph', '--no-human', ...extra])).toThrow(re);
});

test('graph mode without --no-human is interactive and parses the same graph settings', () => {
  const base = ['--task', 't', '--repo', 'r', '--mode', 'graph'];
  const interactive = parseRunArgs([...base, '--master', 'codex', '--vendors', 'codex']);
  expect(interactive.noHuman).toBe(false);
  expect(parseRunArgs([...base, '--no-human']).noHuman).toBe(true);
  expect(interactive.graph).toEqual(parseRunArgs([...base, '--no-human', '--master', 'codex', '--vendors', 'codex']).graph);
  expect('noHuman' in parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'single-claude'])).toBe(false);
});

test('USAGE describes interactive graph mode and trellis serve', () => {
  expect(USAGE).toContain('--mode graph [--no-human]');
  expect(USAGE).toContain('trellis serve [--repo <dir>] [--port <n>] [--data-dir <dir>]');
});

test.each(['--master', '--vendors', '--claude-model', '--codex-model', '--max-parallel', '--gate-fix-max', '--task-timeout-min'])(
  'single modes reject the graph-only flag %s', (flag) => {
    expect(() => parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'single-claude', flag, '1']))
      .toThrow(`${flag} is only for --mode graph`);
  });

const graph = (...extra: string[]) => parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'graph', ...extra]);

test('--sessions per-turn parses for graph and serve', () => {
  expect(graph('--sessions', 'per-turn').graph?.sessions).toBe('per-turn');
  expect(graph('--no-human', '--sessions', 'per-turn').graph?.sessions).toBe('per-turn');
  expect(graph('--sessions', 'persistent').graph?.sessions).toBe('persistent');
  expect(parseServeArgs(['--sessions', 'per-turn'])).toEqual({ repo: '.', sessions: 'per-turn' });
  expect(parseServeArgs(['--repo', 'r', '--sessions', 'persistent'])).toEqual({ repo: 'r', sessions: 'persistent' });
});

test('an unknown --sessions value is a usage error', () => {
  for (const v of ['bogus', '', 'Per-Turn']) {
    expect(() => graph('--sessions', v)).toThrow(UsageError);
    expect(() => graph('--sessions', v)).toThrow(/^sessions must be one of persistent, per-turn$/);
    expect(() => parseServeArgs(['--sessions', v])).toThrow(UsageError);
    expect(() => parseServeArgs(['--sessions', v])).toThrow(/^sessions must be one of persistent, per-turn$/);
  }
  // Single-node baselines keep one process per turn (D1): the flag is graph-only there.
  expect(() => parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'single-claude', '--sessions', 'per-turn']))
    .toThrow('--sessions is only for --mode graph');
});

test('--sessions defaults to persistent', () => {
  expect(graph().graph?.sessions).toBe('persistent');
  expect(graph('--no-human').graph?.sessions).toBe('persistent');
  expect(parseServeArgs([]).sessions).toBe('persistent');
  // Both usage lines that take it (graph mode and trellis serve) name it.
  expect(USAGE.split('[--sessions persistent|per-turn]').length - 1).toBe(2);
  expect(USAGE).toMatch(/trellis serve \[[^\n]*\[--sessions persistent\|per-turn\]/);
});

const tmpDirs: string[] = [];
afterEach(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

test('assertRepoDir accepts a directory and rejects a missing path or a file with a usage error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis 仓库 '));
  tmpDirs.push(dir);
  const file = path.join(dir, 'file.txt');
  fs.writeFileSync(file, 'x');
  const missing = path.join(dir, 'missing 目录');
  expect(() => assertRepoDir(dir)).not.toThrow();
  expect(() => assertRepoDir(missing)).toThrow(UsageError);
  expect(() => assertRepoDir(missing)).toThrow(`repo directory not found: ${missing}`);
  expect(() => assertRepoDir(file)).toThrow(`repo directory not found: ${file}`);
});

test('--memory-model parses for graph and serve and is a usage error when malformed', () => {
  expect(graph().graph?.memoryModel).toBeUndefined();
  expect(graph('--memory-model', 'codex:gpt-x').graph?.memoryModel).toEqual({ vendor: 'codex', model: 'gpt-x' });
  expect(parseServeArgs(['--memory-model', 'claude'])).toEqual({ repo: '.', sessions: 'persistent', memoryModel: { vendor: 'claude' } });
  for (const bad of ['gpt', 'claude:', '']) {
    expect(() => graph('--memory-model', bad)).toThrow(UsageError);
    expect(() => parseServeArgs(['--memory-model', bad])).toThrow(UsageError);
  }
  expect(() => parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'single-claude', '--memory-model', 'claude']))
    .toThrow('--memory-model is only for --mode graph');
});

test('--no-review sets review false; it is only for graph mode', () => {
  expect(graph().graph?.review).toBe(true);
  expect(graph('--no-human').graph?.review).toBe(true);
  expect(graph('--no-review').graph?.review).toBe(false);
  expect(graph('--no-human', '--no-review').graph?.review).toBe(false);
  expect(() => parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'single-claude', '--no-review']))
    .toThrow('--no-review is only for --mode graph');
  expect(() => graph('--no-review=yes')).toThrow(UsageError);
  // The graph usage line names it, and says what it does.
  expect(USAGE).toMatch(/--mode graph \[--no-human\] \[--no-review\]/);
  expect(USAGE).toContain('--no-review: no cross-vendor review of the nodes that write code');
});

test('--max-depth takes 1 to 3 and only in graph mode', () => {
  // Left out: the run's default (1 level, the master and its children).
  expect(graph('--no-human').graph?.maxDepth).toBeUndefined();
  for (const n of [1, 2, 3]) {
    expect(graph('--no-human', '--max-depth', String(n)).graph?.maxDepth).toBe(n);
    expect(graph('--max-depth', String(n)).graph?.maxDepth).toBe(n); // interactive graph mode too
  }
  for (const bad of ['0', '4', '1.5', 'x', '']) {
    expect(() => graph('--no-human', '--max-depth', bad)).toThrow('max-depth must be an integer from 1 to 3');
  }
  expect(() => parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'single-claude', '--max-depth', '2']))
    .toThrow('--max-depth is only for --mode graph');
  expect(USAGE).toContain('[--max-depth 1-3]');
  expect(USAGE).toContain('--max-depth:');
});

test('--claude-effort and --codex-effort need their vendor and are checked against the catalog', async () => {
  // Parsing: like --<vendor>-model, the vendor must be in --vendors; left out, there are no efforts.
  expect(graph('--no-human', '--claude-effort', 'high', '--codex-effort', 'low').graph?.efforts).toEqual({ claude: 'high', codex: 'low' });
  expect(graph('--claude-effort', 'high').graph?.efforts).toEqual({ claude: 'high' }); // interactive graph mode too
  expect(graph('--no-human').graph?.efforts).toBeUndefined();
  expect(() => graph('--no-human', '--vendors', 'claude', '--codex-effort', 'low')).toThrow(UsageError);
  expect(() => graph('--no-human', '--vendors', 'claude', '--codex-effort', 'low')).toThrow('--codex-effort needs codex in --vendors');
  expect(() => graph('--no-human', '--vendors', 'codex', '--master', 'codex', '--claude-effort', 'low')).toThrow('--claude-effort needs claude in --vendors');
  for (const flag of ['--claude-effort', '--codex-effort']) {
    expect(() => parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'single-claude', flag, 'high'])).toThrow(`${flag} is only for --mode graph`);
  }
  expect(USAGE).toContain('[--claude-effort E] [--codex-effort E]');

  // Before the task starts, the four flags are checked against the catalog, naming the values allowed.
  const source = sourceOf(catalogWith([codexModel('gpt-a', ['low', 'high'])]));
  const check = (...extra: string[]) => checkGraphSettings(graph('--no-human', ...extra).graph!, source);
  await expect(check('--claude-effort', 'turbo')).rejects.toThrow(UsageError);
  await expect(check('--claude-effort', 'turbo'))
    .rejects.toThrow('--claude-effort: effort "turbo" is not supported by claude; use one of: low, medium, high, xhigh, max, or leave it out.');
  await expect(check('--codex-model', 'gpt-a', '--codex-effort', 'medium'))
    .rejects.toThrow('--codex-effort: effort "medium" is not supported by codex model "gpt-a"; use one of: low, high, or leave it out.');
  await expect(check('--claude-model', 'gpt-a'))
    .rejects.toThrow('--claude-model: model "gpt-a" is not available on claude; use one of: fable, opus, sonnet, haiku, or leave it out.');
  await expect(check('--codex-model', 'gpt-z'))
    .rejects.toThrow('--codex-model: model "gpt-z" is not available on codex; use one of: gpt-a, or leave it out.');
  await expect(check('--claude-model', 'opus', '--claude-effort', 'max', '--codex-model', 'gpt-a', '--codex-effort', 'high'))
    .resolves.toEqual(source.peek());
  // Only a task that uses Codex fetches Codex's list (D3).
  const gets = source.gets;
  await checkGraphSettings(graph('--no-human', '--vendors', 'claude', '--claude-effort', 'max').graph!, source);
  expect(source.gets).toBe(gets);
  await check();
  expect(source.gets).toBe(gets + 1);
});

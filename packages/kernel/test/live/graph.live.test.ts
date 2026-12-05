import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { FALLBACK } from '../helpers/catalog.js';
import { summarize } from '../../src/cli/output.js';
import { headlessHuman } from '../../src/graph/human.js';
import { computeGraphMetrics } from '../../src/graph/metrics.js';
import { createCliExecutor } from '../../src/graph/nodeRunner.js';
import { runGraphTask } from '../../src/graph/orchestrator.js';
import { DEFAULT_LIMITS } from '../../src/graph/scheduler.js';
import { startToolServer } from '../../src/mcp/toolServer.js';
import { openDb } from '../../src/store/db.js';
import { getNode } from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo } from '../helpers/gitRepo.js';

// End-to-end graph run with the real CLIs (Claude master, Claude/Codex workers); runs only with TRELLIS_LIVE=1.
// On failure the temp repository and data dir (database, worktrees) are kept and their paths printed for diagnosis.
const TASK = 'Create a tiny Python project: calc.py with add(a, b) and sub(a, b); test_calc.py using unittest that covers both; '
  + 'main.py that prints add(2, 3). Split the work so that tests are written by a different node than calc.py.';
const TEST_TIMEOUT_MS = 40 * 60_000;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('live graph: a Claude master splits a tiny Python project across nodes and merges it into main', async () => {
  const { dir: repo, head } = await makeTempRepo();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis live 数据 '));
  const db = openDb(path.join(dataDir, 'trellis.db'));
  const say = (line: string): void => { process.stderr.write(`${line}\n`); };
  let passed = false;
  try {
    const startedAt = Date.now();
    const result = await runGraphTask({
      db, repoPath: repo, dataDir, taskTitle: 'Tiny Python calc project', taskText: TASK,
      masterVendor: 'claude', vendors: ['claude', 'codex'], models: {}, efforts: {}, catalog: FALLBACK, autonomy: 'edits', review: false,
      exec: createCliExecutor({ db, onEvent: (id, e) => say(`[${getNode(db, id)?.key ?? id}] ${summarize(e)}`) }),
      startTools: startToolServer, human: headlessHuman(), limits: DEFAULT_LIMITS,
      turnTimeoutMs: 15 * 60_000, taskTimeoutMs: 37 * 60_000, signal: new AbortController().signal,
      onNotice: (text) => say(`[trellis] ${text}`),
    });
    const metrics = computeGraphMetrics(db, result, startedAt, Date.now());
    say(JSON.stringify(metrics, null, 2));

    expect(result.error).toBeUndefined();
    expect(result.status).toBe('done');
    expect(result.mergedToTarget).toBe(true);
    expect(metrics.counters.humanNudges).toBe(0);
    expect(metrics.nodes.filter((n) => n.parentId !== null && n.status === 'done').length).toBeGreaterThanOrEqual(2);

    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(git(repo, 'rev-parse', 'main')).not.toBe(head);
    const files = git(repo, 'ls-tree', '-r', '--name-only', 'main').split('\n');
    expect(files).toEqual(expect.arrayContaining(['calc.py', 'test_calc.py', 'main.py']));
    expect(files.filter((f) => /trellis/i.test(f))).toEqual([]);
    // Nothing of Trellis in the working directory: no untracked or ignored files, no left-over changes.
    expect(git(repo, 'status', '--porcelain', '--ignored', '--untracked-files=all')).toBe('');
    expect(git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '))).toHaveLength(1);
    expect(git(repo, 'branch', '--list', 'trellis/*')).toBe('');

    const unittest = spawnSync('python', ['-m', 'unittest', 'test_calc'], { cwd: repo, encoding: 'utf8' });
    say(`python -m unittest test_calc → ${unittest.status}\n${unittest.stderr}`);
    expect(unittest.status).toBe(0);
    passed = true;
  } finally {
    db.close();
    if (passed) {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
      cleanupTempRepos();
    } else {
      say(`kept for diagnosis: repo ${repo}, data dir ${dataDir}`);
    }
  }
}, TEST_TIMEOUT_MS);

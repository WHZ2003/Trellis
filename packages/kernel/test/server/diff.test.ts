import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { addWorktree, git as gitRun, GitError, GitOutputOverflow, removeWorktree } from '../../src/git/git.js';
import { nodeDiff, type GitRunner } from '../../src/server/diff.js';
import { openDb, type Db } from '../../src/store/db.js';
import { createNode, createTask, updateNode } from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo } from '../helpers/gitRepo.js';

let tmp: string;
let db: Db;
beforeEach(() => {
  tmp = path.join(os.tmpdir(), `diff ${crypto.randomUUID()}`);
  fs.mkdirSync(tmp, { recursive: true });
  db = openDb(path.join(tmp, 'trellis.db'));
});
afterEach(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); cleanupTempRepos(); });

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

async function setup(opts: { readOnly?: boolean } = {}): Promise<{ repo: string; wt: string; nodeId: string; taskId: string; base: string }> {
  const { dir: repo, head } = await makeTempRepo();
  const wt = path.join(path.dirname(repo), 'wt-a');
  await addWorktree(repo, wt, { branch: 'trellis/x/a-v1', base: head! });
  git(wt, 'config', 'user.name', 'T'); git(wt, 'config', 'user.email', 't@e.x'); git(wt, 'config', 'commit.gpgsign', 'false');
  const taskId = createTask(db, { title: 't', description: 'd', repoPath: repo, mode: 'graph' }).id;
  const n = createNode(db, { taskId, parentId: null, role: 'worker', vendor: 'fake', model: null, brief: 'b', cwd: wt,
    key: 'a', title: 'a', readOnly: opts.readOnly ?? false });
  updateNode(db, n.id, { branch: 'trellis/x/a-v1', baseCommit: head! });
  return { repo, wt, nodeId: n.id, taskId, base: head! };
}

test('diff includes committed, uncommitted and untracked files', async () => {
  const { wt, nodeId } = await setup();
  fs.writeFileSync(path.join(wt, 'committed.txt'), 'one\n');
  git(wt, 'add', '-A'); git(wt, 'commit', '-m', 'c');
  fs.appendFileSync(path.join(wt, 'README.md'), 'edited\n');
  fs.writeFileSync(path.join(wt, 'new 文件.txt'), 'untracked\n');
  fs.writeFileSync(path.join(wt, 'empty.txt'), '');
  const d = (await nodeDiff(db, nodeId))!;
  expect(d.truncated).toBe(false);
  expect(d.text).toContain('committed.txt');
  expect(d.text).toContain('+edited');
  expect(d.text).toContain('+untracked');
  expect(d.text).toContain('empty.txt');
});

test('untracked: build artefacts are never listed; at most 50 files, and dropping any sets truncated', async () => {
  const { wt, nodeId } = await setup();
  // Artefacts that sort before the real files, so a plain "first 50" would list them.
  const artefacts = ['.venv/lib/x.py', '__pycache__/m.cpython-312.pyc', 'a.pyc', 'node_modules/p/index.js', 'src/node_modules/q/index.js'];
  for (const f of artefacts) {
    fs.mkdirSync(path.dirname(path.join(wt, f)), { recursive: true });
    fs.writeFileSync(path.join(wt, f), 'artefact\n');
  }
  fs.writeFileSync(path.join(wt, 'src', 'kept.ts'), 'kept\n');
  const few = (await nodeDiff(db, nodeId))!;
  expect(few.truncated).toBe(false);
  expect(few.text).toContain('src/kept.ts');
  for (const f of artefacts) expect(few.text).not.toContain(f);

  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(wt, `f${String(i).padStart(2, '0')}.txt`), `${i}\n`);
  const d = (await nodeDiff(db, nodeId))!;
  expect(d.text.match(/^diff --git /gm)?.length).toBe(50);
  expect(d.truncated).toBe(true);
  for (const f of artefacts) expect(d.text).not.toContain(f);
}, 30_000); // 50 git invocations: slow on Windows when other test files run in parallel

test('diff is truncated at 1 MiB', async () => {
  const { wt, nodeId } = await setup();
  fs.writeFileSync(path.join(wt, 'big.txt'), ('x'.repeat(99) + '\n').repeat(30000)); // ~3 MB
  const d = (await nodeDiff(db, nodeId))!;
  expect(d.truncated).toBe(true);
  expect(Buffer.byteLength(d.text)).toBeLessThanOrEqual(1024 * 1024);
  expect(d.text).toContain('big.txt');
});

test('read-only node or removed worktree: committed diff baseCommit..branch', async () => {
  const s = await setup();
  fs.writeFileSync(path.join(s.wt, 'kept.txt'), 'kept\n');
  git(s.wt, 'add', '-A'); git(s.wt, 'commit', '-m', 'c');
  fs.writeFileSync(path.join(s.wt, 'loose.txt'), 'loose\n');
  await removeWorktree(s.repo, s.wt);
  const d = (await nodeDiff(db, s.nodeId))!;
  expect(d.text).toContain('kept.txt');
  expect(d.text).not.toContain('loose.txt');

  const ro = await setup({ readOnly: true });
  fs.writeFileSync(path.join(ro.wt, 'x.txt'), 'x\n');
  git(ro.wt, 'add', '-A'); git(ro.wt, 'commit', '-m', 'c');
  fs.writeFileSync(path.join(ro.wt, 'loose.txt'), 'loose\n');
  const r = (await nodeDiff(db, ro.nodeId))!;
  expect(r.text).toContain('x.txt');
  expect(r.text).not.toContain('loose.txt');
});

test('every git call passes --no-optional-locks first (no index.lock in a live worktree)', async () => {
  const s = await setup();
  fs.writeFileSync(path.join(s.wt, 'u.txt'), 'u\n');
  const calls: string[][] = [];
  const spy: GitRunner = (cwd, args) => { calls.push(args); return gitRun(cwd, args); };
  expect((await nodeDiff(db, s.nodeId, spy))!.text).toContain('+u');
  await removeWorktree(s.repo, s.wt);
  await nodeDiff(db, s.nodeId, spy); // the committed-branch path
  expect(calls.length).toBeGreaterThanOrEqual(4);
  for (const args of calls) expect(args[0]).toBe('--no-optional-locks');
});

test('a failure to run git is thrown, not shown as an empty diff; output overflow is reported as truncated', async () => {
  const s = await setup();
  const broken: GitRunner = () => Promise.reject(new GitError('could not run git: spawn git ENOENT'));
  await expect(nodeDiff(db, s.nodeId, broken)).rejects.toThrow(/could not run git/);
  const killed: GitRunner = (cwd, args) => (args.includes('ls-files') ? Promise.reject(new GitError('could not run git: it was killed by SIGKILL')) : gitRun(cwd, args));
  await expect(nodeDiff(db, s.nodeId, killed)).rejects.toThrow(/killed/);
  const huge: GitRunner = () => Promise.reject(new GitOutputOverflow(16 * 1024 * 1024));
  expect(await nodeDiff(db, s.nodeId, huge)).toEqual({ text: '', truncated: true });
});

test('no baseCommit or branch, or an unknown node: empty diff', async () => {
  const taskId = createTask(db, { title: 't', description: 'd', repoPath: tmp, mode: 'graph' }).id;
  const n = createNode(db, { taskId, parentId: null, role: 'worker', vendor: 'fake', model: null, brief: 'b', cwd: path.join(tmp, 'gone') });
  expect(await nodeDiff(db, n.id)).toEqual({ text: '', truncated: false });
  expect(await nodeDiff(db, 'missing')).toBeNull();
});

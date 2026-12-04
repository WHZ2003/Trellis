import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  GitError, abortMerge, addWorktree, branchName, changedFiles, changedFilesSince, commitAll, deleteBranch, diffText, dropUnfinishedOperations,
  finishMerge, ignoredEntries, headCommit, inspectRepo, mergeBranch, mergeInProgress, removeUntracked, removeWorktree, restoreFiles,
  unfinishedOperations, worktreeStatus,
} from '../../src/git/git.js';
import { checkPolicy } from '../../src/gate/policy.js';
import { cleanupTempRepos, makeTempRepo, tempWorktreePath } from '../helpers/gitRepo.js';

const g = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
/** A merge between Trellis worktrees (no user hooks or signing). */
const INTERNAL = { internal: true } as const;

afterEach(() => cleanupTempRepos());

describe('inspectRepo', () => {
  test('reports branch and head of a clean repo', async () => {
    const r = await makeTempRepo();
    expect(await inspectRepo(r.dir)).toEqual({ branch: 'main', head: r.head });
  });

  test('refuses a non-repository', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis 测试 plain '));
    try {
      await expect(inspectRepo(d)).rejects.toThrow('not a git repository');
      await expect(inspectRepo(d)).rejects.toBeInstanceOf(GitError);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('refuses a repo with no commits', async () => {
    const r = await makeTempRepo({ commit: false });
    expect(r.head).toBeNull();
    await expect(inspectRepo(r.dir)).rejects.toThrow('repository has no commits');
  });

  test('refuses a detached HEAD', async () => {
    const r = await makeTempRepo();
    g(r.dir, 'checkout', '--detach');
    await expect(inspectRepo(r.dir)).rejects.toThrow('HEAD is detached');
  });

  test('refuses uncommitted changes to tracked files', async () => {
    const r = await makeTempRepo();
    fs.writeFileSync(path.join(r.dir, 'README.md'), 'changed\n');
    await expect(inspectRepo(r.dir)).rejects.toThrow('working tree has uncommitted changes to tracked files');
  });

  test('untracked files do not make the repo dirty', async () => {
    const r = await makeTempRepo();
    fs.writeFileSync(path.join(r.dir, 'new.txt'), 'x');
    expect(await inspectRepo(r.dir)).toEqual({ branch: 'main', head: r.head });
  });
});

/** main and branch trellis/t1/c-v1 (worktree "wt c") both changed same.txt since their common base. */
async function conflictSetup() {
  const r = await makeTempRepo();
  fs.writeFileSync(path.join(r.dir, 'same.txt'), 'base\n');
  g(r.dir, 'add', '-A');
  g(r.dir, 'commit', '-m', 'base same');
  const base = await headCommit(r.dir);
  const wt = tempWorktreePath(r.dir, 'wt c');
  await addWorktree(r.dir, wt, { branch: 'trellis/t1/c-v1', base });
  fs.writeFileSync(path.join(wt, 'same.txt'), 'branch side\n');
  await commitAll(wt, 'branch change');
  fs.writeFileSync(path.join(r.dir, 'same.txt'), 'main side\n');
  g(r.dir, 'add', '-A');
  g(r.dir, 'commit', '-m', 'main change');
  return r;
}

describe('worktrees, commits and merges', () => {
  test('worktree on a new branch: commit, merge back, list changed files', async () => {
    const r = await makeTempRepo();
    const wtA = tempWorktreePath(r.dir, 'wt a');
    await addWorktree(r.dir, wtA, { branch: 'trellis/t1/a-v1', base: r.head! });
    fs.writeFileSync(path.join(wtA, 'a.txt'), 'A');
    expect((await commitAll(wtA, 'trellis(a): A')).commit).toMatch(/^[0-9a-f]{40}$/);
    expect(await commitAll(wtA, 'again')).toEqual({ commit: null, skipped: [] });
    const m = await mergeBranch(r.dir, 'trellis/t1/a-v1', 'trellis: merge a', INTERNAL);
    expect(m.ok).toBe(true);
    if (m.ok) expect(m.commit).toBe(await headCommit(r.dir));
    expect(g(r.dir, 'rev-list', '--parents', '-n1', 'HEAD').split(' ')).toHaveLength(3); // --no-ff
    expect(await changedFiles(r.dir, r.head!)).toEqual(['a.txt']);
  });

  test('detached worktree at a commit', async () => {
    const r = await makeTempRepo();
    const wt = tempWorktreePath(r.dir, 'wt detached');
    await addWorktree(r.dir, wt, { detachedAt: r.head! });
    expect(await headCommit(wt)).toBe(r.head);
    expect(g(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
  });

  test('changedFiles is sorted and honours an explicit head', async () => {
    const r = await makeTempRepo();
    const wt = tempWorktreePath(r.dir, 'wt s');
    await addWorktree(r.dir, wt, { branch: 'trellis/t1/s-v1', base: r.head! });
    fs.writeFileSync(path.join(wt, 'z.txt'), 'z');
    fs.writeFileSync(path.join(wt, 'b.txt'), 'b');
    const c = (await commitAll(wt, 'zb')).commit!;
    expect(await changedFiles(wt, r.head!, c)).toEqual(['b.txt', 'z.txt']);
  });

  test('changedFilesSince includes committed, staged, unstaged and untracked files but not ignored ones, and both paths of a rename', async () => {
    const r = await makeTempRepo();
    const wt = tempWorktreePath(r.dir, 'wt since');
    await addWorktree(r.dir, wt, { branch: 'trellis/t1/since-v1', base: r.head! });
    const w = (f: string, c: string) => { fs.mkdirSync(path.dirname(path.join(wt, f)), { recursive: true }); fs.writeFileSync(path.join(wt, f), c); };
    w('old name.txt', 'some content that is long enough to detect a rename\n'.repeat(5));
    w('tracked.txt', 'one');
    w('.gitignore', 'ignored.log\n');
    await commitAll(wt, 'seed');
    const base = await headCommit(wt);
    w('committed file.txt', 'c');
    await commitAll(wt, 'more');
    g(wt, 'mv', 'old name.txt', 'new name.txt');
    w('tracked.txt', 'two');
    w('staged.txt', 's'); g(wt, 'add', 'staged.txt');
    w("untracked it's.txt", 'u');
    w('ignored.log', 'x');
    expect(await changedFilesSince(wt, base)).toEqual(
      ['committed file.txt', 'new name.txt', 'old name.txt', 'staged.txt', 'tracked.txt', "untracked it's.txt"]);
  });

  test('changedFilesSince lists an untracked, not ignored build artefact directory as its root and never walks it', async () => {
    const r = await makeTempRepo();
    const wt = tempWorktreePath(r.dir, 'wt artefacts');
    await addWorktree(r.dir, wt, { branch: 'trellis/t1/artefacts-v1', base: r.head! });
    const w = (f: string, c: string) => { fs.mkdirSync(path.dirname(path.join(wt, f)), { recursive: true }); fs.writeFileSync(path.join(wt, f), c); };
    for (let i = 0; i < 1500; i++) w(`node_modules/pkg${i % 30}/lib/file ${i}.js`, 'x');
    w('pkg/a.py', 'a');
    w('pkg/__pycache__/a.cpython-312.pyc', 'b');
    w('src/new.ts', 'n');
    const files = await changedFilesSince(wt, r.head!);
    expect(files).toEqual(['node_modules/', 'pkg/__pycache__/', 'pkg/a.py', 'src/new.ts']);
    // The policy check leaves the collapsed roots alone: nothing under them is reported.
    expect(checkPolicy({ files, writablePaths: ['src/**', 'pkg/**'], ownPaths: [], foreign: [{ key: 'other', pattern: '**' }],
      caseInsensitive: false, roleName: 'r' }).map((v) => v.file)).toEqual(['pkg/a.py', 'src/new.ts']);
  });

  test('mergeBranch with nothing new returns the current HEAD (R5)', async () => {
    const r = await makeTempRepo();
    g(r.dir, 'branch', 'trellis/t1/empty-v1');
    const before = await headCommit(r.dir);
    const m = await mergeBranch(r.dir, 'trellis/t1/empty-v1', 'trellis: merge empty', INTERNAL);
    expect(m).toEqual({ ok: true, commit: before });
    expect(await headCommit(r.dir)).toBe(before);

    // already merged branch
    const wt = tempWorktreePath(r.dir, 'wt m');
    await addWorktree(r.dir, wt, { branch: 'trellis/t1/m-v1', base: before });
    fs.writeFileSync(path.join(wt, 'm.txt'), 'm');
    await commitAll(wt, 'm');
    const first = await mergeBranch(r.dir, 'trellis/t1/m-v1', 'merge m', INTERNAL);
    expect(first.ok).toBe(true);
    const head2 = await headCommit(r.dir);
    expect(await mergeBranch(r.dir, 'trellis/t1/m-v1', 'merge m again', INTERNAL)).toEqual({ ok: true, commit: head2 });
    expect(await headCommit(r.dir)).toBe(head2);
  });

  test('a conflicting merge lists the files and abortMerge leaves a clean tree', async () => {
    const r = await conflictSetup();
    const m = await mergeBranch(r.dir, 'trellis/t1/c-v1', 'trellis: merge c', INTERNAL);
    expect(m).toEqual({ ok: false, conflicts: ['same.txt'] });
    await abortMerge(r.dir);
    expect(g(r.dir, 'status', '--porcelain')).toBe('');
  });

  test('mergeInProgress is true only while a merge is unfinished, also in a linked worktree', async () => {
    const r = await conflictSetup();
    const wt = tempWorktreePath(r.dir, 'wt c');
    expect(await mergeInProgress(r.dir)).toBe(false);
    expect((await mergeBranch(r.dir, 'trellis/t1/c-v1', 'trellis: merge c', INTERNAL)).ok).toBe(false);
    expect(await mergeInProgress(r.dir)).toBe(true);
    await abortMerge(r.dir);
    expect(await mergeInProgress(r.dir)).toBe(false);
    expect(await mergeInProgress(wt)).toBe(false);
    expect((await mergeBranch(wt, 'main', 'merge main into c', INTERNAL)).ok).toBe(false);
    expect(await mergeInProgress(wt)).toBe(true);
    expect(await mergeInProgress(r.dir)).toBe(false);
  });

  test('finishMerge refuses while conflict markers remain, then commits once resolved', async () => {
    const r = await conflictSetup();
    const m = await mergeBranch(r.dir, 'trellis/t1/c-v1', 'trellis: merge c', INTERNAL);
    expect(m.ok).toBe(false);
    expect(await finishMerge(r.dir, 'trellis: resolved')).toEqual({ ok: false, conflicts: ['same.txt'] });
    fs.writeFileSync(path.join(r.dir, 'same.txt'), 'resolved\n');
    const done = await finishMerge(r.dir, 'trellis: resolved');
    expect(done.ok).toBe(true);
    if (done.ok) expect(done.commit).toBe(await headCommit(r.dir));
    expect(g(r.dir, 'status', '--porcelain')).toBe('');
    expect(g(r.dir, 'log', '-1', '--format=%s')).toBe('trellis: resolved');
  });

  test('removeWorktree and deleteBranch clean up', async () => {
    const r = await makeTempRepo();
    const wt = tempWorktreePath(r.dir, 'wt r');
    await addWorktree(r.dir, wt, { branch: 'trellis/t1/r-v1', base: r.head! });
    fs.writeFileSync(path.join(wt, 'dirty.txt'), 'uncommitted');
    await removeWorktree(r.dir, wt);
    expect(fs.existsSync(wt)).toBe(false);
    await deleteBranch(r.dir, 'trellis/t1/r-v1');
    expect(g(r.dir, 'branch', '--list', 'trellis/*')).toBe('');
  });

  test('git failures throw GitError with a readable message', async () => {
    const r = await makeTempRepo();
    await expect(deleteBranch(r.dir, 'no/such-branch')).rejects.toBeInstanceOf(GitError);
  });
});

/**
 * A repo whose main and branch trellis/t1/x-v1 changed `file` differently since their common base: `base`, `branch`
 * and `main` are the file's contents (null: the side deleted it). Returns after the internal merge into main conflicted.
 */
async function conflictOn(file: string, base: string | Buffer, branch: string | Buffer | null, main: string | Buffer | null) {
  const r = await makeTempRepo();
  const write = (dir: string, content: string | Buffer | null): void => {
    if (content === null) fs.rmSync(path.join(dir, file));
    else fs.writeFileSync(path.join(dir, file), content);
  };
  write(r.dir, base);
  g(r.dir, 'add', '-A');
  g(r.dir, 'commit', '-m', 'base');
  const wt = tempWorktreePath(r.dir, 'wt x');
  await addWorktree(r.dir, wt, { branch: 'trellis/t1/x-v1', base: await headCommit(r.dir) });
  write(wt, branch);
  await commitAll(wt, 'branch change');
  write(r.dir, main);
  g(r.dir, 'add', '-A');
  g(r.dir, 'commit', '-m', 'main change');
  expect(await mergeBranch(r.dir, 'trellis/t1/x-v1', 'trellis: merge x', INTERNAL)).toEqual({ ok: false, conflicts: [file] });
  return r;
}

describe('finishMerge treats conflicts it cannot check as unresolved (F4)', () => {
  test('leftover conflict markers with CRLF line endings are not resolved', async () => {
    const r = await conflictSetup();
    expect((await mergeBranch(r.dir, 'trellis/t1/c-v1', 'trellis: merge c', INTERNAL)).ok).toBe(false);
    fs.writeFileSync(path.join(r.dir, 'same.txt'), 'main side\r\n=======\r\nbranch side\r\n');
    expect(await finishMerge(r.dir, 'trellis: resolved')).toEqual({ ok: false, conflicts: ['same.txt'] });
    fs.writeFileSync(path.join(r.dir, 'same.txt'), 'main side\r\nbranch side\r\n>>>>>>>\r\n');
    expect(await finishMerge(r.dir, 'trellis: resolved')).toEqual({ ok: false, conflicts: ['same.txt'] });
    expect(await mergeInProgress(r.dir)).toBe(true);
    fs.writeFileSync(path.join(r.dir, 'same.txt'), 'main side\r\nbranch side\r\n');
    expect((await finishMerge(r.dir, 'trellis: resolved')).ok).toBe(true);
  });

  test('a modify/delete conflict is not resolved, whichever side deleted the file', async () => {
    const deletedOnMain = await conflictOn('md.txt', 'base\n', 'branch change\n', null);
    expect(fs.existsSync(path.join(deletedOnMain.dir, 'md.txt'))).toBe(true); // git leaves the modified side, no markers
    expect(await finishMerge(deletedOnMain.dir, 'trellis: resolved')).toEqual({ ok: false, conflicts: ['md.txt'] });
    expect(await mergeInProgress(deletedOnMain.dir)).toBe(true);

    const deletedOnBranch = await conflictOn('md.txt', 'base\n', null, 'main change\n');
    expect(await finishMerge(deletedOnBranch.dir, 'trellis: resolved')).toEqual({ ok: false, conflicts: ['md.txt'] });
  });

  test('a binary conflict is not resolved', async () => {
    const r = await conflictOn('bin.dat', Buffer.from([0, 1, 2, 0, 3]), Buffer.from([0, 1, 2, 0, 7, 7]), Buffer.from([0, 1, 2, 0, 8, 8, 8]));
    expect(await finishMerge(r.dir, 'trellis: resolved')).toEqual({ ok: false, conflicts: ['bin.dat'] });
    fs.writeFileSync(path.join(r.dir, 'bin.dat'), Buffer.from([0, 1, 2, 0, 7, 7])); // even after picking a side
    expect(await finishMerge(r.dir, 'trellis: resolved')).toEqual({ ok: false, conflicts: ['bin.dat'] });
    expect(await mergeInProgress(r.dir)).toBe(true);
  });
});

/** A hook in the repository (shared by all its worktrees) that refuses with a recognisable message. */
function refusingHook(repoDir: string, name: string): void {
  const hook = path.join(repoDir, '.git', 'hooks', name);
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\necho "${name} hook refused" >&2\nexit 1\n`, { mode: 0o755 });
}
/** Commit signing required, with a signing program that does not exist: every signed commit fails. */
function requireBrokenSigning(repoDir: string): void {
  g(repoDir, 'config', 'commit.gpgsign', 'true');
  g(repoDir, 'config', 'gpg.program', path.join(repoDir, 'no-such-gpg'));
}

describe('internal commits and merges skip the user\'s hooks and signing (F5)', () => {
  test('commitAll and an internal mergeBranch succeed despite refusing hooks and broken signing', async () => {
    const r = await makeTempRepo();
    for (const h of ['pre-commit', 'commit-msg', 'pre-merge-commit']) refusingHook(r.dir, h);
    requireBrokenSigning(r.dir);
    const wt = tempWorktreePath(r.dir, 'wt h');
    await addWorktree(r.dir, wt, { branch: 'trellis/t1/h-v1', base: r.head! });
    fs.writeFileSync(path.join(wt, 'h.txt'), 'h');
    expect((await commitAll(wt, 'trellis(h): H')).commit).toMatch(/^[0-9a-f]{40}$/);
    const m = await mergeBranch(r.dir, 'trellis/t1/h-v1', 'trellis: merge h', INTERNAL);
    expect(m.ok).toBe(true);
    expect(g(r.dir, 'log', '-1', '--format=%s')).toBe('trellis: merge h');
    expect(g(r.dir, 'status', '--porcelain')).toBe('');
  });

  test('finishMerge concludes a resolved merge despite refusing hooks and broken signing', async () => {
    const r = await conflictSetup();
    for (const h of ['pre-commit', 'commit-msg', 'pre-merge-commit']) refusingHook(r.dir, h);
    requireBrokenSigning(r.dir);
    expect((await mergeBranch(r.dir, 'trellis/t1/c-v1', 'trellis: merge c', INTERNAL)).ok).toBe(false);
    fs.writeFileSync(path.join(r.dir, 'same.txt'), 'resolved\n');
    expect((await finishMerge(r.dir, 'trellis: resolved')).ok).toBe(true);
    expect(g(r.dir, 'log', '-1', '--format=%s')).toBe('trellis: resolved');
  });

  test('an internal mergeBranch ignores merge.verifySignatures (R2)', async () => {
    const r = await makeTempRepo();
    const wt = tempWorktreePath(r.dir, 'wt v');
    await addWorktree(r.dir, wt, { branch: 'trellis/t1/v-v1', base: r.head! });
    fs.writeFileSync(path.join(wt, 'v.txt'), 'v');
    await commitAll(wt, 'trellis(v): V'); // unsigned
    fs.writeFileSync(path.join(r.dir, 'other.txt'), 'o');
    g(r.dir, 'add', '-A');
    g(r.dir, 'commit', '-m', 'user work');
    g(r.dir, 'config', 'merge.verifySignatures', 'true');
    const m = await mergeBranch(r.dir, 'trellis/t1/v-v1', 'trellis: merge v', INTERNAL);
    expect(m.ok).toBe(true);
    expect(g(r.dir, 'log', '-1', '--format=%s')).toBe('trellis: merge v');
  });

  test('a merge that is not internal (the final merge into the target) still runs the user\'s hooks', async () => {
    const r = await makeTempRepo();
    const wt = tempWorktreePath(r.dir, 'wt f');
    await addWorktree(r.dir, wt, { branch: 'trellis/t1/f-v1', base: r.head! });
    fs.writeFileSync(path.join(wt, 'f.txt'), 'f');
    await commitAll(wt, 'trellis(f): F');
    fs.writeFileSync(path.join(r.dir, 'other.txt'), 'o');
    g(r.dir, 'add', '-A');
    g(r.dir, 'commit', '-m', 'user work'); // so the merge is a real merge commit
    refusingHook(r.dir, 'pre-merge-commit');
    await expect(mergeBranch(r.dir, 'trellis/t1/f-v1', 'trellis: final', { internal: false }))
      .rejects.toThrow('pre-merge-commit hook refused');
    expect(await mergeInProgress(r.dir)).toBe(true); // the caller aborts it
    await abortMerge(r.dir);
    expect(g(r.dir, 'log', '-1', '--format=%s')).toBe('user work');
  });
});

describe('kernel commits leave new build artefacts out (F2)', () => {
  const put = (dir: string, files: Record<string, string>): void => {
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
  };
  const committed = (dir: string): string[] => g(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n');

  test('only the source file is committed; the artefact roots are reported and stay untracked', async () => {
    const r = await makeTempRepo();
    const wt = tempWorktreePath(r.dir, 'wt art');
    await addWorktree(r.dir, wt, { branch: 'trellis/t1/art-v1', base: r.head! });
    put(wt, {
      'a.py': 'print(1)\n', '__pycache__/a.cpython-312.pyc': 'x', 'node_modules/x/index.js': 'x',
      'pkg/sub/__pycache__/b.pyc': 'x', '.pytest_cache/v': 'x', 'tool.pyc': 'x', 'pkg/mod.pyo': 'x',
    });
    const c = await commitAll(wt, 'trellis(art): A');
    expect(c.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(committed(wt)).toEqual(['a.py']);
    expect(c.skipped).toEqual(['.pytest_cache/', '__pycache__/', 'node_modules/', 'pkg/mod.pyo', 'pkg/sub/__pycache__/', 'tool.pyc']);
    expect(g(wt, 'ls-files').split('\n')).toEqual(['README.md', 'a.py']);
    expect(fs.existsSync(path.join(wt, 'node_modules', 'x', 'index.js'))).toBe(true);
    expect(g(wt, 'diff', '--cached', '--name-only')).toBe('');
  });

  test('nothing to commit but artefacts gives commit null', async () => {
    const r = await makeTempRepo();
    const wt = tempWorktreePath(r.dir, 'wt only');
    await addWorktree(r.dir, wt, { branch: 'trellis/t1/only-v1', base: r.head! });
    put(wt, { 'node_modules/dep/index.js': 'x', 'src/__pycache__/m.pyc': 'x' });
    expect(await commitAll(wt, 'nothing')).toEqual({ commit: null, skipped: ['node_modules/', 'src/__pycache__/'] });
    expect(await headCommit(wt)).toBe(r.head);
  });

  test('a large node_modules is neither staged nor hashed into the object store (R5)', async () => {
    const r = await makeTempRepo();
    const wt = tempWorktreePath(r.dir, 'wt big');
    await addWorktree(r.dir, wt, { branch: 'trellis/t1/big-v1', base: r.head! });
    const objects = (): number => {
      const v = Object.fromEntries(g(wt, 'count-objects', '-v').split('\n').map((l) => l.split(': ') as [string, string]));
      return Number(v['count']) + Number(v['in-pack']);
    };
    const before = objects();
    const files: Record<string, string> = { 'src/a.ts': 'a\n', 'src/b.ts': 'b\n' };
    for (let i = 0; i < 2000; i++) files[`node_modules/dep${i % 50}/f${i}.js`] = `module.exports = ${i};\n`;
    put(wt, files);
    const c = await commitAll(wt, 'trellis(big): B');
    expect(c.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(committed(wt)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(c.skipped).toEqual(['node_modules/']);
    // 2 blobs, 1 tree for src, 1 root tree, 1 commit: far below the 2000 files of node_modules.
    expect(objects() - before).toBeLessThanOrEqual(2 + 3);
  });

  test('a tracked file under an artefact directory is still committed when modified', async () => {
    const r = await makeTempRepo();
    put(r.dir, { 'venv/config.txt': 'v1\n' });
    g(r.dir, 'add', '-A');
    g(r.dir, 'commit', '-m', 'vendored venv');
    const wt = tempWorktreePath(r.dir, 'wt venv');
    await addWorktree(r.dir, wt, { branch: 'trellis/t1/venv-v1', base: await headCommit(r.dir) });
    put(wt, { 'venv/config.txt': 'v2\n', 'venv/lib/new.py': 'new\n' });
    const c = await commitAll(wt, 'trellis(venv): update');
    expect(c.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(committed(wt)).toEqual(['venv/config.txt']);
    expect(g(wt, 'show', 'HEAD:venv/config.txt')).toBe('v2');
    expect(c.skipped).toEqual(['venv/']);
  });

  test('finishMerge leaves out artefacts the resolution created but keeps files the merged branch brings', async () => {
    const r = await conflictSetup();
    const wt = tempWorktreePath(r.dir, 'wt c');
    // The branch itself (an agent's own commit) carries a file under node_modules: the merge keeps it.
    put(wt, { 'node_modules/vendored/keep.js': 'keep' });
    g(wt, 'add', '-A');
    g(wt, 'commit', '-m', 'agent vendored a dependency');
    expect((await mergeBranch(r.dir, 'trellis/t1/c-v1', 'trellis: merge c', INTERNAL)).ok).toBe(false);
    put(r.dir, { 'same.txt': 'resolved\n', '__pycache__/t.pyc': 'x', 'node_modules/new/index.js': 'x' });
    expect((await finishMerge(r.dir, 'trellis: resolved')).ok).toBe(true);
    expect(g(r.dir, 'ls-files').split('\n')).toEqual(['README.md', 'node_modules/vendored/keep.js', 'same.txt']);
    expect(g(r.dir, 'status', '--porcelain', '--untracked-files=no')).toBe('');
  });
});

describe('identity fallback', () => {
  let prevGlobal: string | undefined;
  let prevNoSystem: string | undefined;
  let emptyCfg: string;
  beforeEach(() => {
    prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
    emptyCfg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trellis 测试 cfg ')), 'gitconfig');
    fs.writeFileSync(emptyCfg, '');
    process.env.GIT_CONFIG_GLOBAL = emptyCfg;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
  });
  afterEach(() => {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
    fs.rmSync(path.dirname(emptyCfg), { recursive: true, force: true });
  });

  test('commitAll falls back to the Trellis identity when none is configured', async () => {
    const r = await makeTempRepo({ commit: false, identity: false });
    fs.writeFileSync(path.join(r.dir, 'f.txt'), 'f');
    expect((await commitAll(r.dir, 'no identity')).commit).toMatch(/^[0-9a-f]{40}$/);
    expect(g(r.dir, 'log', '-1', '--format=%an <%ae>')).toBe('Trellis <trellis@localhost>');
  });
});

describe('review helpers', () => {
  const put = (dir: string, files: Record<string, string>): void => {
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
  };

  test('worktreeStatus, restoreFiles, removeUntracked and diffText on a real repository', async () => {
    const r = await makeTempRepo();
    put(r.dir, { 'src/a b.txt': 'one\n', 'src/中文.txt': 'zh\n', 'gone.txt': 'g\n', 'staged.txt': 's\n' });
    g(r.dir, 'add', '-A');
    g(r.dir, 'commit', '-m', 'files');
    const base = await headCommit(r.dir);
    expect(await worktreeStatus(r.dir)).toEqual({ modified: [], deleted: [], untracked: [] });

    // Modified (also staged), deleted, new files (one staged, one in a new directory, one in a build artefact directory).
    put(r.dir, { 'src/a b.txt': 'changed\n', 'staged.txt': 'staged change\n', 'new dir/t 1.test.js': 'x', 'src/new.txt': 'n',
      'added.txt': 'a', 'node_modules/pkg/index.js': 'm' });
    fs.rmSync(path.join(r.dir, 'gone.txt'));
    g(r.dir, 'add', 'staged.txt', 'added.txt');
    const st = await worktreeStatus(r.dir);
    expect(st).toEqual({
      modified: ['src/a b.txt', 'staged.txt'], deleted: ['gone.txt'],
      untracked: ['added.txt', 'new dir/t 1.test.js', 'node_modules/', 'src/new.txt'],
    });

    await restoreFiles(r.dir, [...st.modified, ...st.deleted]);
    expect(fs.readFileSync(path.join(r.dir, 'src/a b.txt'), 'utf8')).toBe('one\n');
    expect(fs.readFileSync(path.join(r.dir, 'staged.txt'), 'utf8')).toBe('s\n');
    expect(fs.existsSync(path.join(r.dir, 'gone.txt'))).toBe(true);
    await restoreFiles(r.dir, []);

    await removeUntracked(r.dir, ['added.txt', 'new dir/t 1.test.js', 'src/new.txt']);
    expect(await worktreeStatus(r.dir)).toEqual({ modified: [], deleted: [], untracked: ['node_modules/'] });
    expect(fs.existsSync(path.join(r.dir, 'new dir'))).toBe(false); // emptied by the removal: gone too
    expect(fs.existsSync(path.join(r.dir, 'src', '中文.txt'))).toBe(true);
    await expect(removeUntracked(r.dir, ['../outside.txt'])).rejects.toThrow(/outside/);
    await removeUntracked(r.dir, ['not-there.txt']);

    // diffText: the full stat and the text, capped.
    fs.rmSync(path.join(r.dir, 'node_modules'), { recursive: true });
    put(r.dir,{ 'src/中文.txt': 'zh 改\n', 'big.txt': 'line\n'.repeat(2000) });
    g(r.dir, 'add', '-A');
    g(r.dir, 'commit', '-m', 'more');
    const head = await headCommit(r.dir);
    const d = await diffText(r.dir, base, head, 100_000);
    expect(d.stat).toContain('src/中文.txt');
    expect(d.stat).toContain('big.txt');
    expect(d.stat).toMatch(/2 files changed/);
    expect(d.text).toContain('+zh 改');
    expect(d.truncated).toBe(false);
    const capped = await diffText(r.dir, base, head, 500);
    expect(capped.text).toHaveLength(500);
    expect(capped.truncated).toBe(true);
    expect(capped.stat).toBe(d.stat);
    expect(await diffText(r.dir, head, head, 500)).toEqual({ stat: '', text: '', truncated: false });
  });

  test('ignoredEntries lists ignored files, and wholly ignored directories once', async () => {
    const r = await makeTempRepo();
    put(r.dir, { '.gitignore': '.env\nbuild/\n*.log\n' });
    g(r.dir, 'add', '-A');
    g(r.dir, 'commit', '-m', 'ignore');
    expect(await ignoredEntries(r.dir)).toEqual([]);
    put(r.dir, { '.env': 'x', 'build/a/b.js': 'x', 'src/run.log': 'x', 'src/keep.txt': 'x' });
    expect(await ignoredEntries(r.dir)).toEqual(['.env', 'build/', 'src/run.log']);
  });

  test('unfinishedOperations reports a stopped revert and sequence, and dropUnfinishedOperations ends them without moving HEAD', async () => {
    const r = await makeTempRepo();
    const git = (...args: string[]) => g(r.dir, '-c', 'commit.gpgsign=false', ...args);
    const tryGit = (...args: string[]): void => { try { git(...args); } catch { /* the conflict stops it: wanted */ } };
    expect(await unfinishedOperations(r.dir)).toEqual([]);
    put(r.dir, { 'f.txt': 'one\n' });
    git('add', '-A');
    git('commit', '-q', '-m', 'one');
    const first = await headCommit(r.dir);
    put(r.dir, { 'f.txt': 'two\n' });
    git('commit', '-q', '-am', 'two');
    put(r.dir, { 'f.txt': 'three\n' });
    git('commit', '-q', '-am', 'three');
    const head = await headCommit(r.dir);
    // Reverting two commits that touch the same lines stops on a conflict: a revert head and a sequence in progress.
    tryGit('revert', '--no-edit', `${first}..HEAD~1`, 'HEAD');
    const ops = await unfinishedOperations(r.dir);
    expect(ops).toContain('revert');
    expect(ops).toContain('sequencer');
    await dropUnfinishedOperations(r.dir);
    expect(await unfinishedOperations(r.dir)).toEqual([]);
    expect(await headCommit(r.dir)).toBe(head);
  });
});

test('branchName', () => {
  expect(branchName('0f3a9c2e-1111-2222-3333-444444444444', 'api', 2)).toBe('trellis/0f3a9c2e/api-v2');
});

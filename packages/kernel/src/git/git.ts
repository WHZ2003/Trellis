import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildChildEnv } from '../proc/childEnv.js';

/** A failed git operation; `message` is a human-readable sentence. */
export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitError';
  }
}

export type MergeResult = { ok: true; commit: string } | { ok: false; conflicts: string[] };

interface GitResult { code: number; stdout: string; stderr: string }

const MAX_BUFFER = 16 * 1024 * 1024;
/** A conflict marker line, LF or CRLF (`<<<<<<< ours`, `=======`, `>>>>>>> theirs`). */
const CONFLICT_MARKER = /^(<{7}|={7}|>{7})( |\r?$)/m;
const FALLBACK_IDENTITY = ['-c', 'user.name=Trellis', '-c', 'user.email=trellis@localhost'];
/**
 * Kernel commits and merges on a task's internal `trellis/*` worktrees skip the user's commit hooks and signing:
 * a hook or a signing prompt must not block or fail a headless run. The final merge into the user's branch does
 * not use these.
 */
const NO_SIGNING = ['-c', 'commit.gpgsign=false'];

/**
 * Run git without stdin (nothing can wait for input) and without throwing on a non-zero exit; only a failure to
 * launch git, a kill by signal or output beyond MAX_BUFFER throws.
 */
function git(cwd: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const fail = (why: string): void => reject(new GitError(`could not run git: ${why}`));
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('git', args, {
        cwd,
        env: buildChildEnv(process.env, { GIT_TERMINAL_PROMPT: '0' }, process.platform),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let overflow = false;
    const collect = (into: Buffer[]) => (chunk: Buffer): void => {
      if (overflow) return;
      size += chunk.length;
      if (size > MAX_BUFFER) {
        overflow = true;
        child.kill();
        return;
      }
      into.push(chunk);
    };
    child.stdout?.on('data', collect(out));
    child.stderr?.on('data', collect(err));
    child.on('error', (e) => fail(e.message));
    child.on('close', (code, signal) => {
      if (overflow) return fail(`its output exceeded ${MAX_BUFFER} bytes`);
      if (code === null) return fail(`it was killed by ${signal ?? 'a signal'}`);
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

/** Run git and require exit code 0; returns trimmed stdout. */
async function gitOk(cwd: string, args: string[], what: string): Promise<string> {
  const r = await git(cwd, args);
  if (r.code !== 0) {
    const detail = (r.stderr || r.stdout).trim();
    throw new GitError(`git failed to ${what}${detail ? `: ${detail}` : ''}`);
  }
  return r.stdout.trim();
}

/** `-c` options supplying the Trellis identity only when git has no identity configured. */
async function identityArgs(cwd: string): Promise<string[]> {
  const email = await git(cwd, ['config', '--get', 'user.email']);
  const name = await git(cwd, ['config', '--get', 'user.name']);
  return email.stdout.trim() && name.stdout.trim() ? [] : FALLBACK_IDENTITY;
}

export async function inspectRepo(repo: string): Promise<{ branch: string; head: string }> {
  const inside = await git(repo, ['rev-parse', '--git-dir']);
  if (inside.code !== 0) throw new GitError(`${repo} is not a git repository`);
  const head = await git(repo, ['rev-parse', '--verify', '-q', 'HEAD']);
  if (head.code !== 0) throw new GitError('repository has no commits; make an initial commit first');
  const branch = await git(repo, ['symbolic-ref', '--short', '-q', 'HEAD']);
  if (branch.code !== 0 || !branch.stdout.trim()) {
    throw new GitError('HEAD is detached; check out a branch first');
  }
  const status = await gitOk(repo, ['status', '--porcelain', '--untracked-files=no'], 'read the working tree status');
  if (status.length > 0) {
    throw new GitError('working tree has uncommitted changes to tracked files; commit or stash them first');
  }
  return { branch: branch.stdout.trim(), head: head.stdout.trim() };
}

export async function addWorktree(
  repo: string,
  dir: string,
  at: { branch: string; base: string } | { detachedAt: string },
): Promise<void> {
  const args = 'detachedAt' in at
    ? ['worktree', 'add', '--detach', dir, at.detachedAt]
    : ['worktree', 'add', '-b', at.branch, dir, at.base];
  await gitOk(repo, args, `create worktree at ${dir}`);
}

export async function headCommit(dir: string): Promise<string> {
  return gitOk(dir, ['rev-parse', 'HEAD'], 'read HEAD');
}

/** Commits everything in `dir`, an internal Trellis worktree (no hooks, no signing); null when nothing changed. */
export async function commitAll(dir: string, message: string): Promise<string | null> {
  await gitOk(dir, ['add', '-A'], 'stage changes');
  const staged = await gitOk(dir, ['status', '--porcelain'], 'read the working tree status');
  if (staged.length === 0) return null;
  await gitOk(dir, [...(await identityArgs(dir)), ...NO_SIGNING, 'commit', '--no-verify', '-m', message], 'commit changes');
  return headCommit(dir);
}

async function unmergedFiles(dir: string): Promise<string[]> {
  const out = await gitOk(dir, ['diff', '--name-only', '--diff-filter=U', '-z'], 'list conflicted files');
  return out.split('\0').filter((f) => f.length > 0).sort();
}

/**
 * Merges `branch` into `dir` (`--no-ff`). `internal`: `dir` is a Trellis worktree, so the user's hooks and commit
 * signing are skipped; the final merge into the user's branch passes false and runs them. A merge that conflicts
 * is left in progress; other failures throw (a refusing hook can also leave the merge in progress).
 */
export async function mergeBranch(dir: string, branch: string, message: string,
  opts: { internal: boolean }): Promise<MergeResult> {
  // Nothing new for the target (already merged, or no commits of its own): report current HEAD.
  const upToDate = await git(dir, ['merge-base', '--is-ancestor', branch, 'HEAD']);
  if (upToDate.code === 0) return { ok: true, commit: await headCommit(dir) };

  const merged = await git(dir, [
    ...(await identityArgs(dir)), ...(opts.internal ? NO_SIGNING : []),
    'merge', ...(opts.internal ? ['--no-verify'] : []), '--no-ff', '-m', message, branch,
  ]);
  if (merged.code === 0) return { ok: true, commit: await headCommit(dir) };

  const conflicts = await unmergedFiles(dir);
  if (conflicts.length === 0) {
    const detail = (merged.stderr || merged.stdout).trim();
    throw new GitError(`git failed to merge ${branch}${detail ? `: ${detail}` : ''}`);
  }
  return { ok: false, conflicts };
}

/** The conflicted paths in `dir`, each with the blob of every stage it has (1 base, 2 ours, 3 theirs). */
async function unmergedStages(dir: string): Promise<Map<string, Map<number, string>>> {
  const out = await gitOk(dir, ['ls-files', '-u', '-z'], 'list conflicted files');
  const entries = new Map<string, Map<number, string>>();
  for (const record of out.split('\0')) {
    const tab = record.indexOf('\t'); // "<mode> <blob> <stage>\t<path>"
    if (tab < 0) continue;
    const [, blob, stage] = record.slice(0, tab).split(' ');
    const file = record.slice(tab + 1);
    const stages = entries.get(file) ?? new Map<number, string>();
    entries.set(file, stages);
    if (blob && stage) stages.set(Number(stage), blob);
  }
  return entries;
}

/**
 * True for a conflict that removing text markers cannot resolve, so the kernel never takes it as resolved: one
 * side deleted the file (modify/delete, add/delete), or the conflicting versions are binary.
 */
async function needsMoreThanMarkers(dir: string, stages: Map<number, string>): Promise<boolean> {
  const ours = stages.get(2);
  const theirs = stages.get(3);
  if (!ours || !theirs) return true;
  const numstat = await gitOk(dir, ['diff', '--numstat', ours, theirs], 'compare the conflicting versions');
  return numstat.startsWith('-\t-\t'); // git's binary marker
}

/**
 * Concludes the merge in progress in `dir`, an internal Trellis worktree (no hooks, no signing). Refused while a
 * conflicted text file still holds conflict markers, and always for modify/delete and binary conflicts.
 */
export async function finishMerge(dir: string, message: string): Promise<MergeResult> {
  const stillConflicted: string[] = [];
  for (const [file, stages] of await unmergedStages(dir)) {
    if (await needsMoreThanMarkers(dir, stages)) {
      stillConflicted.push(file);
      continue;
    }
    let text: string;
    try {
      text = fs.readFileSync(path.join(dir, file), 'utf8');
    } catch {
      continue; // the resolution deleted the file: nothing to scan
    }
    if (CONFLICT_MARKER.test(text)) stillConflicted.push(file);
  }
  if (stillConflicted.length > 0) return { ok: false, conflicts: stillConflicted.sort() };

  await gitOk(dir, ['add', '-A'], 'stage the resolved merge');
  await gitOk(dir, [...(await identityArgs(dir)), ...NO_SIGNING, 'commit', '--no-verify', '-m', message], 'commit the merge');
  return { ok: true, commit: await headCommit(dir) };
}

export async function abortMerge(dir: string): Promise<void> {
  await gitOk(dir, ['merge', '--abort'], 'abort the merge');
}

/** True while a merge is unfinished in `dir` (its MERGE_HEAD exists). */
export async function mergeInProgress(dir: string): Promise<boolean> {
  return (await git(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
}

export async function changedFiles(dir: string, base: string, head = 'HEAD'): Promise<string[]> {
  const out = await gitOk(dir, ['diff', '--name-only', '-z', base, head], `diff ${base}..${head}`);
  return out.split('\0').filter((f) => f.length > 0).sort();
}

/** Remove a worktree created by Trellis (forced: discards uncommitted changes in it). */
export async function removeWorktree(repo: string, dir: string): Promise<void> {
  await gitOk(repo, ['worktree', 'remove', '--force', dir], `remove worktree ${dir}`);
}

export async function deleteBranch(repo: string, branch: string): Promise<void> {
  await gitOk(repo, ['branch', '-D', branch], `delete branch ${branch}`);
}

export function branchName(taskId: string, key: string, version: number): string {
  return `trellis/${taskId.slice(0, 8)}/${key}-v${version}`;
}

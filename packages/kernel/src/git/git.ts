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

/** Git printed more than the output buffer holds. */
export class GitOutputOverflow extends GitError {
  constructor(limit: number) {
    super(`could not run git: its output exceeded ${limit} bytes`);
    this.name = 'GitOutputOverflow';
  }
}

export type MergeResult = { ok: true; commit: string } | { ok: false; conflicts: string[] };

export interface GitResult { code: number; stdout: string; stderr: string }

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
export function git(cwd: string, args: string[]): Promise<GitResult> {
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
      if (overflow) return reject(new GitOutputOverflow(MAX_BUFFER));
      if (code === null) return fail(`it was killed by ${signal ?? 'a signal'}`);
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

function gitFailure(what: string, r: GitResult): GitError {
  const detail = (r.stderr || r.stdout).trim();
  return new GitError(`git failed to ${what}${detail ? `: ${detail}` : ''}`);
}

/** Run git and require exit code 0; returns stdout as is (for `-z` lists, whose paths may start with a space). */
async function gitRaw(cwd: string, args: string[], what: string): Promise<string> {
  const r = await git(cwd, args);
  if (r.code !== 0) throw gitFailure(what, r);
  return r.stdout;
}

/** Run git and require exit code 0; returns trimmed stdout. */
async function gitOk(cwd: string, args: string[], what: string): Promise<string> {
  return (await gitRaw(cwd, args, what)).trim();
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

/** The ref HEAD names in `dir` (`refs/heads/<branch>`), or null when HEAD is detached. */
export async function headRef(dir: string): Promise<string | null> {
  const r = await git(dir, ['symbolic-ref', '-q', 'HEAD']);
  if (r.code === 1) return null;
  if (r.code !== 0) throw gitFailure('read HEAD', r);
  return r.stdout.trim() || null;
}

/**
 * Puts HEAD back on `ref` (detached when null), points that at `commit` and resets the index to it (a mixed reset):
 * the working tree is not touched, so files untracked before stay, and what differs from `commit` shows up as changes
 * (and new files) to undo. A merge or cherry-pick left in progress is dropped.
 */
export async function resetHeadTo(dir: string, ref: string | null, commit: string): Promise<void> {
  if (ref) await gitOk(dir, ['symbolic-ref', 'HEAD', ref], `put HEAD back on ${ref}`);
  else await gitOk(dir, ['update-ref', '--no-deref', 'HEAD', commit], `detach HEAD at ${commit}`);
  await gitOk(dir, ['reset', '-q', '--mixed', commit], `reset to ${commit}`);
}

/** A git operation that can be left unfinished in a worktree (a multi-commit cherry-pick or revert is `sequencer`). */
export type GitOperation = 'merge' | 'cherry-pick' | 'revert' | 'rebase' | 'am' | 'sequencer';
const OPERATION_HEADS: readonly [string, GitOperation][] = [['MERGE_HEAD', 'merge'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']];

/** The git operations left unfinished in `dir`'s worktree (a stopped merge, cherry-pick, revert, rebase or am), [] when none. */
export async function unfinishedOperations(dir: string): Promise<GitOperation[]> {
  const out: GitOperation[] = [];
  for (const [ref, op] of OPERATION_HEADS) {
    if ((await git(dir, ['rev-parse', '-q', '--verify', ref])).code === 0) out.push(op);
  }
  const [rebaseMerge, rebaseApply, sequencer] = (await gitOk(dir,
    ['rev-parse', '--git-path', 'rebase-merge', '--git-path', 'rebase-apply', '--git-path', 'sequencer'], 'find the operation state'))
    .split(/\r?\n/).map((p) => path.resolve(dir, p.trim()));
  if (rebaseMerge && fs.existsSync(rebaseMerge)) out.push('rebase');
  if (rebaseApply && fs.existsSync(rebaseApply)) out.push(fs.existsSync(path.join(rebaseApply, 'applying')) ? 'am' : 'rebase');
  if (sequencer && fs.existsSync(sequencer)) out.push('sequencer');
  return out;
}

/**
 * Ends the operations `unfinishedOperations` reports without moving HEAD or touching the working tree: a rebase or am is
 * quit, a cherry-pick or revert sequence is quit, and the merge, cherry-pick and revert heads are deleted. The index may
 * still hold the operation's changes; a reset (`resetHeadTo`) puts it back.
 */
export async function dropUnfinishedOperations(dir: string): Promise<void> {
  const ops = await unfinishedOperations(dir);
  if (ops.includes('rebase')) await git(dir, ['rebase', '--quit']);
  if (ops.includes('am')) await git(dir, ['am', '--quit']);
  if (ops.includes('sequencer')) await git(dir, ['cherry-pick', '--quit']);
  for (const [ref, op] of OPERATION_HEADS) if (ops.includes(op)) await git(dir, ['update-ref', '-d', ref]);
}

/** Directories that only hold generated files: caches, installed dependencies, virtual environments. */
const ARTEFACT_DIRS = new Set(['__pycache__', 'node_modules', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.venv', 'venv']);
const BYTECODE = /\.py[co]$/;
/** Characters of paths passed to one git call (Windows allows 32767 for the whole command line). */
const MAX_PATH_ARGS_CHARS = 8000;

/**
 * What makes `file` (a path relative to the worktree, `/`-separated) a build artefact: its outermost artefact
 * directory (`pkg/__pycache__/`), or the file itself (a `.pyc`/`.pyo` file); null for any other file.
 */
function artefactRoot(file: string): string | null {
  const parts = file.split('/');
  const i = parts.findIndex((p) => ARTEFACT_DIRS.has(p));
  if (i >= 0 && i < parts.length - 1) return `${parts.slice(0, i + 1).join('/')}/`;
  return i >= 0 || BYTECODE.test(file) ? file : null;
}

/**
 * True for a build artefact that commits leave out (see ARTEFACT_DIRS; `.pyc`/`.pyo` files): `path` is relative to the
 * worktree, `/`-separated; a directory ends with `/`.
 */
export const isBuildArtefact = (path: string): boolean => artefactRoot(path) !== null;

/** Staged changes against HEAD (or `against`), renames off: path → status letter (A, M, D, T). */
async function stagedChanges(dir: string, against?: string): Promise<Map<string, string>> {
  const out = await gitRaw(dir, ['diff', '--cached', '--name-status', '--no-renames', '-z', ...(against ? [against] : [])],
    'list the staged changes');
  const fields = out.split('\0'); // "<status>\0<path>\0" per change
  const changes = new Map<string, string>();
  for (let i = 0; i + 1 < fields.length; i += 2) changes.set(fields[i + 1]!, fields[i]!);
  return changes;
}

/** Runs `run` over `paths` in batches that keep every command line short. */
async function inBatches(paths: string[], run: (batch: string[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < paths.length;) {
    const batch: string[] = [];
    for (let chars = 0; i < paths.length && (batch.length === 0 || chars + paths[i]!.length <= MAX_PATH_ARGS_CHARS); i++) {
      batch.push(paths[i]!);
      chars += paths[i]!.length + 3;
    }
    await run(batch);
  }
}

/** `git reset` of exact paths (no pathspec magic). */
const unstage = (dir: string, paths: string[]): Promise<void> =>
  inBatches(paths, (batch) => gitOk(dir, ['--literal-pathspecs', 'reset', '-q', '--', ...batch], 'unstage build artefacts'));

/**
 * For concluding a merge: `git add -A`, then unstages the NEWLY added build artefacts (see ARTEFACT_DIRS;
 * `.pyc`/`.pyo` files), which stay untracked in the worktree; changes to tracked files are always kept. An
 * artefact must be new to `alsoNewTo` (MERGE_HEAD) too, so files a merged branch brings stay. Returns the roots.
 */
async function stageAllButArtefacts(dir: string, what: string, alsoNewTo?: string): Promise<string[]> {
  await gitOk(dir, ['add', '-A'], what);
  const staged = await stagedChanges(dir);
  const vsBranch = alsoNewTo ? await stagedChanges(dir, alsoNewTo) : null;
  const byRoot = new Map<string, string[]>();
  for (const [file, status] of staged) {
    if (status !== 'A' || (vsBranch && vsBranch.get(file) !== 'A')) continue;
    const root = artefactRoot(file);
    if (root === null) continue;
    const files = byRoot.get(root) ?? [];
    if (files.length === 0) byRoot.set(root, files);
    files.push(file);
  }
  for (const [root, files] of byRoot) {
    // A directory with nothing else staged under it is unstaged as a whole, otherwise file by file.
    const leaving = new Set(files);
    const whole = root.endsWith('/') && ![...staged.keys()].some((f) => f.startsWith(root) && !leaving.has(f));
    await unstage(dir, whole ? [root] : files);
  }
  return [...byRoot.keys()].sort();
}

async function hasStagedChanges(dir: string): Promise<boolean> {
  const r = await git(dir, ['diff', '--cached', '--quiet']);
  if (r.code !== 0 && r.code !== 1) throw gitFailure('read the staged changes', r);
  return r.code === 1;
}

/** The untracked, not ignored paths of `dir`: whole directories come back with a trailing `/`, nothing is read. */
async function untrackedPaths(dir: string, ...pathspec: string[]): Promise<string[]> {
  const out = await gitRaw(dir, ['ls-files', '-o', '--exclude-standard', '-z', ...pathspec], 'list untracked files');
  return out.split('\0').filter((f) => f.length > 0);
}

/**
 * The untracked, not ignored files of `dir`, except that a build artefact comes back as its root (`pkg/__pycache__/`,
 * or the `.pyc` file itself) and is never listed inside: a huge `node_modules` is not walked. Sorted, de-duplicated.
 */
async function untrackedEntries(dir: string): Promise<string[]> {
  const out = new Set<string>();
  const consider = (p: string): void => { out.add(artefactRoot(p) ?? p); };
  for (const p of await untrackedPaths(dir, '--directory', '--no-empty-directory')) {
    if (!p.endsWith('/') || artefactRoot(p) !== null) consider(p);
    else for (const file of await untrackedPaths(dir, '--', p)) consider(file); // may hold artefacts deeper down
  }
  return [...out].sort();
}

/**
 * Stages the changes to tracked files (`git add -u`) and every untracked path except build artefacts, which are
 * never handed to git (so a huge `node_modules` is not even hashed). Returns the artefact roots left out.
 */
async function stageNewButArtefacts(dir: string, what: string): Promise<string[]> {
  await gitOk(dir, ['add', '-u'], what);
  const entries = await untrackedEntries(dir);
  const add = entries.filter((p) => artefactRoot(p) === null);
  await inBatches(add, (batch) => gitOk(dir, ['--literal-pathspecs', 'add', '--', ...batch], what));
  return entries.filter((p) => artefactRoot(p) !== null);
}

/**
 * How `dir` differs from its HEAD commit (index and working tree together): tracked files changed (`modified`) or
 * removed (`deleted`), and files HEAD does not have (`untracked`: untracked and not ignored, or newly staged), each a
 * repo-relative, `/`-separated path; a build artefact comes back as its root (see `untrackedEntries`). Sorted.
 */
export async function worktreeStatus(dir: string): Promise<{ modified: string[]; deleted: string[]; untracked: string[] }> {
  const out = await gitRaw(dir, ['diff', 'HEAD', '--name-status', '--no-renames', '-z'], 'read the working tree status');
  const fields = out.split('\0'); // "<status>\0<path>\0" per change
  const modified: string[] = [];
  const deleted: string[] = [];
  const untracked = new Set(await untrackedEntries(dir));
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const status = fields[i]!;
    const file = fields[i + 1]!;
    if (status === 'D') deleted.push(file);
    else if (status === 'A') untracked.add(file); // staged, but HEAD does not have it
    else modified.push(file);
  }
  return { modified: modified.sort(), deleted: deleted.sort(), untracked: [...untracked].sort() };
}

/**
 * The ignored, untracked paths of `dir` under the ignore rules in place now: files, and wholly ignored directories as
 * `dir/` (never walked). Repo-relative, `/`-separated, sorted.
 */
export async function ignoredEntries(dir: string): Promise<string[]> {
  const out = await gitRaw(dir, ['ls-files', '-o', '-i', '--exclude-standard', '--directory', '-z'], 'list ignored files');
  return out.split('\0').filter((f) => f.length > 0).sort();
}

/** Puts tracked files back as HEAD has them, in the index and the working tree (`git checkout HEAD -- <files>`). */
export async function restoreFiles(dir: string, files: string[]): Promise<void> {
  await inBatches(files, (batch) => gitOk(dir, ['--literal-pathspecs', 'checkout', 'HEAD', '--', ...batch], 'restore files'));
}

/**
 * Deletes files HEAD does not have (repo-relative paths, as `worktreeStatus` lists them; a `dir/` entry goes whole):
 * unstaged if they were staged, removed from disk, and directories that become empty on the way up are removed too.
 * A path outside `dir` is refused before anything is touched.
 */
export async function removeUntracked(dir: string, files: string[]): Promise<void> {
  const root = path.resolve(dir);
  const targets = files.map((f) => {
    const abs = path.resolve(root, f);
    const rel = path.relative(root, abs);
    if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new GitError(`refusing to remove ${f}: it is outside ${dir}`);
    }
    return abs;
  });
  await inBatches(files, (batch) => gitOk(dir, ['--literal-pathspecs', 'rm', '--cached', '-r', '-f', '-q', '--ignore-unmatch', '--', ...batch], 'unstage files'));
  for (const abs of targets) {
    fs.rmSync(abs, { recursive: true, force: true });
    for (let d = path.dirname(abs); d !== root && d.startsWith(root); d = path.dirname(d)) {
      try {
        if (fs.readdirSync(d).length > 0) break;
        fs.rmdirSync(d);
      } catch {
        break;
      }
    }
  }
}

/**
 * The changes `from..to`: the full `--stat` and the patch text, cut to `maxChars` (`truncated`). A patch too large for
 * git's output buffer comes back empty and truncated. Both are empty when nothing changed.
 */
export async function diffText(dir: string, from: string, to: string, maxChars: number): Promise<{ stat: string; text: string; truncated: boolean }> {
  const args = ['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff'];
  const stat = (await gitRaw(dir, [...args, '--stat=200', from, to, '--'], `diff ${from}..${to}`)).trimEnd();
  let text: string;
  try {
    text = await gitRaw(dir, [...args, '--no-textconv', from, to, '--'], `diff ${from}..${to}`);
  } catch (e) {
    if (e instanceof GitOutputOverflow) return { stat, text: '', truncated: true };
    throw e;
  }
  return text.length > maxChars ? { stat, text: text.slice(0, maxChars), truncated: true } : { stat, text, truncated: false };
}

/**
 * Commits everything in `dir`, an internal Trellis worktree (no hooks, no signing), except new build artefacts,
 * which stay untracked there. `commit` is null when nothing was left to commit; `skipped` lists the artefact roots.
 */
export async function commitAll(dir: string, message: string): Promise<{ commit: string | null; skipped: string[] }> {
  const skipped = await stageNewButArtefacts(dir, 'stage changes');
  if (!(await hasStagedChanges(dir))) return { commit: null, skipped };
  await gitOk(dir, [...(await identityArgs(dir)), ...NO_SIGNING, 'commit', '--no-verify', '-m', message], 'commit changes');
  return { commit: await headCommit(dir), skipped };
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
    'merge', ...(opts.internal ? ['--no-verify', '--no-verify-signatures'] : []), '--no-ff', '-m', message, branch,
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
 * Concludes the merge in progress in `dir`, an internal Trellis worktree (no hooks, no signing), leaving out build
 * artefacts the resolution created. Refused while a conflicted text file still holds conflict markers, and always
 * for modify/delete and binary conflicts.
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

  await stageAllButArtefacts(dir, 'stage the resolved merge', 'MERGE_HEAD');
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

/**
 * Files changed relative to `base`: committed, staged, unstaged and untracked (not ignored); both paths of a rename.
 * An untracked build artefact comes back as its root (`node_modules/`, see `untrackedEntries`) and is never walked, so
 * an un-ignored dependency tree neither floods the list nor overflows git's output buffer.
 * Repo-relative, `/`-separated, de-duplicated and sorted.
 */
export async function changedFilesSince(dir: string, base: string): Promise<string[]> {
  const tracked = await gitOk(dir, ['diff', '--name-status', '-M', '-z', base], `diff against ${base}`);
  const untracked = await untrackedEntries(dir);
  const files = new Set<string>();
  const parts = tracked.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const status = parts[i] ?? '';
    if (status.length === 0) continue;
    const paths = status[0] === 'R' || status[0] === 'C' ? 2 : 1; // a rename or copy has an old and a new path
    for (const p of parts.slice(i + 1, i + 1 + paths)) if (p) files.add(p);
    i += paths;
  }
  for (const f of untracked) files.add(f);
  return [...files].sort();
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

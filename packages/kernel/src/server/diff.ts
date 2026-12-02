import fs from 'node:fs';
import { git, GitOutputOverflow, isBuildArtefact, type GitResult } from '../git/git.js';
import type { Db } from '../store/db.js';
import { getNode, getTask } from '../store/repo.js';
import type { DiffView } from './apiTypes.js';

export const DIFF_CAP_BYTES = 1024 * 1024;
export const MAX_UNTRACKED = 50;
const DIFF_ARGS = ['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff'];

/** Collects text up to the cap; whatever does not fit is dropped and `truncated` set. */
class Capped {
  private text = '';
  private bytes = 0;
  truncated = false;
  add(s: string): void {
    if (this.truncated || s === '') return;
    const room = DIFF_CAP_BYTES - this.bytes;
    const size = Buffer.byteLength(s);
    if (size <= room) { this.text += s; this.bytes += size; return; }
    // Cut on a character boundary: drop a trailing replacement character from a split code point.
    const cut = Buffer.from(s, 'utf8').subarray(0, room).toString('utf8').replace(/�$/, '');
    this.text += cut;
    this.bytes += Buffer.byteLength(cut);
    this.truncated = true;
  }
  view(): DiffView { return { text: this.text, truncated: this.truncated }; }
}

export type GitRunner = (cwd: string, args: string[]) => Promise<GitResult>;

/**
 * The first MAX_UNTRACKED untracked files of the worktree that are not build artefacts (the ones commits leave out),
 * in git's order, and whether more were left out; null when git cannot list them. Untracked directories come back
 * whole from git, so an artefact directory such as `node_modules/` is skipped without listing its files; any other
 * directory is listed file by file.
 */
async function untrackedFiles(g: GitRunner, cwd: string): Promise<{ files: string[]; more: boolean } | null> {
  const list = async (...extra: string[]): Promise<string[] | null> => {
    const r = await g(cwd, ['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', ...extra]);
    return r.code === 0 ? r.stdout.split('\0').filter((f) => f !== '') : null;
  };
  const top = await list('--directory', '--no-empty-directory');
  if (top === null) return null;
  const files: string[] = [];
  for (const p of top) {
    if (isBuildArtefact(p)) continue;
    for (const f of p.endsWith('/') ? (await list('--', p)) ?? [] : [p]) {
      if (isBuildArtefact(f)) continue;
      if (files.length === MAX_UNTRACKED) return { files, more: true };
      files.push(f);
    }
  }
  return { files, more: false };
}

/**
 * What a node changed. A writable node with a worktree on disk: the worktree against `baseCommit` (committed and
 * uncommitted changes) plus up to 50 untracked files, build artefacts left out (more than that: `truncated`). A
 * read-only node, or a worktree already removed: the committed
 * changes `baseCommit..branch`. Otherwise empty. Null for an unknown node. Output beyond git's buffer is reported as
 * truncated; any other failure to run git throws (it must not look like "no changes").
 *
 * Every git call passes `--no-optional-locks`, so reading a live worktree never takes its `index.lock`.
 * `run` is the git wrapper (a parameter for tests).
 */
export async function nodeDiff(db: Db, nodeId: string, run: GitRunner = git): Promise<DiffView | null> {
  const g = (cwd: string, args: string[]): Promise<GitResult> => run(cwd, ['--no-optional-locks', ...args]);
  const node = getNode(db, nodeId);
  if (!node) return null;
  const out = new Capped();
  const base = node.baseCommit;
  if (base === null) return out.view();

  try {
    if (!node.readOnly && fs.existsSync(node.cwd)) {
      const tracked = await g(node.cwd, [...DIFF_ARGS, base]);
      if (tracked.code === 0) {
        out.add(tracked.stdout);
        const untracked = await untrackedFiles(g, node.cwd);
        for (const f of untracked?.files ?? []) {
          if (out.truncated) break;
          const r = await g(node.cwd, [...DIFF_ARGS, '--no-index', '--', '/dev/null', f]);
          // Exit 1 means "differs", which is the normal case here; an empty file has no diff at all.
          if (r.code <= 1) out.add(r.stdout !== '' ? r.stdout : `diff --git a/${f} b/${f}\nnew file mode 100644\n`);
        }
        if (untracked?.more) out.truncated = true;
        return out.view();
      }
    }
    const task = getTask(db, node.taskId);
    if (node.branch !== null && task) {
      const r = await g(task.repoPath, [...DIFF_ARGS, `${base}..${node.branch}`]);
      if (r.code === 0) out.add(r.stdout);
    }
    return out.view();
  } catch (e) {
    if (e instanceof GitOutputOverflow) return { text: out.view().text, truncated: true };
    throw e;
  }
}

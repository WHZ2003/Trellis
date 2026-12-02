import fs from 'node:fs';
import { git, GitOutputOverflow, type GitResult } from '../git/git.js';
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
 * What a node changed. A writable node with a worktree on disk: the worktree against `baseCommit` (committed and
 * uncommitted changes) plus up to 50 untracked files. A read-only node, or a worktree already removed: the committed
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
        const others = await g(node.cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
        const files = others.code === 0 ? others.stdout.split('\0').filter((f) => f !== '').slice(0, MAX_UNTRACKED) : [];
        for (const f of files) {
          if (out.truncated) break;
          const r = await g(node.cwd, [...DIFF_ARGS, '--no-index', '--', '/dev/null', f]);
          // Exit 1 means "differs", which is the normal case here; an empty file has no diff at all.
          if (r.code <= 1) out.add(r.stdout !== '' ? r.stdout : `diff --git a/${f} b/${f}\nnew file mode 100644\n`);
        }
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

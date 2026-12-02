import fs from 'node:fs';
import { git } from '../git/git.js';
import type { Db } from '../store/db.js';
import { getNode, getTask } from '../store/repo.js';
import type { DiffView } from './apiTypes.js';

export const DIFF_CAP_BYTES = 1024 * 1024;
export const MAX_UNTRACKED = 50;
const NO_COLOR = ['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff'];

/** Collects text up to the cap; whatever does not fit is dropped and `truncated` set. */
class Capped {
  private text = '';
  private bytes = 0;
  truncated = false;
  get full(): boolean { return this.truncated; }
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

const isOverflow = (e: unknown): boolean => e instanceof Error && /exceeded/.test(e.message);

/**
 * What a node changed. A writable node with a worktree on disk: the worktree against `baseCommit` (committed and
 * uncommitted changes) plus up to 50 untracked files. A read-only node, or a worktree already removed: the committed
 * changes `baseCommit..branch`. Otherwise empty. Null for an unknown node.
 */
export async function nodeDiff(db: Db, nodeId: string): Promise<DiffView | null> {
  const node = getNode(db, nodeId);
  if (!node) return null;
  const out = new Capped();
  const base = node.baseCommit;
  if (base === null) return out.view();

  if (!node.readOnly && fs.existsSync(node.cwd)) {
    try {
      const tracked = await git(node.cwd, [...NO_COLOR, base]);
      if (tracked.code === 0) {
        out.add(tracked.stdout);
        const others = await git(node.cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
        const files = others.code === 0 ? others.stdout.split('\0').filter((f) => f !== '').slice(0, MAX_UNTRACKED) : [];
        for (const f of files) {
          if (out.full) break;
          const r = await git(node.cwd, [...NO_COLOR, '--no-index', '--', '/dev/null', f]);
          // Exit 1 means "differs", which is the normal case here; an empty file has no diff at all.
          if (r.code <= 1) out.add(r.stdout !== '' ? r.stdout : `diff --git a/${f} b/${f}\nnew file mode 100644\n`);
        }
        return out.view();
      }
    } catch (e) {
      if (isOverflow(e)) return { text: out.view().text, truncated: true };
    }
  }

  const task = getTask(db, node.taskId);
  if (node.branch !== null && task) {
    try {
      const r = await git(task.repoPath, [...NO_COLOR, `${base}..${node.branch}`]);
      if (r.code === 0) out.add(r.stdout);
    } catch (e) {
      if (isOverflow(e)) return { text: '', truncated: true };
    }
  }
  return out.view();
}

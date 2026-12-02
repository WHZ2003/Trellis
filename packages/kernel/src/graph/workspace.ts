import path from 'node:path';
import { addWorktree, deleteBranch, removeWorktree } from '../git/git.js';

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The directory that holds every worktree of one task. */
export function taskWorktreeRoot(dataDir: string, taskId: string): string {
  return path.join(dataDir, 'wt', taskId.slice(0, 8));
}

/**
 * The worktrees and branches one task created: worktrees live under `<dataDir>/wt/<first 8 chars of taskId>/`,
 * the user's repository only gains the `trellis/` branches and git's worktree registration.
 */
export class TaskWorkspace {
  /** Worktrees still on disk, by node id. */
  private readonly dirs = new Map<string, string>();
  private readonly branches: string[] = [];
  private readonly root: string;

  constructor(private readonly repoPath: string, dataDir: string, taskId: string,
    private readonly notice: (text: string) => void) {
    this.root = taskWorktreeRoot(dataDir, taskId);
  }

  dirFor(key: string, version: number): string {
    return path.join(this.root, `${key}-v${version}`);
  }

  /** Creates the node's worktree at `base`, on the new branch `branch`, or detached when `branch` is null. */
  async create(nodeId: string, dir: string, branch: string | null, base: string): Promise<void> {
    await addWorktree(this.repoPath, dir, branch ? { branch, base } : { detachedAt: base });
    this.dirs.set(nodeId, dir);
    if (branch) this.branches.push(branch);
  }

  /** Removes one node's worktree; a failure is reported and the worktree counts as kept. */
  async drop(nodeId: string): Promise<void> {
    const dir = this.dirs.get(nodeId);
    if (!dir) return;
    try {
      await removeWorktree(this.repoPath, dir);
      this.dirs.delete(nodeId);
    } catch (e) {
      this.notice(`Trellis could not remove the worktree ${dir}: ${errText(e)}`);
    }
  }

  /**
   * Discards one node's work (the user reverted it): removes its worktree, then deletes its branch. Returns what
   * could not be removed; each failure is also reported.
   */
  async discard(nodeId: string, branch: string | null): Promise<string[]> {
    const problems: string[] = [];
    const dir = this.dirs.get(nodeId);
    await this.drop(nodeId);
    if (dir && this.dirs.has(nodeId)) problems.push(`the worktree ${dir}`);
    if (branch) {
      try {
        await deleteBranch(this.repoPath, branch);
        const i = this.branches.indexOf(branch);
        if (i >= 0) this.branches.splice(i, 1);
      } catch (e) {
        this.notice(`Trellis could not delete branch ${branch}: ${errText(e)}`);
        problems.push(`the branch ${branch}`);
      }
    }
    return problems;
  }

  /** Removes every worktree, then deletes every branch of the task (after the final merge). */
  async removeAll(): Promise<void> {
    for (const id of [...this.dirs.keys()]) await this.drop(id);
    for (const b of this.branches) {
      try {
        await deleteBranch(this.repoPath, b);
      } catch (e) {
        this.notice(`Trellis could not delete branch ${b}: ${errText(e)}`);
      }
    }
  }

  get keptWorktrees(): boolean {
    return this.dirs.size > 0;
  }
}

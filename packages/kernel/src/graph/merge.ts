import type { NodeRecord } from '../core/types.js';
import { abortMerge, inspectRepo, mergeBranch } from '../git/git.js';
import type { Db } from '../store/db.js';
import { recordMetric } from '../store/repo.js';

export interface MergeContext { db: Db; taskId: string }
export type ChildMergeResult = { ok: true; commit: string | null } | { ok: false; conflicts: string[] };

/**
 * Merges a child's branch into its parent's worktree (`--no-ff`). A child without a branch (read-only) has
 * nothing to merge. On conflict the merge is aborted so the parent's worktree stays clean, and a
 * `merge_conflict` metric is recorded. Git failures other than conflicts throw `GitError`.
 */
export async function mergeChild(ctx: MergeContext, parent: NodeRecord, child: NodeRecord): Promise<ChildMergeResult> {
  if (!child.branch) return { ok: true, commit: null };
  const r = await mergeBranch(parent.cwd, child.branch, `trellis: merge ${child.key ?? child.id} (${child.title})`);
  if (r.ok) return r;
  await abortMerge(parent.cwd);
  recordMetric(ctx.db, { taskId: ctx.taskId, nodeId: child.id, kind: 'merge_conflict', detail: { files: r.conflicts } });
  return r;
}

/**
 * Merges `branch` into the user's checkout, but only while it still has `expected.branch` checked out at
 * `expected.head` with a clean tree; a conflicting merge is aborted. Returns why it did not merge, or null.
 */
export async function mergeIntoTarget(
  repoPath: string, branch: string, expected: { branch: string; head: string }, message: string,
): Promise<string | null> {
  try {
    const now = await inspectRepo(repoPath);
    if (now.branch !== expected.branch) return `the repository has ${now.branch} checked out instead of ${expected.branch}`;
    if (now.head !== expected.head) return `${expected.branch} has new commits since the task started`;
    const merged = await mergeBranch(repoPath, branch, message);
    if (merged.ok) return null;
    await abortMerge(repoPath);
    return `the merge conflicts in ${merged.conflicts.join(', ')}`;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

import type { NodeRecord } from '../core/types.js';
import { abortMerge, changedFiles, commitAll, finishMerge, inspectRepo, mergeBranch } from '../git/git.js';
import type { Db } from '../store/db.js';
import { getNode, recordMetric, transitionNode, updateNode } from '../store/repo.js';
import type { NodeRunResult } from './nodeRunner.js';
import { buildChildReport, type ChildReport } from './summary.js';

export interface MergeContext { db: Db; taskId: string }
export type ChildMergeResult = { ok: true; commit: string | null } | { ok: false; conflicts: string[] };
export type PassedRun = { nodeId: string; result: Extract<NodeRunResult, { status: 'passed' }> };

const label = (n: NodeRecord): string => n.key ?? n.id.slice(0, 8);
const mergeMessage = (child: NodeRecord): string => `trellis: merge ${label(child)} (${child.title})`;
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Merges a child's branch into its parent's worktree (`--no-ff`). A child without a branch (read-only) has
 * nothing to merge. Uncommitted edits in the parent's worktree are committed first, so a stray edit never makes
 * the merge fail. On conflict the merge is LEFT IN PROGRESS for the parent to resolve and a `merge_conflict`
 * metric is recorded. Git failures other than conflicts throw `GitError`.
 */
export async function mergeChild(ctx: MergeContext, parent: NodeRecord, child: NodeRecord): Promise<ChildMergeResult> {
  if (!child.branch) return { ok: true, commit: null };
  await commitAll(parent.cwd, `trellis(${label(parent)}): parent edits`);
  const r = await mergeBranch(parent.cwd, child.branch, mergeMessage(child));
  if (!r.ok) recordMetric(ctx.db, { taskId: ctx.taskId, nodeId: child.id, kind: 'merge_conflict', detail: { files: r.conflicts } });
  return r;
}

/**
 * Completes a merge the parent was asked to resolve: commits it when no conflict markers remain, otherwise (or
 * when committing fails) aborts it, so the parent's worktree is clean again. Returns the files still conflicted.
 */
async function completeChildMerge(parent: NodeRecord, child: NodeRecord): Promise<ChildMergeResult> {
  try {
    const r = await finishMerge(parent.cwd, mergeMessage(child));
    if (r.ok) return r;
    await abortMerge(parent.cwd);
    return r;
  } catch (e) {
    await abortMerge(parent.cwd).catch(() => undefined);
    throw e;
  }
}

/**
 * Children that passed their gate, merged into their parent one at a time while the parent has no turn running.
 * A conflict stays in progress in the parent's worktree for the parent to resolve in a turn of its own; the queue
 * waits until that merge is completed, or abandoned when the run ends. Every merge ends with the child `done`
 * (summary written) or `failed`, and its report handed to `settled`.
 */
export class ChildMerges {
  private readonly queue: PassedRun[] = [];
  private conflict: PassedRun | null = null;

  constructor(private readonly ctx: MergeContext,
    private readonly settled: (child: NodeRecord, report: ChildReport) => Promise<void>) {}

  push(run: PassedRun): void {
    this.queue.push(run);
  }

  /**
   * Call only while the parent is idle. Completes the conflict the parent was resolving, then merges queued
   * children until none is left (null) or one conflicts: that merge stays in progress and is returned.
   */
  async drain(): Promise<{ key: string; files: string[] } | null> {
    if (this.conflict) {
      const { nodeId, result } = this.conflict;
      this.conflict = null;
      const child = getNode(this.ctx.db, nodeId)!;
      let error: string | null = null;
      try {
        const done = await completeChildMerge(getNode(this.ctx.db, child.parentId!)!, child);
        if (!done.ok) error = `merge conflict unresolved: ${done.conflicts.join(', ')}`;
      } catch (e) {
        error = `merge failed: ${errText(e)}`;
      }
      await this.settle(child, result, error);
    }
    for (let run = this.queue.shift(); run; run = this.queue.shift()) {
      const conflict = await this.merge(run);
      if (conflict) return conflict;
    }
    return null;
  }

  /** The run is ending: a merge still waiting for its resolution is aborted, leaving the parent's worktree clean. */
  async abandon(): Promise<void> {
    if (!this.conflict) return;
    const parent = getNode(this.ctx.db, getNode(this.ctx.db, this.conflict.nodeId)!.parentId!)!;
    this.conflict = null;
    try {
      await abortMerge(parent.cwd);
    } catch (e) {
      throw new Error(`could not abort the merge in ${parent.cwd}: ${errText(e)}`);
    }
  }

  private async merge(run: PassedRun): Promise<{ key: string; files: string[] } | null> {
    const { db } = this.ctx;
    const child = getNode(db, run.nodeId)!;
    if (child.status !== 'verifying') return null;
    let error: string | null = null;
    // Every writing child goes through the merge, even when the kernel had nothing left to commit (the agent may
    // have committed itself); only read-only children (no branch) skip it.
    if (child.branch) {
      try {
        const merged = await mergeChild(this.ctx, getNode(db, child.parentId!)!, child);
        if (!merged.ok) {
          this.conflict = run;
          return { key: label(child), files: merged.conflicts };
        }
      } catch (e) {
        error = `merge failed: ${errText(e)}`;
      }
    }
    await this.settle(child, run.result, error);
    return null;
  }

  private async settle(child: NodeRecord, result: PassedRun['result'], error: string | null): Promise<void> {
    const { db } = this.ctx;
    if (error) {
      const failed = transitionNode(db, child.id, 'failed', { error });
      await this.settled(failed, buildChildReport({ node: failed, finalText: result.finalText, changedFiles: [], gate: result.gate, error, status: 'failed' }));
      return;
    }
    const files = child.branch && child.baseCommit ? await changedFiles(child.cwd, child.baseCommit).catch(() => []) : [];
    const report = buildChildReport({ node: transitionNode(db, child.id, 'done'), finalText: result.finalText, changedFiles: files, gate: result.gate, status: 'done' });
    await this.settled(updateNode(db, child.id, { summary: report.summary }), report);
  }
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

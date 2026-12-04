import type { NodeRecord } from '../core/types.js';
import {
  abortMerge, changedFiles, commitAll, finishMerge, inspectRepo, mergeBranch, mergeInProgress, type MergeResult,
} from '../git/git.js';
import type { Db } from '../store/db.js';
import { getNode, recordMetric, transitionNode, updateNode } from '../store/repo.js';
import { reviewedBySameVendor } from '../review/store.js';
import type { NodeRunResult } from './nodeRunner.js';
import { buildChildReport, reviewLine, type ChildReport } from './summary.js';

export interface MergeContext { db: Db; taskId: string }
/** `conflicts`: the merge is left in progress; `refused`: nothing was committed or merged. */
export type ChildMergeResult =
  | { ok: true; commit: string | null }
  | { ok: false; conflicts: string[] }
  | { ok: false; refused: string };
export type PassedRun = { nodeId: string; result: Extract<NodeRunResult, { status: 'passed' }> };

const label = (n: NodeRecord): string => n.key ?? n.id.slice(0, 8);
const mergeMessage = (child: NodeRecord): string => `trellis: merge ${label(child)} (${child.title})`;
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A merge into a parent worktree that still holds an unfinished merge is refused, and counted as a merge conflict. */
function refuseUnfinished(ctx: MergeContext, child: NodeRecord): ChildMergeResult {
  recordMetric(ctx.db, { taskId: ctx.taskId, nodeId: child.id, kind: 'merge_conflict', detail: { unfinished: true } });
  return { ok: false, refused: 'parent worktree has an unfinished merge' };
}

/**
 * Commits the uncommitted edits in a parent's worktree (build artefacts left out). Call it only while that
 * worktree holds no unfinished merge: committing would conclude that merge, conflict markers and all.
 */
export function commitParentEdits(parent: NodeRecord): Promise<{ commit: string | null; skipped: string[] }> {
  return commitAll(parent.cwd, `trellis(${label(parent)}): parent edits`);
}

/**
 * Merges a child's branch into its parent's worktree (`--no-ff`). A child without a branch (read-only) has
 * nothing to merge. Uncommitted edits in the parent's worktree are committed first, so a stray edit never makes
 * the merge fail; but while the parent's worktree holds an unfinished merge, nothing is committed or merged
 * (committing would conclude that merge, conflict markers and all). On conflict the merge is LEFT IN PROGRESS
 * for the parent to resolve and a `merge_conflict` metric is recorded. Other git failures throw `GitError`.
 */
export async function mergeChild(ctx: MergeContext, parent: NodeRecord, child: NodeRecord): Promise<ChildMergeResult> {
  if (!child.branch) return { ok: true, commit: null };
  if (await mergeInProgress(parent.cwd)) return refuseUnfinished(ctx, child);
  await commitParentEdits(parent);
  const r = await mergeBranch(parent.cwd, child.branch, mergeMessage(child), { internal: true });
  if (!r.ok) recordMetric(ctx.db, { taskId: ctx.taskId, nodeId: child.id, kind: 'merge_conflict', detail: { files: r.conflicts } });
  return r;
}

/** A child's merge into its parent's worktree conflicted: the merge is left in progress there for the parent. */
export interface MergeConflict { parentId: string; key: string; files: string[] }

/**
 * Children that passed their gate, merged into their parent one at a time while that parent has no turn running.
 * Each parent has its own queue. A conflict stays in progress in the parent's worktree for the parent to resolve in
 * a turn of its own; that parent's queue waits until the merge is completed, or abandoned when the run ends, while
 * the queues of other parents go on. Every merge ends with the child `done` (summary written) or `failed`, and its
 * report handed to `settled`.
 */
export class ChildMerges {
  /** Children waiting for their merge, by parent id, in the order they passed. */
  private readonly queues = new Map<string, PassedRun[]>();
  /** The merge each parent is resolving (left in progress in its worktree), by parent id. */
  private readonly conflicts = new Map<string, PassedRun>();
  /** Parents whose unfinished merge could not be aborted: nothing more is merged into them. */
  private readonly unfinished = new Set<string>();

  constructor(private readonly ctx: MergeContext,
    private readonly settled: (child: NodeRecord, report: ChildReport) => Promise<void>) {}

  push(run: PassedRun): void {
    const parentId = getNode(this.ctx.db, run.nodeId)!.parentId!;
    const queue = this.queues.get(parentId);
    if (queue) queue.push(run);
    else this.queues.set(parentId, [run]);
  }

  /**
   * Merges into each parent that `idle` says has no turn running; a parent that has one is left as it is. For each:
   * completes the conflict it was resolving (commit when no markers remain, else abort), then merges its queued
   * children until none is left or one conflicts: that merge stays in progress and is returned, at most one per parent.
   */
  async drain(idle: (parentId: string) => boolean): Promise<MergeConflict[]> {
    const found: MergeConflict[] = [];
    for (const parentId of new Set([...this.conflicts.keys(), ...this.queues.keys()])) {
      if (!idle(parentId)) continue;
      const conflict = await this.drainParent(parentId);
      if (conflict) found.push({ parentId, ...conflict });
    }
    return found;
  }

  /**
   * Takes a child out before its merge (the user reverted it): `dropped` when it was waiting in a queue, `merging`
   * while its merge conflict is in progress (it stays), `none` when it is not here.
   */
  withdraw(nodeId: string): 'dropped' | 'merging' | 'none' {
    for (const run of this.conflicts.values()) if (run.nodeId === nodeId) return 'merging';
    for (const [parentId, queue] of this.queues) {
      const i = queue.findIndex((r) => r.nodeId === nodeId);
      if (i < 0) continue;
      queue.splice(i, 1);
      if (queue.length === 0) this.queues.delete(parentId);
      return 'dropped';
    }
    return 'none';
  }

  /**
   * The parent ended (a node that led a sub-plan, D6): nothing more is merged into it, and a merge left in progress in
   * its worktree for it to resolve is aborted. Throws when that merge could not be aborted.
   */
  async dropParent(parentId: string): Promise<void> {
    this.queues.delete(parentId);
    if (!this.conflicts.delete(parentId)) return;
    await this.abortUnfinished(getNode(this.ctx.db, parentId)!);
  }

  /**
   * The run is ending: every merge still waiting for its parent's resolution is aborted, leaving the parents'
   * worktrees clean. Throws once all were tried, naming the worktrees whose merge could not be aborted.
   */
  async abandon(): Promise<void> {
    const errors: string[] = [];
    for (const parentId of [...this.conflicts.keys()]) {
      this.conflicts.delete(parentId);
      try {
        await this.abortUnfinished(getNode(this.ctx.db, parentId)!);
      } catch (e) {
        errors.push(errText(e));
      }
    }
    if (errors.length > 0) throw new Error(errors.join('; '));
  }

  /**
   * One idle parent: completes the conflict it was resolving, then merges its queue until it is empty (null) or a
   * merge conflicts (returned; it waits in the parent's worktree).
   */
  private async drainParent(parentId: string): Promise<{ key: string; files: string[] } | null> {
    const pending = this.conflicts.get(parentId);
    if (pending) {
      this.conflicts.delete(parentId);
      const child = getNode(this.ctx.db, pending.nodeId)!;
      const parent = getNode(this.ctx.db, parentId)!;
      let error: string | null = null;
      try {
        const done = await finishMerge(parent.cwd, mergeMessage(child));
        if (!done.ok) error = `merge conflict unresolved: ${done.conflicts.join(', ')}`;
      } catch (e) {
        error = `merge failed: ${errText(e)}`;
      }
      if (error) {
        try {
          await this.abortUnfinished(parent);
        } catch (e) {
          error += `; ${errText(e)}`;
        }
      }
      await this.settle(child, pending.result, error);
    }
    const queue = this.queues.get(parentId);
    if (!queue) return null;
    for (let run = queue.shift(); run; run = queue.shift()) {
      const conflict = await this.merge(run);
      if (conflict) return conflict;
    }
    if (queue.length === 0 && this.queues.get(parentId) === queue) this.queues.delete(parentId);
    return null;
  }

  /** Aborts the merge in progress in the parent's worktree, if any. A failed abort is remembered for that parent. */
  private async abortUnfinished(parent: NodeRecord): Promise<void> {
    try {
      if (await mergeInProgress(parent.cwd)) await abortMerge(parent.cwd);
    } catch (e) {
      this.unfinished.add(parent.id);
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
      const parent = getNode(db, child.parentId!)!;
      try {
        const merged = this.unfinished.has(parent.id) ? refuseUnfinished(this.ctx, child) : await mergeChild(this.ctx, parent, child);
        if (!merged.ok && 'refused' in merged) error = merged.refused;
        else if (!merged.ok) {
          this.conflicts.set(parent.id, run);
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
    const review = reviewLine(result.review, reviewedBySameVendor(db, child.id));
    const common = { finalText: result.finalText, gate: result.gate, skippedArtefacts: result.skipped, ...(review === undefined ? {} : { review }) };
    if (error) {
      const failed = transitionNode(db, child.id, 'failed', { error });
      await this.settled(failed, buildChildReport({ ...common, node: failed, changedFiles: [], error, status: 'failed' }));
      return;
    }
    const files = child.branch && child.baseCommit ? await changedFiles(child.cwd, child.baseCommit).catch(() => []) : [];
    const report = buildChildReport({ ...common, node: transitionNode(db, child.id, 'done'), changedFiles: files, status: 'done' });
    await this.settled(updateNode(db, child.id, { summary: report.summary }), report);
  }
}

/**
 * Why the user's checkout cannot take `branch` now, or null: it must have no unfinished merge (the user's own, which
 * nothing here may touch) and still have `expected.branch` checked out at `expected.head` with a clean tree. Checked
 * before the final merge is offered for approval, and again by `mergeIntoTarget` right before it merges.
 */
export async function targetMergeProblem(
  repoPath: string, branch: string, expected: { branch: string; head: string },
): Promise<string | null> {
  try {
    if (await mergeInProgress(repoPath)) {
      return `your repository has an unfinished merge; finish or abort it, then merge ${branch} yourself`;
    }
    const now = await inspectRepo(repoPath);
    if (now.branch !== expected.branch) return `the repository has ${now.branch} checked out instead of ${expected.branch}`;
    if (now.head !== expected.head) return `${expected.branch} has new commits since the task started`;
    return null;
  } catch (e) {
    return errText(e);
  }
}

/**
 * Merges `branch` into the user's checkout with the user's own hooks and signing, but only while
 * `targetMergeProblem` finds nothing. A conflicting merge, or one a hook or signing failure left unfinished, is
 * aborted; a merge the user left unfinished is not touched at all. Returns why it did not merge, or null.
 */
export async function mergeIntoTarget(
  repoPath: string, branch: string, expected: { branch: string; head: string }, message: string,
): Promise<string | null> {
  try {
    const problem = await targetMergeProblem(repoPath, branch, expected);
    if (problem) return problem;
    let merged: MergeResult;
    try {
      merged = await mergeBranch(repoPath, branch, message, { internal: false });
    } catch (e) {
      // The tree was clean before, so a merge in progress now is ours.
      if (await mergeInProgress(repoPath).catch(() => false)) await abortMerge(repoPath).catch(() => undefined);
      throw e;
    }
    if (merged.ok) return null;
    await abortMerge(repoPath);
    return `the merge conflicts in ${merged.conflicts.join(', ')}`;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

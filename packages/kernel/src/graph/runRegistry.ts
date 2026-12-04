import type { NodeRecord } from '../core/types.js';
import { isTerminal } from '../core/stateMachine.js';
import { checkPolicy, renderPolicyEvidence } from '../gate/policy.js';
import { changedFilesSince } from '../git/git.js';
import { beat, grantLeases, lineage, liveLeases, releaseLeases } from '../registry/store.js';
import { roleOrDefault } from '../roles/store.js';
import { inTransaction } from '../store/changes.js';
import type { Db } from '../store/db.js';
import { getNode, listNodes, recordMetric } from '../store/repo.js';

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A task's registry wiring: status leases, ownership leases and the done gate's permission and ownership check. */
export class RunRegistry {
  private readonly db: Db;
  private readonly taskId: string;
  private readonly now: () => number;
  private readonly notice: (t: string) => void;
  private readonly caseInsensitive: boolean;

  constructor(o: { db: Db; taskId: string; now: () => number; notice: (t: string) => void; caseInsensitive: boolean }) {
    this.db = o.db;
    this.taskId = o.taskId;
    this.now = o.now;
    this.notice = o.notice;
    this.caseInsensitive = o.caseInsensitive;
  }

  /**
   * Renews the status lease of every node of the task that is not over, work and review nodes alike, while this run is
   * live: not only those with a run in flight. The master works as long as the kernel waits for its children, and a child
   * that passed stays `verifying` (working) until its merge, which waits while the master has a turn; its leases must
   * keep protecting its paths meanwhile. A node that stops being renewed (the kernel died or hung) reads as lost once its
   * lease runs out.
   */
  heartbeat(): void {
    try {
      const nodes = listNodes(this.db, this.taskId).filter((n) => !isTerminal(n.status));
      beat(this.db, nodes, this.now());
    } catch { /* a failing heartbeat must not break the run; the lease just runs out */ }
  }

  /** A fresh status lease for one node (a review node as its round starts); trouble here only lets the lease run out. */
  beatOne(nodeId: string): void {
    try {
      const n = getNode(this.db, nodeId);
      if (n) beat(this.db, [n], this.now());
    } catch { /* the lease just runs out */ }
  }

  /** Gives the node a fresh status lease and its ownership leases; each overlap with a live lease is told once and counted. */
  claim(node: NodeRecord): void {
    try {
      const at = this.now();
      const found = inTransaction(this.db, () => {
        beat(this.db, [node], at);
        return grantLeases(this.db, node, at, this.caseInsensitive);
      });
      const keyOf = (id: string): string => { const n = getNode(this.db, id); return n?.key ?? id.slice(0, 8); };
      for (const o of found) {
        const a = keyOf(o.nodeA);
        const b = keyOf(o.nodeB);
        recordMetric(this.db, { taskId: this.taskId, nodeId: o.nodeB, kind: 'ownership_overlap',
          detail: { nodeA: a, nodeB: b, kind: o.kind, patternA: o.patternA, patternB: o.patternB } });
        this.notice(`Nodes "${a}" and "${b}" both claim ${o.patternA} / ${o.patternB}; one of them may undo the other's work. Pause or revert one of them, or let them finish and check the merge.`);
      }
    } catch (e) {
      this.notice(`Trellis could not record the ownership of node ${node.key ?? node.id.slice(0, 8)}: ${errText(e)}`);
    }
  }

  /** Ends the ownership of every node that is over (failed, canceled, done or reverted); releasing twice does nothing. */
  releaseEnded(): void {
    try {
      const at = this.now();
      for (const n of listNodes(this.db, this.taskId)) if (isTerminal(n.status)) releaseLeases(this.db, n.id, at);
    } catch { /* leases of a lost node stop counting anyway */ }
  }

  /** The task is over: no lease of it stays open. */
  releaseAll(): void {
    try {
      const at = this.now();
      for (const n of listNodes(this.db, this.taskId)) releaseLeases(this.db, n.id, at);
    } catch { /* nothing more can be done */ }
  }

  /** D7: the done gate's permission and ownership check; evidence text, or null when it passes (or does not apply). */
  async policyFor(node: NodeRecord): Promise<string | null> {
    if (node.readOnly || !node.baseCommit) return null;
    const files = await changedFilesSince(node.cwd, node.baseCommit);
    const { role } = roleOrDefault(this.db, node.role);
    const leases = liveLeases(this.db, node.taskId, this.now()).filter((l) => l.kind === 'path');
    const { ancestors, descendants } = lineage(this.db, node.id);
    const keyOf = new Map(listNodes(this.db, node.taskId).map((n) => [n.id, n.key ?? n.id.slice(0, 8)]));
    const violations = checkPolicy({
      files, writablePaths: role.writablePaths, roleName: role.name, caseInsensitive: this.caseInsensitive,
      ownPaths: leases.filter((l) => l.nodeId === node.id).map((l) => l.pattern),
      foreign: leases.filter((l) => l.nodeId !== node.id && !ancestors.has(l.nodeId) && !descendants.has(l.nodeId)).map((l) => ({ key: keyOf.get(l.nodeId) ?? l.nodeId, pattern: l.pattern })),
    });
    return violations.length === 0 ? null : renderPolicyEvidence(violations, role.name, role.writablePaths);
  }
}

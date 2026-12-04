import type { NodeKind, NodeStatus } from '../core/types.js';

export interface GraphLimits {
  maxDepth: number; maxFanout: number; maxTotalNodes: number; autoMaxFanout: number; autoMaxTotal: number;
  maxParallel: number; gateFixMax: number; stallThreshold: number; maxReplans: number; maxMasterRounds: number;
  planNudges: number; finishNudges: number; checkTimeoutMs: number; barrier: boolean;
  /** How often the kernel renews the status leases of running nodes (ms). */
  heartbeatMs: number;
  /** How long a channel_ask may wait for the copy of the owner's session to answer (ms). */
  askTimeoutMs: number;
  /** New nodes deeper than this need the user's approval (§7.4); `maxDepth` is the hard limit. */
  autoMaxDepth: number;
}

export const DEFAULT_LIMITS: GraphLimits = {
  maxDepth: 1, maxFanout: 8, maxTotalNodes: 16, autoMaxFanout: 4, autoMaxTotal: 8, maxParallel: 2,
  gateFixMax: 2, stallThreshold: 3, maxReplans: 2, maxMasterRounds: 30, planNudges: 2, finishNudges: 2,
  checkTimeoutMs: 600_000, barrier: true, heartbeatMs: 60_000, askTimeoutMs: 300_000, autoMaxDepth: 1,
};

/**
 * `kind`: a review node (§10) runs inside the slot of the node it reviews, which stays in its run meanwhile: it holds
 * no slot, never holds up its parent's wake-up and is never started by the scheduler. `holdsSlot`, when given, says
 * whether the node holds a parallel slot instead of its status (D7: a node that leads a sub-plan holds one only while
 * its turn or its gate runs); its parent's barrier still goes by its status.
 */
export interface SchedNode {
  id: string; parentId: string | null; status: NodeStatus; dependsOn: string[]; superseded: boolean; kind: NodeKind;
  holdsSlot?: boolean;
}

/** Children that hold a parallel slot and the barrier. A `paused` child holds neither: the user decides when it goes on (R10). */
const ACTIVE: ReadonlySet<NodeStatus> = new Set<NodeStatus>(['running', 'verifying', 'waiting_input']);

const isWork = (x: SchedNode): boolean => x.kind !== 'review';
const isActive = (x: SchedNode): boolean => isWork(x) && !x.superseded && ACTIVE.has(x.status);

/** Queued work nodes, not superseded, every dependency present and done (cap not considered). */
function startable(nodes: SchedNode[], within: SchedNode[]): SchedNode[] {
  const done = new Set(nodes.filter((x) => x.status === 'done').map((x) => x.id));
  return within.filter((x) => isWork(x) && !x.superseded && x.status === 'queued' && x.dependsOn.every((d) => done.has(d)));
}

/** Ids of queued nodes that may start now, in array order, filling the free parallel slots. */
export function readyToStart(nodes: SchedNode[], maxParallel: number): string[] {
  const busy = nodes.filter((x) => x.parentId !== null && (x.holdsSlot ?? isActive(x))).length;
  const free = Math.max(0, maxParallel - busy);
  return startable(nodes, nodes).slice(0, free).map((x) => x.id);
}

export function wakeReason(
  parentId: string, nodes: SchedNode[], pendingReports: number, barrier: boolean,
): 'reports' | 'idle' | null {
  const children = nodes.filter((x) => x.parentId === parentId && isWork(x));
  const quiet = !children.some(isActive) && startable(nodes, children).length === 0;
  if (pendingReports > 0) return !barrier || quiet ? 'reports' : null;
  return quiet ? 'idle' : null;
}

export interface StallState { count: number; replans: number }

export function nextStall(
  s: StallState, round: { childrenFinishedDone: number; mergedCommits: number; agentLooping: boolean },
): StallState {
  const progressed = (round.childrenFinishedDone > 0 || round.mergedCommits > 0) && !round.agentLooping;
  return { ...s, count: progressed ? 0 : s.count + 1 };
}

export const isStalled = (s: StallState, threshold: number): boolean => s.count >= threshold;

export const afterReplan = (s: StallState): StallState => ({ count: 0, replans: s.replans + 1 });

/**
 * Whether new nodes need the user's approval (§7.4): read-only ones never do; others when they take the parent's
 * children, the task's nodes or (with `depthAfter`, their depth) the depth beyond the automatic limits.
 */
export function needsApproval(
  add: { readOnly: boolean }, ctx: { fanoutAfter: number; totalAfter: number; depthAfter?: number; limits: GraphLimits },
): boolean {
  if (add.readOnly) return false;
  return ctx.fanoutAfter > ctx.limits.autoMaxFanout || ctx.totalAfter > ctx.limits.autoMaxTotal
    || (ctx.depthAfter !== undefined && ctx.depthAfter > ctx.limits.autoMaxDepth);
}

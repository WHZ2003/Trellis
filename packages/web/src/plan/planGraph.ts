import type { NodeView, PlanSpec } from '@trellis/api';
import type { GraphEdge } from '../graph/layout';

/** Placeholder ids of plan nodes that do not exist yet; the kernel's node ids never start with this. */
export const PENDING_PREFIX = 'plan:';
export const isPendingId = (id: string): boolean => id.startsWith(PENDING_PREFIX);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface PlanDetail { plan: PlanSpec; estimateUsd: number | null; errors: string[] }

/** Reads a plan_review request's `detail` (`{ plan, estimateUsd, errors? }`); null when it carries no plan. */
export function parsePlanDetail(detail: unknown): PlanDetail | null {
  if (!isObject(detail) || !isObject(detail.plan) || !Array.isArray(detail.plan.nodes)) return null;
  return {
    plan: detail.plan as unknown as PlanSpec,
    estimateUsd: typeof detail.estimateUsd === 'number' ? detail.estimateUsd : null,
    errors: Array.isArray(detail.errors) ? detail.errors.filter((e): e is string => typeof e === 'string') : [],
  };
}

/**
 * The plan as graph material: one 'pending' node per plan node under the node that submitted the plan (`parentId`; the
 * master when there is none or it is not a live node) with dispatch edges, and a depends_on edge
 * from each node to what it depends on (a key of the plan, or of an existing live node). Null without a master.
 */
export function pendingGraph(plan: PlanSpec, nodes: NodeView[], parentId: string | null = null): { nodes: NodeView[]; edges: GraphEdge[] } | null {
  const master = nodes.find((n) => n.parentId === null && !n.superseded);
  if (!master) return null;
  const owner = (parentId === null ? undefined : nodes.find((n) => n.id === parentId && !n.superseded)) ?? master;
  // A plan sent back for a duplicate key still has both rows; only the first is drawn.
  const specs = plan.nodes.filter((s, i) => plan.nodes.findIndex((o) => o.key === s.key) === i);
  const pending: NodeView[] = specs.map((spec) => ({
    id: PENDING_PREFIX + spec.key, key: spec.key, title: spec.title, parentId: owner.id, depth: owner.depth + 1,
    role: spec.role ?? 'worker', vendor: spec.vendor ?? owner.vendor, model: spec.model ?? null, effort: null, status: 'pending', version: 1,
    kind: 'work', superseded: false, stale: false, readOnly: spec.readOnly === true, mayDelegate: spec.mayDelegate === true, dependsOn: [], gateAttempts: 0, owns: { paths: [], interfaces: [] }, overlaps: [], lost: false, costUsd: null,
    durationMs: null, hasOpenRequest: false,
  }));
  const planIds = new Set(pending.map((n) => n.id));
  const live = new Map(nodes.filter((n) => !n.superseded && n.key !== null).map((n) => [n.key as string, n.id]));
  const edges: GraphEdge[] = pending.map((n) => ({ from: owner.id, to: n.id, kind: 'dispatch' as const }));
  for (const spec of specs) {
    for (const dep of spec.dependsOn ?? []) {
      const to = planIds.has(PENDING_PREFIX + dep) ? PENDING_PREFIX + dep : live.get(dep);
      if (to !== undefined) edges.push({ from: PENDING_PREFIX + spec.key, to, kind: 'depends_on' });
    }
  }
  return { nodes: pending, edges };
}

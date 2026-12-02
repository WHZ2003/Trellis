import type { AgentEvent, Vendor } from '../core/types.js';
import { computeNodeMetrics } from '../run/metrics.js';
import type { Db } from '../store/db.js';
import type { PlanSpec } from './plan.js';

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

/** Cost of every past child node (any task, done, depth >= 1) that reported one, by vendor. */
function pastCosts(db: Db): Map<string, number[]> {
  const rows = db.prepare(`SELECT n.id AS id, n.vendor AS vendor, e.payload_json AS payload
    FROM nodes n JOIN events e ON e.node_id = n.id
    WHERE n.status = 'done' AND n.depth >= 1 AND e.kind = 'usage'
    ORDER BY n.rowid, e.seq`).all() as { id: string; vendor: string; payload: string }[];
  const usage = new Map<string, { vendor: string; events: AgentEvent[] }>();
  for (const r of rows) {
    const node = usage.get(r.id) ?? { vendor: r.vendor, events: [] };
    node.events.push(JSON.parse(r.payload) as AgentEvent);
    usage.set(r.id, node);
  }
  const costs = new Map<string, number[]>();
  for (const { vendor, events } of usage.values()) {
    const cost = computeNodeMetrics(events, 0, 0).costUsd;
    if (cost !== null) costs.set(vendor, [...(costs.get(vendor) ?? []), cost]);
  }
  return costs;
}

/**
 * What the plan will probably cost: for each node, the median cost of past child nodes of its vendor (the node's
 * own, else `defaultVendor`), summed. Null when a node's vendor has no history, or the plan is not well formed.
 */
export function estimatePlanUsd(db: Db, plan: PlanSpec, defaultVendor: Vendor): number | null {
  const nodes: unknown = (plan as { nodes?: unknown } | null | undefined)?.nodes;
  if (!Array.isArray(nodes)) return null;
  const costs = pastCosts(db);
  let total = 0;
  for (const n of nodes) {
    if (typeof n !== 'object' || n === null) return null;
    const vendor = (n as { vendor?: unknown }).vendor ?? defaultVendor;
    const history = typeof vendor === 'string' ? costs.get(vendor) : undefined;
    if (!history) return null;
    total += median(history);
  }
  return total;
}

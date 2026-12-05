import type { NodeRecord, TaskRecord, Vendor } from '../core/types.js';
import { estimatePlanUsd } from '../graph/estimate.js';
import type { ApprovalKind } from '../graph/human.js';
import type { PlanSpec } from '../graph/plan.js';
import { listOverlaps, statusRecord } from '../registry/store.js';
import { countEntries } from '../memory/store.js';
import type { Db } from '../store/db.js';
import { getTask, listEdges, listHumanRequests, listNodes, listTasks, type HumanRequestRecord } from '../store/repo.js';
import type { HumanRequestView, NodeView, TaskListEntry, TaskSnapshot, TaskSummary } from './apiTypes.js';

interface NodeStats { costUsd: number | null; firstAt: string | null; lastAt: string | null }

/** Cost and event span per node of one task, from SQL (no event is parsed beyond the usage cost). */
function nodeStats(db: Db, taskId: string): Map<string, NodeStats> {
  const stats = new Map<string, NodeStats>();
  const spans = db.prepare(`SELECT e.node_id AS id, MIN(e.at) AS firstAt, MAX(e.at) AS lastAt
    FROM events e JOIN nodes n ON n.id = e.node_id WHERE n.task_id = ? GROUP BY e.node_id`)
    .all(taskId) as { id: string; firstAt: string; lastAt: string }[];
  for (const s of spans) stats.set(s.id, { costUsd: null, firstAt: s.firstAt, lastAt: s.lastAt });
  const costs = db.prepare(`SELECT e.node_id AS id, SUM(json_extract(e.payload_json, '$.costUsd')) AS cost
    FROM events e JOIN nodes n ON n.id = e.node_id WHERE n.task_id = ? AND e.kind = 'usage'
    GROUP BY e.node_id`).all(taskId) as { id: string; cost: number | null }[];
  for (const c of costs) { const s = stats.get(c.id); if (s) s.costUsd = c.cost; }
  return stats;
}

const sum = (xs: (number | null)[]): number | null =>
  xs.reduce<number | null>((acc, x) => (x === null ? acc : (acc ?? 0) + x), null);

function summarize(task: TaskRecord, nodes: NodeRecord[], supersededIds: Set<string>, costUsd: number | null): TaskSummary {
  // Progress counts the workers' current versions: neither the master, superseded versions nor review nodes.
  const current = nodes.filter((n) => n.parentId !== null && n.kind !== 'review' && !supersededIds.has(n.id));
  return { id: task.id, title: task.title, status: task.status, createdAt: task.createdAt, finishedAt: task.finishedAt,
    costUsd, doneNodes: current.filter((n) => n.status === 'done').length, totalNodes: current.length, archivedAt: task.archivedAt };
}

const supersededOf = (nodes: NodeRecord[]): Set<string> =>
  new Set(nodes.flatMap((n) => (n.supersedes === null ? [] : [n.supersedes])));

/** Every task, newest first, with progress and cost; `running`: the tasks this service runs. */
export function listTaskSummaries(db: Db, running: readonly string[] = []): TaskListEntry[] {
  const costRows = db.prepare(`SELECT n.task_id AS id, SUM(json_extract(e.payload_json, '$.costUsd')) AS cost
    FROM events e JOIN nodes n ON n.id = e.node_id WHERE e.kind = 'usage' GROUP BY n.task_id`)
    .all() as { id: string; cost: number | null }[];
  const costs = new Map(costRows.map((r) => [r.id, r.cost]));
  return listTasks(db).map((t) => {
    const nodes = listNodes(db, t.id);
    return { ...summarize(t, nodes, supersededOf(nodes), costs.get(t.id) ?? null), live: running.includes(t.id) };
  });
}

const toRequestView = (r: HumanRequestRecord): HumanRequestView => ({ id: r.id, nodeId: r.nodeId, kind: r.kind,
  approvalKind: r.approvalKind as ApprovalKind | null, detail: r.detail, status: r.status, createdAt: r.createdAt });

function parsePlan(json: string | null): PlanSpec | null {
  if (json === null) return null;
  try { return JSON.parse(json) as PlanSpec; } catch { return null; }
}

/** Estimated cost: the plan under review when one is open, else the accepted plan, else null. */
function estimate(db: Db, task: TaskRecord, nodes: NodeRecord[], open: HumanRequestRecord[]): number | null {
  const master = nodes.find((n) => n.parentId === null);
  const vendor: Vendor = master && master.vendor !== 'fake' ? master.vendor : 'claude';
  const review = open.find((r) => r.kind === 'plan_review');
  const reviewPlan = review ? (review.detail as { plan?: PlanSpec } | null)?.plan : undefined;
  const plan = reviewPlan ?? parsePlan(task.planJson);
  return plan ? estimatePlanUsd(db, plan, vendor) : null;
}

/** A node is stale when a node it depends on got a newer version after the node finished. */
function staleIds(nodes: NodeRecord[], dependsOn: Map<string, string[]>): Set<string> {
  const successors = new Map<string, NodeRecord[]>();
  for (const n of nodes) if (n.supersedes !== null) successors.set(n.supersedes, [...(successors.get(n.supersedes) ?? []), n]);
  const newestAfter = (id: string, since: number, seen = new Set<string>()): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    return (successors.get(id) ?? []).some((s) => Date.parse(s.createdAt) >= since || newestAfter(s.id, since, seen));
  };
  const stale = new Set<string>();
  for (const n of nodes) {
    if (n.finishedAt === null) continue;
    const since = Date.parse(n.finishedAt);
    if ((dependsOn.get(n.id) ?? []).some((d) => newestAfter(d, since))) stale.add(n.id);
  }
  return stale;
}

/** Everything the page shows of one task; undefined for an unknown task. `live`: this service runs the task now. */
export function taskSnapshot(db: Db, taskId: string, live: boolean): TaskSnapshot | undefined {
  const task = getTask(db, taskId);
  if (!task) return undefined;
  const nodes = listNodes(db, taskId);
  const edges = listEdges(db, taskId);
  const open = listHumanRequests(db, taskId, 'open');
  const stats = nodeStats(db, taskId);
  const superseded = supersededOf(nodes);
  const dependsOn = new Map<string, string[]>();
  for (const e of edges) if (e.kind === 'depends_on') dependsOn.set(e.from, [...(dependsOn.get(e.from) ?? []), e.to]);
  const stale = staleIds(nodes, dependsOn);
  const nowMs = Date.now();
  const keyOf = new Map(nodes.map((n) => [n.id, n.key ?? n.id.slice(0, 8)]));
  const overlaps = new Map<string, Set<string>>();
  for (const o of listOverlaps(db, taskId, nowMs)) {
    (overlaps.get(o.nodeA) ?? overlaps.set(o.nodeA, new Set()).get(o.nodeA)!).add(keyOf.get(o.nodeB)!);
    (overlaps.get(o.nodeB) ?? overlaps.set(o.nodeB, new Set()).get(o.nodeB)!).add(keyOf.get(o.nodeA)!);
  }
  const withRequest = new Set(open.flatMap((r) => (r.nodeId === null ? [] : [r.nodeId])));

  const views: NodeView[] = nodes.map((n) => {
    const s = stats.get(n.id);
    const end = s ? Date.parse(n.finishedAt ?? s.lastAt!) : 0;
    return { id: n.id, key: n.key, title: n.title, parentId: n.parentId, depth: n.depth, role: n.role, kind: n.kind, vendor: n.vendor,
      model: n.model, effort: n.effort, status: n.status, version: n.version, superseded: superseded.has(n.id), stale: stale.has(n.id),
      readOnly: n.readOnly, mayDelegate: n.mayDelegate, dependsOn: dependsOn.get(n.id) ?? [], gateAttempts: n.gateAttempts,
      costUsd: s?.costUsd ?? null, durationMs: s ? end - Date.parse(s.firstAt!) : null, hasOpenRequest: withRequest.has(n.id),
      owns: n.owns, overlaps: [...(overlaps.get(n.id) ?? [])], lost: statusRecord(db, n, nowMs).lost };
  });
  const cost = sum(views.map((v) => v.costUsd));
  return {
    task: { ...summarize(task, nodes, superseded, cost), repoPath: task.repoPath, targetBranch: task.targetBranch,
      error: task.error, mergedToTarget: task.mergedToTarget, memoryCount: countEntries(db, { visibleTo: taskId, statuses: ['active'] }),
      vendors: task.vendors },
    nodes: views,
    edges: edges.map((e) => ({ from: e.from, to: e.to, kind: e.kind })),
    requests: open.map(toRequestView),
    estimateUsd: estimate(db, task, nodes, open),
    live,
  };
}

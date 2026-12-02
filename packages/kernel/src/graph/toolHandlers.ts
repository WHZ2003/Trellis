import type { NodeRecord, Vendor } from '../core/types.js';
import type { ToolHandlers, ToolReply } from '../mcp/toolServer.js';
import type { Db } from '../store/db.js';
import { addEdge, createNode, listNodes, setTaskPlan, transitionNode } from '../store/repo.js';
import { requestApproval, type HumanChannel } from './human.js';
import { validatePlan, type PlanSpec } from './plan.js';
import { renderBrief } from './prompts.js';
import type { GraphLimits } from './scheduler.js';

export interface FinishRequest { outcome: 'done' | 'failed'; summary: string }

/**
 * Run state the handlers share with the orchestrator loop. Handlers only record decisions here (and create
 * nodes in the database); the loop acts on them after the master's turn ends.
 */
export interface RunState {
  planAccepted: boolean;
  finish: FinishRequest | null;
  /** Nodes created during the master turn in flight; they may start only after that turn ends. */
  fresh: Set<string>;
}

export interface HandlerContext {
  db: Db; taskId: string; masterId: string; human: HumanChannel; limits: GraphLimits;
  masterVendor: Vendor; vendors: Vendor[]; models: Partial<Record<Vendor, string>>; state: RunState;
}

const NOT_YET: ToolReply = { ok: false, text: 'not available yet' };

/** Ids of nodes that a newer version replaces. */
export function supersededIds(nodes: NodeRecord[]): Set<string> {
  return new Set(nodes.flatMap((n) => (n.supersedes ? [n.supersedes] : [])));
}

export function createToolHandlers(ctx: HandlerContext): ToolHandlers {
  let reviewing = false;
  return {
    async planSubmit(nodeId, plan) {
      if (reviewing) return { ok: false, text: 'a plan is already being reviewed; wait for its result' };
      reviewing = true;
      try {
        return await planSubmit(ctx, nodeId, plan);
      } finally {
        reviewing = false;
      }
    },
    taskFinish: async (nodeId, a) => taskFinish(ctx, nodeId, a),
    nodeAdd: async () => NOT_YET,
    nodeMessage: async () => NOT_YET,
    nodeRerun: async () => NOT_YET,
    askHuman: async () => NOT_YET,
    reportProgress: async () => NOT_YET,
  };
}

async function planSubmit(ctx: HandlerContext, nodeId: string, plan: PlanSpec): Promise<ToolReply> {
  const { db, taskId, masterId, state, limits } = ctx;
  if (nodeId !== masterId) return { ok: false, text: 'only the master agent can submit the plan' };
  if (state.finish) return { ok: false, text: 'task_finish was already accepted; end your turn' };
  if (state.planAccepted) return { ok: false, text: 'a plan was already accepted; use node_add' };

  const existing = listNodes(db, taskId);
  const check = validatePlan(plan, {
    parentDepth: 0,
    existingKeys: existing.flatMap((n) => (n.key ? [n.key] : [])),
    existingChildCount: existing.filter((n) => n.parentId === masterId).length,
    existingNodeCount: existing.length,
    limits: { maxDepth: limits.maxDepth, maxFanout: limits.maxFanout, maxTotalNodes: limits.maxTotalNodes, vendors: ctx.vendors },
  });
  if (!check.ok) {
    return {
      ok: false,
      text: ['The plan was rejected. Fix these problems and call plan_submit again:', ...check.errors.map((e) => `- ${e}`)].join('\n'),
    };
  }

  // Approval comes first: a refused plan leaves nothing behind and can be resubmitted as is.
  if (!(await requestApproval(db, taskId, ctx.human, 'plan', describePlan(plan)))) {
    return { ok: false, text: 'The plan was not approved. Revise it and call plan_submit again.' };
  }
  createQueuedChildren(ctx, plan, existing);
  setTaskPlan(db, taskId, JSON.stringify(plan));
  state.planAccepted = true;
  return {
    ok: true,
    text: `Plan accepted with ${plan.nodes.length} node(s): ${plan.nodes.map((n) => n.key).join(', ')}. End your turn now; you will be woken when the nodes have results.`,
  };
}

/** Creates the approved plan's nodes as queued children of the master, with dispatch and depends_on edges. */
function createQueuedChildren(ctx: HandlerContext, plan: PlanSpec, existing: NodeRecord[]): void {
  const { db, taskId, masterId } = ctx;
  db.transaction((): void => {
    const idByKey = new Map<string, string>(existing.flatMap((n) => (n.key ? [[n.key, n.id] as [string, string]] : [])));
    const created = plan.nodes.map((spec) => {
      const vendor = spec.vendor ?? ctx.masterVendor;
      const siblings = plan.nodes.filter((o) => o !== spec).map((o) => ({ key: o.key, title: o.title, goal: o.goal }));
      const node = createNode(db, {
        taskId, parentId: masterId, role: spec.role ?? 'general-engineer', vendor,
        model: spec.model ?? ctx.models[vendor] ?? null, brief: renderBrief(spec, siblings), cwd: '',
        key: spec.key, title: spec.title, depth: 1, readOnly: spec.readOnly ?? false, doneCommands: spec.doneCommands,
      });
      idByKey.set(spec.key, node.id);
      addEdge(db, { taskId, from: masterId, to: node.id, kind: 'dispatch' });
      ctx.state.fresh.add(node.id);
      return node;
    });
    plan.nodes.forEach((spec, i) => {
      for (const dep of spec.dependsOn ?? []) {
        const to = idByKey.get(dep);
        if (to) addEdge(db, { taskId, from: created[i]!.id, to, kind: 'depends_on' });
      }
    });
    for (const n of created) {
      transitionNode(db, n.id, 'approved');
      transitionNode(db, n.id, 'queued');
    }
  })();
}

function describePlan(plan: PlanSpec): string {
  const lines = plan.nodes.map((n) => {
    const deps = n.dependsOn?.length ? `; after ${n.dependsOn.join(', ')}` : '';
    return `- ${n.key}: ${n.title} (${n.readOnly ? 'read-only' : 'writes code'}${deps})`;
  });
  return [`Plan with ${plan.nodes.length} node(s):`, ...lines].join('\n');
}

async function taskFinish(ctx: HandlerContext, nodeId: string,
  a: { outcome: 'done' | 'failed'; summary: string }): Promise<ToolReply> {
  const { db, taskId, masterId, state } = ctx;
  if (nodeId !== masterId) return { ok: false, text: 'only the master agent can finish the task' };
  if (state.finish) return { ok: false, text: 'task_finish was already accepted; end your turn' };
  if (a.outcome === 'done') {
    const nodes = listNodes(db, taskId);
    const superseded = supersededIds(nodes);
    const open = nodes.filter((n) => n.id !== masterId && !superseded.has(n.id) && n.status !== 'done');
    if (open.length > 0) {
      return {
        ok: false,
        text: `The task cannot finish as done while these nodes are not done: ${open.map((n) => `${n.key ?? n.id} (${n.status})`).join(', ')}. Wait for their reports, deal with the failures, or finish with outcome "failed".`,
      };
    }
  }
  state.finish = { outcome: a.outcome, summary: a.summary };
  return { ok: true, text: 'Finish accepted. End your turn now.' };
}

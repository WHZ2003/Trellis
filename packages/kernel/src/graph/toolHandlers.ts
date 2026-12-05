import { canTransition } from '../core/stateMachine.js';
import type { LedgerEntry, NodeRecord, NodeStatus, Vendor } from '../core/types.js';
import type { ChannelBroker, PendingNotes } from '../channels/broker.js';
import type { ToolHandlers, ToolReply } from '../mcp/toolServer.js';
import type { MemoryRun } from '../memory/service.js';
import type { ReviewRunner } from '../review/runner.js';
import { buildCard, getCard, lookup, putCard } from '../registry/store.js';
import { cleanOwns } from '../registry/globs.js';
import { effortProblem, modelProblem } from '../models/catalog.js';
import { listRoutes, noticeDroppedEffort, resolveNodeSettings, roleOrDefault, workerRoles, type DroppedEffort } from '../roles/store.js';
import type { AgentCard } from '../registry/types.js';
import { DEFAULT_ROLE } from '../roles/types.js';
import type { ModelCatalog } from '../server/apiTypes.js';
import type { Db } from '../store/db.js';
import { inTransaction } from '../store/changes.js';
import {
  addEdge, appendLedger, createNode, getNode, listEdges, listNodes, recordMetric, repointDependencies, setTaskPlan,
  transitionNode, updateNode,
} from '../store/repo.js';
import { estimatePlanUsd } from './estimate.js';
import {
  requestApproval, requestPlanReview, unlessAborted, type HumanChannel, type HumanContext, type PlanReview,
} from './human.js';
import type { Delivery, HumanFlow, Outcome } from './humanFlow.js';
import { applyRoleDefaults, doneCommandsErrors, validatePlan, type PlanSpec } from './plan.js';
import { chatAnswer, renderBrief, renderDecision, renderLookupReply, tag } from './prompts.js';
import type { Parents, ParentState } from './parents.js';
import { needsApproval, type GraphLimits } from './scheduler.js';

export type { FinishRequest, ParentState } from './parents.js';

export interface HandlerContext {
  db: Db; taskId: string; masterId: string; human: HumanChannel; limits: GraphLimits;
  /** The task's default model and effort per vendor (§5.3). */
  masterVendor: Vendor; vendors: Vendor[]; models: Partial<Record<Vendor, string>>; efforts: Partial<Record<Vendor, string>>;
  /** The models and efforts new values (plans, node_add, node_rerun) are checked against. */
  catalog: ModelCatalog;
  /** The run state of every parent node, one each. */
  parents: Parents;
  /** The node leads a sub-plan of its own (§7.8): it has a parent state and is not the root. */
  isDelegating(nodeId: string): boolean;
  /** The run's abort signal (the run is stopping). */
  signal: AbortSignal;
  /** The signal of the node's turn in flight (aborted when it has none): a node's requests to the human end with it. */
  turnSignal: (nodeId: string) => AbortSignal;
  /**
   * R9: in an interactive run (`human.headless === false`), where the node's requests other than `permission` go;
   * they do not hold up its turn. Null in a headless run, whose requests are answered at once.
   */
  flow: HumanFlow | null;
  notice: (text: string) => void;
  /** The clock (ms); defaults to Date.now. Tests inject one. */
  now?: () => number;
  /** Roles whose route was ignored and already noticed in this run. */
  toldRoutes?: Set<string>;
  /** Dropped efforts already noticed in this run (`noticeDroppedEffort`); the run shares it with its review nodes. */
  toldEfforts?: Set<string>;
  /** The run's shared memory; without it the memory tools say so and hooks answer nothing. */
  memory?: MemoryRun;
  /** The run's question broker (`channel_ask`) and the notes owed to nodes; without a broker the tool says so. */
  channels?: ChannelBroker;
  notes?: PendingNotes;
  /** The run's review runner (`review_submit`); without it the tool says so. */
  review?: ReviewRunner;
}

const FINISHED: ToolReply = { ok: false, text: 'task_finish was already accepted; end your turn' };
const NODE_FINISHED: ToolReply = { ok: false, text: 'node_finish was already accepted; end your turn' };
/** D6: a node that leads a sub-plan, in its own finish gate, changes its sub-plan no more. */
const GATE: ToolReply = { ok: false, text: 'you are finishing; fix the failing check yourself or finish as failed' };
/** The tool with which a parent ends: the master the task, a node that leads a sub-plan its part. */
const finishTool = (ps: ParentState): string => (ps.root ? 'task_finish' : 'node_finish');
/** Why a parent can change its plan no more (it is in its finish gate, or it finished), or null. */
const sealed = (ps: ParentState): ToolReply | null => (ps.gate ? GATE : ps.finish ? (ps.root ? FINISHED : NODE_FINISHED) : null);
/** R9: the immediate replies of requests that wait for the user without holding up the turn. */
export const SUBMITTED: ToolReply = { ok: true, text: "Submitted for the user's review. End your turn now; you will be woken with the decision." };
export const QUESTION_SENT: ToolReply = { ok: true, text: 'Your question was sent to the user. End your turn now; you will be resumed with the answer.' };
const APPROVAL_NEEDED: ToolReply = { ok: true, text: "This needs the user's approval. End your turn now; you will be woken with the decision." };
const DECIDE = 'Decide yourself, state the assumption in your final summary, and continue.';
/** What the master hears when its deferred request ended without a decision. */
const lapsed = (what: string, next: string, error?: string): Delivery =>
  ({ text: tag('kernel', error === undefined ? `The ${what} expired without a decision. ${next}` : `The ${what} failed: ${error}. ${next}`) });
const noChild = (key: string): ToolReply => ({ ok: false, text: `you have no child node with key "${key}"` });
const keysOf = (nodes: NodeRecord[]): string[] => nodes.flatMap((n) => (n.key ? [n.key] : []));
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** A request of node `nodeId` to the human, bound to that node's turn in flight. */
const asking = (ctx: HandlerContext, nodeId: string): HumanContext =>
  ({ taskId: ctx.taskId, nodeId, signal: ctx.turnSignal(nodeId) });
/** The reply when a request expired before it was answered. */
const expired = (ctx: HandlerContext, what: string): ToolReply => ({
  ok: false, text: ctx.signal.aborted ? 'the run is stopping; no answer will come' : `the ${what} expired because your turn ended`,
});

/** Ids of nodes that a newer version replaces. */
export function supersededIds(nodes: NodeRecord[]): Set<string> {
  return new Set(nodes.flatMap((n) => (n.supersedes ? [n.supersedes] : [])));
}

/**
 * The parent's work children, latest version of each. A review node (§10) is never one: it hangs under the node it
 * reviews but is no part of the plan, so it counts against no limit, takes no message or rerun and is no dependency.
 */
function currentChildren(nodes: NodeRecord[], parentId: string): NodeRecord[] {
  const superseded = supersededIds(nodes);
  return nodes.filter((n) => n.parentId === parentId && n.kind !== 'review' && !superseded.has(n.id));
}

const findChild = (ctx: HandlerContext, parentId: string, key: string): NodeRecord | undefined =>
  currentChildren(listNodes(ctx.db, ctx.taskId), parentId).find((n) => n.key === key);

function baseHandlers(ctx: HandlerContext): ToolHandlers {
  /** The parents whose plan is being reviewed: each parent has one review at a time. */
  const reviewing = new Set<string>();
  return {
    async planSubmit(nodeId, plan) {
      if (ctx.flow) return submitForReview(ctx, ctx.flow, nodeId, plan);
      if (reviewing.has(nodeId)) return { ok: false, text: 'a plan is already being reviewed; wait for its result' };
      reviewing.add(nodeId);
      try {
        return await planSubmit(ctx, nodeId, plan);
      } finally {
        reviewing.delete(nodeId);
      }
    },
    taskFinish: async (nodeId, a) => taskFinish(ctx, nodeId, a),
    nodeFinish: async (nodeId, a) => nodeFinish(ctx, nodeId, a),
    nodeAdd: async (nodeId, plan) => nodeAdd(ctx, nodeId, plan),
    nodeMessage: async (nodeId, a) => nodeMessage(ctx, nodeId, a),
    nodeRerun: async (nodeId, a) => nodeRerun(ctx, nodeId, a),
    askHuman: async (nodeId, a) => askHuman(ctx, nodeId, a.question),
    reportProgress: async (nodeId, entry) => reportProgress(ctx, nodeId, entry),
    permission: async (nodeId, a, signal) => permission(ctx, nodeId, a, signal),
    memorySearch: async (nodeId, a) => ctx.memory ? ctx.memory.tools.search(nodeId, a) : NO_MEMORY,
    memoryGet: async (nodeId, a) => ctx.memory ? ctx.memory.tools.get(nodeId, a) : NO_MEMORY,
    memoryWrite: async (nodeId, a) => ctx.memory ? ctx.memory.tools.write(nodeId, a) : NO_MEMORY,
    decisionConfirm: async (nodeId, a) => ctx.memory ? ctx.memory.tools.confirm(nodeId, a) : NO_MEMORY,
    registryLookup: async (nodeId, a) => registryLookup(ctx, a),
    channelAsk: async (nodeId, a) => ctx.channels ? ctx.channels.ask(nodeId, a) : { ok: false, text: 'Questions between nodes are not available in this run.' },
    reviewSubmit: async (nodeId, a) => ctx.review ? ctx.review.submit(nodeId, a) : { ok: false, text: 'Review is not available in this run.' },
    hook: async (nodeId, body) => ctx.memory ? ctx.memory.hook(nodeId, body) : {},
  };
}

/** `registry_lookup`: the owner of what the query names, with its card wrapped as data. */
function registryLookup(ctx: HandlerContext, a: { query: string }): ToolReply {
  const query = typeof a?.query === 'string' ? a.query : '';
  return { ok: true, text: renderLookupReply(query, lookup(ctx.db, ctx.taskId, query, (ctx.now ?? Date.now)(), process.platform === 'win32')) };
}

const NO_MEMORY: ToolReply = { ok: false, text: 'Shared memory is not available in this run.' };

/**
 * The tool handlers of a run. Every successful reply of a tool other than `permission` carries the memory the kernel
 * could not steer into the node's turn (`takePending`), then the notes owed to the node (`ctx.notes`), each after a blank line.
 */
export function createToolHandlers(ctx: HandlerContext): ToolHandlers {
  const h = baseHandlers(ctx);
  const memory = ctx.memory;
  const wrap = <A extends unknown[]>(f: (nodeId: string, ...a: A) => Promise<ToolReply>) =>
    async (nodeId: string, ...a: A): Promise<ToolReply> => {
      const r = await f(nodeId, ...a);
      if (!r.ok) return r;
      const extra = [memory?.takePending(nodeId) ?? null, ctx.notes?.take(nodeId) ?? null].filter((t): t is string => t !== null);
      return extra.length === 0 ? r : { ok: true, text: [r.text, ...extra].join('\n\n') };
    };
  return {
    planSubmit: wrap(h.planSubmit), nodeAdd: wrap(h.nodeAdd), nodeMessage: wrap(h.nodeMessage), nodeRerun: wrap(h.nodeRerun),
    taskFinish: wrap(h.taskFinish), nodeFinish: wrap(h.nodeFinish), askHuman: wrap(h.askHuman), reportProgress: wrap(h.reportProgress),
    permission: h.permission,
    memorySearch: wrap(h.memorySearch), memoryGet: wrap(h.memoryGet), memoryWrite: wrap(h.memoryWrite),
    registryLookup: wrap(h.registryLookup), decisionConfirm: wrap(h.decisionConfirm), channelAsk: wrap(h.channelAsk),
    reviewSubmit: wrap(h.reviewSubmit),
    hook: h.hook,
  };
}

type PlanCheck = { ok: true; nodes: NodeRecord[]; children: number } | { ok: false; errors: string[]; reply: ToolReply };

/** The plan with its nodes' role defaults applied: what is checked, shown to the user and created. */
const withRoleDefaults = (ctx: HandlerContext, plan: PlanSpec): PlanSpec =>
  applyRoleDefaults(plan, new Map(workerRoles(ctx.db).map((r) => [r.name, r])));

/**
 * Validates `plan` as new children of `parentId` against the database as it is now. New keys must be unused in
 * the task; dependencies may name only nodes of this plan or the parent's existing children (never the parent).
 */
function checkPlan(ctx: HandlerContext, parentId: string, plan: PlanSpec, tool: 'plan_submit' | 'node_add'): PlanCheck {
  const { limits } = ctx;
  const nodes = listNodes(ctx.db, ctx.taskId);
  const children = currentChildren(nodes, parentId);
  // Review nodes count against no plan limit; their keys stay taken, so a plan node never shares one.
  const work = nodes.filter((n) => n.kind !== 'review');
  const routes = listRoutes(ctx.db);
  const check = validatePlan(plan, {
    parentDepth: nodes.find((n) => n.id === parentId)!.depth,
    existingKeys: keysOf(nodes), dependableKeys: keysOf(children),
    existingChildCount: children.length, existingNodeCount: work.length,
    limits: { maxDepth: limits.maxDepth, maxFanout: limits.maxFanout, maxTotalNodes: limits.maxTotalNodes, vendors: ctx.vendors },
    roles: workerRoles(ctx.db).map((r) => r.name),
    catalog: ctx.catalog, settingsFor: (n) => resolveNodeSettings(n, routes, ctx),
  });
  if (check.ok) return { ok: true, nodes: work, children: children.length };
  const what = tool === 'plan_submit' ? 'The plan was' : 'The new nodes were';
  return {
    ok: false, errors: check.errors,
    reply: { ok: false, text: [`${what} rejected. Fix these problems and call ${tool} again:`, ...check.errors.map((e) => `- ${e}`)].join('\n') },
  };
}

/**
 * A parent's plan (the master's, or the sub-plan of a node that leads one, §7.8) goes to the human for review with the
 * parent's own node id while the call waits (headless runs, where it is approved at once and counted as
 * `auto_approval`; with a person reviewing, R9, see `submitForReview`). They approve it, possibly edited, or ask the
 * parent to revise it (the reply is their feedback, tagged as theirs). An approved plan is checked again before any
 * node exists: an edit that breaks the plan rules goes back to the human with the problems, and the call keeps waiting.
 */
async function planSubmit(ctx: HandlerContext, nodeId: string, submitted: PlanSpec): Promise<ToolReply> {
  const { db } = ctx;
  const plan = withRoleDefaults(ctx, submitted);
  const ps = ctx.parents.get(nodeId);
  if (!ps) return { ok: false, text: 'only the master agent can submit the plan' };
  const early = planClosed(ps);
  if (early) return early;
  const first = checkPlan(ctx, nodeId, plan, 'plan_submit');
  if (!first.ok) return first.reply;

  let candidate = plan;
  let errors: string[] | undefined;
  for (;;) {
    let review: PlanReview | null;
    try {
      review = await requestPlanReview(db, ctx.human, asking(ctx, nodeId), candidate,
        estimatePlanUsd(db, candidate, ctx.masterVendor), errors);
    } catch (e) {
      return { ok: false, text: `the plan review failed: ${errText(e)}` };
    }
    if (review === null) return expired(ctx, 'plan review');
    if (review.decision === 'revise') return { ok: false, text: tag('user', review.feedback) };
    // The task may have changed while the review was pending: check against the database as it is now.
    const late = planClosed(ps);
    if (late) return late;
    const check = checkPlan(ctx, nodeId, review.plan, 'plan_submit');
    if (check.ok) {
      acceptPlan(ctx, nodeId, review.plan, check.nodes, true);
      return { ok: true, text: acceptedText(review.plan, canonical(review.plan) !== canonical(plan), 'End your turn now; you will be woken when the nodes have results.') };
    }
    if (ctx.human.headless) return check.reply; // nobody to show the problems to
    candidate = review.plan;
    errors = check.errors;
  }
}

/** Why no plan can be submitted any more, or null. */
const planClosed = (ps: ParentState): ToolReply | null =>
  sealed(ps) ?? (ps.planAccepted ? { ok: false, text: 'a plan was already accepted; use node_add' } : null);

/**
 * R9: with a person reviewing, the checked plan goes to them and the call returns at once. Their decision reaches
 * the parent as its next turn: see `settleReview`.
 */
function submitForReview(ctx: HandlerContext, flow: HumanFlow, nodeId: string, submitted: PlanSpec): ToolReply {
  const plan = withRoleDefaults(ctx, submitted);
  const ps = ctx.parents.get(nodeId);
  if (!ps) return { ok: false, text: 'only the master agent can submit the plan' };
  const early = planClosed(ps);
  if (early) return early;
  if (flow.pending(nodeId, 'plan')) return { ok: false, text: 'a plan is already being reviewed; wait for its result' };
  const first = checkPlan(ctx, nodeId, plan, 'plan_submit');
  if (!first.ok) return first.reply;
  openReview(ctx, flow, nodeId, plan, plan);
  return SUBMITTED;
}

function openReview(ctx: HandlerContext, flow: HumanFlow, nodeId: string, submitted: PlanSpec, candidate: PlanSpec, errors?: string[]): void {
  flow.open(nodeId, 'plan',
    (c) => requestPlanReview(ctx.db, ctx.human, c, candidate, estimatePlanUsd(ctx.db, candidate, ctx.masterVendor), errors),
    (o) => settleReview(ctx, flow, nodeId, submitted, o));
}

/**
 * In the loop: the user's decision on the plan, for the master's next turn. An approved plan is checked again
 * against the task as it is now before any node exists; an edit that breaks the rules goes back to the user with
 * the problems (R3), and the master hears nothing yet.
 */
function settleReview(ctx: HandlerContext, flow: HumanFlow, nodeId: string, submitted: PlanSpec, o: Outcome<PlanReview>): Delivery | null {
  const again = 'Submit the plan again with plan_submit.';
  if (!('value' in o)) return lapsed('plan review', again, 'error' in o ? o.error : undefined);
  const review = o.value;
  if (review.decision === 'revise') {
    return { text: renderDecision('The user reviewed your plan and asked you to revise it:', review.feedback, `Revise the plan. ${again}`) };
  }
  // The parent called task_finish (node_finish) meanwhile: it still hears the decision (R11), but nothing is created.
  const ps = ctx.parents.get(nodeId);
  if (!ps) return null;
  if (ps.finish) return { text: renderDecision('The user reviewed your plan:', 'Approved.', `You had already called ${finishTool(ps)}, so the plan was not used. ${again}`) };
  if (planClosed(ps)) return null;
  const check = checkPlan(ctx, nodeId, review.plan, 'plan_submit');
  if (!check.ok) {
    openReview(ctx, flow, nodeId, submitted, review.plan, check.errors);
    return null;
  }
  acceptPlan(ctx, nodeId, review.plan, check.nodes, false);
  const edited = canonical(review.plan) !== canonical(submitted);
  return {
    text: renderDecision('The user reviewed your plan:', 'Approved.',
      acceptedText(review.plan, edited, 'The nodes start now. End your turn; you will be woken when they have results.')),
  };
}

/** JSON with object keys sorted, to tell whether the person changed the plan. */
const canonical = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'object' && x !== null && !Array.isArray(x)
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));

/**
 * Creates the approved plan's nodes and, for the master, stores the plan as the task's, in one transaction (a sub-plan
 * is not the task's plan). `fresh`: during the parent's turn.
 */
function acceptPlan(ctx: HandlerContext, nodeId: string, plan: PlanSpec, existing: NodeRecord[], fresh: boolean): void {
  const ps = ctx.parents.get(nodeId)!;
  inTransaction(ctx.db, () => {
    createQueuedChildren(ctx, nodeId, plan, existing, fresh);
    if (ps.root) setTaskPlan(ctx.db, ctx.taskId, JSON.stringify(plan));
  });
  ps.planAccepted = true;
}

/** What the master is told about its accepted plan, with the plan itself when the user changed it. */
function acceptedText(plan: PlanSpec, edited: boolean, next: string): string {
  const accepted = `Plan accepted with ${plan.nodes.length} node(s): ${plan.nodes.map((n) => n.key).join(', ')}. ${next}`;
  return edited ? ['The user changed your plan before approving it. The approved plan:', describePlan(plan), '', accepted].join('\n') : accepted;
}

/**
 * New nodes for a running plan of any parent: beyond the automatic limits of fan-out, total and depth (unless all
 * read-only) they need an approval. With a person deciding (R9), the call returns at once and the decision reaches
 * the parent as its next turn.
 */
async function nodeAdd(ctx: HandlerContext, nodeId: string, submitted: PlanSpec): Promise<ToolReply> {
  const { db, limits } = ctx;
  const plan = withRoleDefaults(ctx, submitted);
  const state = ctx.parents.get(nodeId);
  if (!state) return { ok: false, text: 'only the master agent can add nodes' };
  const closed = sealed(state);
  if (closed) return closed;
  if (!state.planAccepted) return { ok: false, text: 'no plan has been accepted yet; submit your plan with plan_submit' };
  let check = checkPlan(ctx, nodeId, plan, 'node_add');
  if (!check.ok) return check.reply;
  const guarded = needsApproval({ readOnly: plan.nodes.every((n) => n.readOnly === true) }, {
    fanoutAfter: check.children + plan.nodes.length, totalAfter: check.nodes.length + plan.nodes.length,
    depthAfter: check.nodes.find((n) => n.id === nodeId)!.depth + 1, limits,
  });
  if (guarded && ctx.flow) {
    ctx.flow.open(nodeId, 'node_add', (c) => requestApproval(db, ctx.human, c, 'node_add', describePlan(plan)),
      (o) => settleNodeAdd(ctx, nodeId, plan, o));
    return APPROVAL_NEEDED;
  }
  if (guarded) {
    if (!(await requestApproval(db, ctx.human, asking(ctx, nodeId), 'node_add', describePlan(plan)))) {
      return { ok: false, text: 'The new nodes were not approved. Continue with the nodes you have, or revise the addition.' };
    }
    const late = sealed(state);
    if (late) return late;
    check = checkPlan(ctx, nodeId, plan, 'node_add');
    if (!check.ok) return check.reply;
  }
  addNodes(ctx, nodeId, plan, check.nodes, true);
  return {
    ok: true,
    text: `Added ${plan.nodes.length} node(s): ${plan.nodes.map((n) => n.key).join(', ')}. They start after your turn ends; you will be woken with their reports.`,
  };
}

/** In the loop: the user's decision on new nodes; approved ones are checked again against the task as it is now. */
function settleNodeAdd(ctx: HandlerContext, nodeId: string, plan: PlanSpec, o: Outcome<boolean>): Delivery | null {
  const intro = 'The user decided on the nodes you asked to add:';
  const next = 'Continue with the nodes you have, or revise the addition.';
  if (!('value' in o)) return lapsed('approval of your new nodes', next, 'error' in o ? o.error : undefined);
  if (!o.value) return { text: renderDecision(intro, 'Not approved.', next) };
  const ps = ctx.parents.get(nodeId);
  if (!ps) return null; // the parent's run is over: there is nobody to add nodes for
  if (ps.finish) {
    // The parent called task_finish (node_finish) meanwhile: it still hears the decision (R11), but nothing is added.
    return { text: renderDecision(intro, 'Approved.', `You had already called ${finishTool(ps)}, so the nodes were not added. Call node_add again if you still need them.`) };
  }
  const check = checkPlan(ctx, nodeId, plan, 'node_add');
  if (!check.ok) return { text: renderDecision(intro, 'Approved.', check.reply.text) };
  addNodes(ctx, nodeId, plan, check.nodes, false);
  return {
    text: renderDecision(intro, 'Approved.',
      `Added ${plan.nodes.length} node(s): ${plan.nodes.map((n) => n.key).join(', ')}. They start now; you will be woken with their reports.`),
  };
}

function addNodes(ctx: HandlerContext, parentId: string, plan: PlanSpec, existing: NodeRecord[], fresh: boolean): void {
  for (const n of createQueuedChildren(ctx, parentId, plan, existing, fresh)) {
    recordMetric(ctx.db, { taskId: ctx.taskId, nodeId: n.id, kind: 'node_added' });
  }
}

/**
 * Creates the plan's nodes as queued children of `parentId`, with dispatch and depends_on edges, in one transaction.
 * `fresh`: made during the parent's turn, so they start only after it ends.
 */
function createQueuedChildren(ctx: HandlerContext, parentId: string, plan: PlanSpec, existing: NodeRecord[], fresh: boolean): NodeRecord[] {
  const { db, taskId } = ctx;
  const depth = existing.find((n) => n.id === parentId)!.depth + 1;
  return inTransaction(db, (): NodeRecord[] => {
    const idByKey = new Map(currentChildren(existing, parentId).flatMap((n) => (n.key ? [[n.key, n.id] as [string, string]] : [])));
    const created = plan.nodes.map((spec) => {
      const roleName = spec.role ?? DEFAULT_ROLE;
      const { vendor, model, effort, ignoredRoute, droppedEffort } = resolveNodeSettings({ ...spec, role: roleName }, listRoutes(db), ctx);
      if (ignoredRoute && !(ctx.toldRoutes ??= new Set()).has(roleName)) {
        ctx.toldRoutes.add(roleName);
        ctx.notice(`the route of role "${roleName}" points to ${ignoredRoute.vendor}, which this task does not use; it is ignored and the node runs on ${vendor}`);
      }
      if (droppedEffort) noticeDroppedEffort(ctx.toldEfforts ??= new Set(), ctx.notice, { ...droppedEffort, role: roleName, vendor, model, node: spec.key });
      const siblings = plan.nodes.filter((o) => o !== spec).map((o) => ({ key: o.key, title: o.title, goal: o.goal }));
      const { role } = roleOrDefault(db, roleName);
      const owns = cleanOwns(spec.owns);
      const node = createNode(db, {
        taskId, parentId, role: roleName, vendor, model, effort,
        brief: renderBrief(spec, siblings, process.platform, role, { vendors: ctx.vendors, catalog: ctx.catalog }), cwd: '',
        key: spec.key, title: spec.title, depth, readOnly: spec.readOnly ?? false, doneCommands: spec.doneCommands, owns,
        mayDelegate: spec.mayDelegate === true,
      });
      putCard(db, node, buildCard(node, spec.goal, owns, role));
      idByKey.set(spec.key, node.id);
      addEdge(db, { taskId, from: parentId, to: node.id, kind: 'dispatch' });
      if (fresh) ctx.parents.get(parentId)?.fresh.add(node.id);
      return node;
    });
    plan.nodes.forEach((spec, i) => {
      for (const dep of spec.dependsOn ?? []) {
        const to = idByKey.get(dep);
        if (to) addEdge(db, { taskId, from: created[i]!.id, to, kind: 'depends_on' });
      }
    });
    return created.map((n) => {
      transitionNode(db, n.id, 'approved');
      return transitionNode(db, n.id, 'queued');
    });
  });
}

function describePlan(plan: PlanSpec): string {
  const lines = plan.nodes.map((n) => {
    const deps = n.dependsOn?.length ? `; after ${n.dependsOn.join(', ')}` : '';
    return `- ${n.key}: ${n.title} (${n.readOnly ? 'read-only' : 'writes code'}${deps})`;
  });
  return [`Plan with ${plan.nodes.length} node(s):`, ...lines].join('\n');
}

/**
 * A message for one of the caller's children. Only a failed child can take one: it is reopened (same session,
 * same worktree, fresh fix attempts) and continues with the message once the caller's turn ends.
 */
async function nodeMessage(ctx: HandlerContext, nodeId: string, a: { key: string; message: string }): Promise<ToolReply> {
  const { db, taskId } = ctx;
  const state = ctx.parents.get(nodeId);
  const closed = state && sealed(state);
  if (closed) return closed;
  const child = findChild(ctx, nodeId, a.key);
  if (!child || !state) return noChild(a.key);
  if (child.status === 'done') return { ok: false, text: 'node is done; use node_rerun' };
  if (child.status !== 'failed') return { ok: false, text: 'node is busy; wait for its report' };
  if (!child.cwd) return { ok: false, text: `node ${a.key} never got a worktree; use node_rerun` };
  transitionNode(db, child.id, 'running');
  updateNode(db, child.id, { gateAttempts: 0, error: null });
  recordMetric(db, { taskId, nodeId: child.id, kind: 'reopen' });
  state.reopens.set(child.id, a.message);
  return { ok: true, text: `Node ${a.key} is reopened and continues with your message after your turn ends; you will be woken with its report.` };
}

/** The node statuses node_rerun takes: ended ones. A canceled node was reverted by the user (or replaced): F3. */
const RERUNNABLE: ReadonlySet<NodeStatus> = new Set<NodeStatus>(['failed', 'done', 'canceled']);

/** The caller's child `key` if node_rerun may replace it, else why not. */
function rerunTarget(ctx: HandlerContext, parentId: string, key: string): NodeRecord | ToolReply {
  const old = findChild(ctx, parentId, key);
  if (!old) return noChild(key);
  if (!RERUNNABLE.has(old.status)) {
    return { ok: false, text: `node ${key} is ${old.status}; node_rerun works only on failed, done or canceled nodes` };
  }
  return old;
}
const isReply = (x: NodeRecord | ToolReply): x is ToolReply => 'ok' in x;

/**
 * Runs a failed, done or canceled child again as a new version (approval required): same key, a new branch from the
 * parent's current commit, optionally another vendor, model or effort (checked against the catalog), and optionally new
 * check commands (checked by the plan rule). Dependents that have not started wait for the new version; the user is
 * told that dependents which already started or finished may be stale. With a person deciding (R9), the call returns
 * at once and the decision reaches the master as its next turn.
 */
async function nodeRerun(ctx: HandlerContext, nodeId: string,
  a: { key: string; vendor?: Vendor; model?: string; effort?: string; note?: string; doneCommands?: string[] }): Promise<ToolReply> {
  const { db } = ctx;
  const state = ctx.parents.get(nodeId);
  const closed = state && sealed(state);
  if (closed) return closed;
  if (a.vendor !== undefined && !ctx.vendors.includes(a.vendor)) {
    return { ok: false, text: `vendor "${a.vendor}" is not available; use one of: ${ctx.vendors.join(', ')}` };
  }
  const old = rerunTarget(ctx, nodeId, a.key);
  if (isReply(old)) return old;
  if (!state) return noChild(a.key);
  const vendor = a.vendor ?? old.vendor;
  const model = a.model ?? (a.vendor !== undefined && a.vendor !== old.vendor ? ctx.models[a.vendor] ?? null : old.model);
  const { effort } = rerunEffort(ctx, old, vendor, model, a.effort); // for the approval's detail; the rerun itself notices a drop
  const label = `Node "${a.key}"`;
  // New values are checked against the catalog (D7); the effort against the model the new version runs with.
  const modelErr = a.model === undefined || vendor === 'fake' ? null : modelProblem(ctx.catalog, vendor, a.model);
  const effortErr = a.effort === undefined || vendor === 'fake' ? null : effortProblem(ctx.catalog, vendor, modelErr ? null : model, a.effort);
  const errors = [
    ...(a.doneCommands === undefined ? [] : doneCommandsErrors(label, old.readOnly, a.doneCommands)),
    ...[modelErr, effortErr].flatMap((p) => (p === null ? [] : [`${label}: ${p}`])),
  ];
  if (errors.length > 0) {
    return { ok: false, text: ['The rerun was rejected. Fix these problems and call node_rerun again:', ...errors.map((e) => `- ${e}`)].join('\n') };
  }
  const checks = a.doneCommands === undefined ? '' : `; new check commands: ${a.doneCommands.length > 0 ? a.doneCommands.map((c) => `\`${c}\``).join(', ') : 'none'}`;
  const settings = [...(model ? [model] : []), ...(effort ? [`effort ${effort}`] : [])].join(', ');
  const detail = `Rerun ${a.key} (version ${old.version} ${old.status}) as version ${old.version + 1} on ${vendor}${settings ? ` (${settings})` : ''}${checks}${a.note ? `: ${a.note}` : ''}`;
  /** After the approval: the target is checked again, then the new version is made (`fresh`: during the turn). */
  const apply = (fresh: boolean): ToolReply => {
    const late = sealed(state);
    if (late) return late;
    const again = rerunTarget(ctx, nodeId, a.key);
    if (isReply(again)) return again;
    if (again.id !== old.id) return { ok: false, text: `node ${a.key} changed while the rerun was waiting for approval; check it again` };
    const next = rerunChild(ctx, old, { vendor, model, effort: a.effort, note: a.note, doneCommands: a.doneCommands, from: 'parent' }, fresh);
    return { ok: true, text: `Node ${a.key} runs again as version ${next.version} ${fresh ? 'after your turn ends' : 'now'}; you will be woken with its report.` };
  };
  if (ctx.flow) {
    ctx.flow.open(nodeId, 'rerun', (c) => requestApproval(db, ctx.human, c, 'rerun', detail), (o): Delivery | null => {
      const intro = `The user decided on your request to rerun ${a.key}:`;
      if (!('value' in o)) return lapsed(`approval of the rerun of ${a.key}`, 'Ask again if you still need it.', 'error' in o ? o.error : undefined);
      if (!o.value) return { text: renderDecision(intro, 'Not approved.', `Node ${a.key} stays as it is.`) };
      if (ctx.parents.get(nodeId) !== state) return null; // the parent's run is over: there is nobody to rerun it for
      // After the parent called task_finish (node_finish) it still hears the decision (R11), but nothing is rerun.
      return { text: renderDecision(intro, 'Approved.', state.finish
        ? `You had already called ${finishTool(state)}, so ${a.key} was not rerun. Call node_rerun again if you still need it.`
        : apply(false).text) };
    });
    return APPROVAL_NEEDED;
  }
  if (!(await requestApproval(db, ctx.human, asking(ctx, nodeId), 'rerun', detail))) return { ok: false, text: `The rerun of ${a.key} was not approved.` };
  return apply(true);
}

/**
 * The effort of a node's new version on `vendor` with `model`: `effort` when given (checked by the caller); else, on
 * another vendor than the old version's, that vendor's task default (the old vendor's effort may mean nothing there);
 * else the old version's. An inherited effort that `model` does not support is dropped to null (Ruling 6): a task
 * default always, a kept one when the model changes (an unchanged model keeps its effort, even a hand-typed one).
 */
function rerunEffort(ctx: HandlerContext, old: NodeRecord, vendor: Vendor | 'fake', model: string | null,
  effort: string | null | undefined): { effort: string | null; dropped?: DroppedEffort } {
  if (effort !== undefined) return { effort };
  const kept = vendor === old.vendor;
  const inherited = kept ? old.effort : vendor === 'fake' ? null : ctx.efforts[vendor] ?? null;
  if (inherited === null || vendor === 'fake' || (kept && model === old.model)) return { effort: inherited };
  if (effortProblem(ctx.catalog, vendor, model, inherited) === null) return { effort: inherited };
  return { effort: null, dropped: { effort: inherited, from: kept ? 'kept' : 'task' } };
}

/** A new version of a node: what changes from the old one. */
export interface RerunChanges {
  vendor: Vendor | 'fake'; model: string | null; note: string | undefined;
  /** The new version's effort; undefined: the task default on another vendor, else the old version's (`rerunEffort`). */
  effort?: string | null | undefined;
  /** Replace the old version's check commands; undefined keeps them. */
  doneCommands: string[] | undefined;
  /** Who reruns it: the note (and the brief) are tagged as theirs. */
  from: 'parent' | 'user';
  /** The user's new role and brief; undefined keeps the old version's. */
  role?: string | undefined;
  brief?: string | undefined;
}

/**
 * Makes the new version of `old` (queued; `fresh`: during the parent's turn, so it starts after it), counts the
 * rerun, and tells the user when dependents that already started or finished may be stale.
 */
export function rerunChild(ctx: HandlerContext, old: NodeRecord, changes: RerunChanges, fresh: boolean): NodeRecord {
  const { db, taskId } = ctx;
  const next = createRerun(ctx, old, changes, fresh);
  recordMetric(db, { taskId, nodeId: next.id, kind: 'rerun' });
  const nodes = listNodes(db, taskId);
  const superseded = supersededIds(nodes);
  const stale = listEdges(db, taskId)
    .filter((e) => e.kind === 'depends_on' && e.to === old.id && !superseded.has(e.from))
    .map((e) => nodes.find((n) => n.id === e.from)!);
  if (stale.length > 0) {
    ctx.notice(`Node "${old.key ?? old.id}" runs again as version ${next.version}; ${stale.map((n) => `"${n.key ?? n.id}"`).join(', ')} already started or finished with the previous version, so the result may be stale.`);
  }
  return next;
}

function createRerun(ctx: HandlerContext, old: NodeRecord, changes: RerunChanges, fresh: boolean): NodeRecord {
  const { db, taskId } = ctx;
  const { vendor, model } = changes;
  const { effort, dropped } = rerunEffort(ctx, old, vendor, model, changes.effort);
  if (dropped && vendor !== 'fake') {
    noticeDroppedEffort(ctx.toldEfforts ??= new Set(), ctx.notice,
      { ...dropped, role: changes.role ?? old.role, vendor, model, node: old.key ?? old.id.slice(0, 8) });
  }
  return inTransaction(db, (): NodeRecord => {
    const nodes = listNodes(db, taskId);
    const superseded = supersededIds(nodes);
    // A review node may share a key with a work node (`<key>-review`): a dependency only ever names a work node.
    const latest = new Map(nodes.filter((n) => n.key && n.kind !== 'review' && !superseded.has(n.id)).map((n) => [n.key, n.id]));
    const created = createNode(db, {
      taskId, parentId: old.parentId, role: changes.role ?? old.role, vendor, model, effort, brief: rerunBrief(old, changes, roleChange(db, old, changes)), cwd: '',
      key: old.key ?? undefined, title: old.title, depth: old.depth, readOnly: old.readOnly,
      doneCommands: changes.doneCommands ?? old.doneCommands, version: old.version + 1, supersedes: old.id, owns: old.owns,
      mayDelegate: old.mayDelegate,
    });
    putCard(db, created, rerunCard(db, old, created, changes.role));
    addEdge(db, { taskId, from: old.parentId!, to: created.id, kind: 'dispatch' });
    // Same dependencies as before, each on the latest version of that node.
    for (const e of listEdges(db, taskId).filter((x) => x.kind === 'depends_on' && x.from === old.id)) {
      const key = nodes.find((n) => n.id === e.to)?.key;
      addEdge(db, { taskId, from: created.id, to: (key && latest.get(key)) || e.to, kind: 'depends_on' });
    }
    repointDependencies(db, old.id, created.id);
    transitionNode(db, created.id, 'approved');
    if (fresh) ctx.parents.get(old.parentId!)?.fresh.add(created.id);
    return transitionNode(db, created.id, 'queued');
  });
}

/**
 * A rerun's card: the old card with the new version (a changed role replaces the role skill); built from the title when
 * the old version has none.
 */
function rerunCard(db: Db, old: NodeRecord, created: NodeRecord, newRole: string | undefined): AgentCard {
  const { role } = roleOrDefault(db, newRole ?? created.role);
  const fresh = buildCard(created, '', created.owns, role);
  const card = getCard(db, old.id);
  if (!card) return fresh;
  const skills = newRole === undefined || newRole === old.role ? card.skills
    : [...card.skills.filter((s) => !s.id.startsWith('role:')), ...fresh.skills.filter((s) => s.id.startsWith('role:'))];
  return { ...card, version: String(created.version), skills };
}

/** The kernel's line that tells a rerun node its role changed (the old brief's Role section is stale). */
function roleChange(db: Db, old: NodeRecord, changes: Pick<RerunChanges, 'role'>): string[] {
  if (changes.role === undefined || changes.role === old.role) return [];
  const { role } = roleOrDefault(db, changes.role);
  return [tag('kernel', `Your role is now ${changes.role}: ${role.description}`)];
}

/**
 * The brief (the user's new one, or the old one), the note, the new check commands if they changed, and what became
 * of the previous version.
 */
function rerunBrief(old: NodeRecord, changes: Pick<RerunChanges, 'note' | 'doneCommands' | 'from' | 'brief'>, roleLine: string[]): string {
  const { note, doneCommands, from, brief } = changes;
  const who = from === 'user' ? 'The user' : 'The parent';
  const checks = doneCommands === undefined ? [] : [tag('kernel', doneCommands.length > 0
    ? `${who} changed your done checks. The kernel will run these commands when you finish, instead of the ones above:\n${doneCommands.map((c) => `- \`${c}\``).join('\n')}`
    : `${who} changed your done checks: the kernel runs no commands for this node.`)];
  const previous = old.status === 'done'
    ? `The previous attempt (version ${old.version}) finished; its changes are already in your worktree. Its summary:\n${old.summary ?? '(none)'}`
    : old.status === 'failed'
      ? `The previous attempt (version ${old.version}) failed and its changes were not kept. The error:\n${old.error ?? '(none)'}`
      : `The previous attempt (version ${old.version}) was stopped before it finished and its changes were not kept.`;
  const base = brief === undefined ? old.brief : tag('user', brief);
  return [base, ...roleLine, ...(note?.trim() ? [tag(from, note)] : []), ...checks, tag('kernel', previous)].join('\n\n');
}

/**
 * Headless: the node waits for the answer (`waiting_input`) and gets it tagged as the user's; the question belongs
 * to the node's turn (when the turn ends or the run stops first, it expires and the reply is an error). With a person
 * answering (R9), the question goes to them and the call returns at once: see `askDeferred`.
 */
async function askHuman(ctx: HandlerContext, nodeId: string, question: string): Promise<ToolReply> {
  if (ctx.flow) return askDeferred(ctx, ctx.flow, nodeId, question);
  const { db, taskId, human } = ctx;
  const node = getNode(db, nodeId);
  if (!node || !canTransition(node.status, 'waiting_input')) {
    return { ok: false, text: `you cannot ask now (node status: ${node?.status ?? 'unknown'})` };
  }
  const turn = asking(ctx, nodeId);
  if (turn.signal.aborted) return expired(ctx, 'question');
  transitionNode(db, nodeId, 'waiting_input');
  if (human.headless) recordMetric(db, { taskId, nodeId, kind: 'ask_human' });
  let answer: { text: string } | { error: string } | null;
  try {
    const text = await unlessAborted(human.ask(turn, question), turn.signal);
    answer = text === null ? null : { text };
  } catch (e) {
    answer = { error: errText(e) };
  }
  if (!turn.signal.aborted && getNode(db, nodeId)?.status === 'waiting_input') transitionNode(db, nodeId, 'running');
  if (answer === null) return expired(ctx, 'question');
  return 'text' in answer ? { ok: true, text: tag('user', answer.text) } : { ok: false, text: `no answer: ${answer.error}` };
}

/**
 * R9: the question goes to the user and the call returns at once. The node finishes its turn and then waits
 * (`waiting_input`, its gate not run) until the answer comes; its next turn starts with the answer, tagged as the
 * user's. One question at a time.
 */
function askDeferred(ctx: HandlerContext, flow: HumanFlow, nodeId: string, question: string): ToolReply {
  const node = getNode(ctx.db, nodeId);
  if (node?.status !== 'running') return { ok: false, text: `you cannot ask now (node status: ${node?.status ?? 'unknown'})` };
  if (flow.pending(nodeId, 'question')) {
    return { ok: false, text: 'your earlier question is still open; end your turn now, you will be resumed with the answer' };
  }
  flow.open(nodeId, 'question', (c) => ctx.human.ask(c, question), (o) => settleAnswer(ctx, nodeId, question, o), question);
  return QUESTION_SENT;
}

/**
 * In the loop: the answer for the node's next turn. A parent (the master, or a node that leads a sub-plan) hears it as
 * a decision; a child that leads none gets it tagged as the user's. The exchange goes to the next wake-up of the node's
 * own parent (D9): the master has none.
 */
function settleAnswer(ctx: HandlerContext, nodeId: string, question: string, o: Outcome<string>): Delivery {
  if (!('value' in o)) {
    return { text: tag('kernel', `${'error' in o ? `Your question could not be put to the user: ${o.error}.` : 'Your question expired without an answer.'} ${DECIDE}`) };
  }
  const ps = ctx.parents.get(nodeId);
  if (ps?.root) return { text: renderDecision(`You asked the user: ${question}\nTheir answer:`, o.value) };
  const note = chatAnswer(getNode(ctx.db, nodeId)?.key ?? nodeId, question, o.value);
  return ps ? { text: renderDecision(`You asked the user: ${question}\nTheir answer:`, o.value), note } : { text: tag('user', o.value), note };
}

/** The round of the caller's own parent state, else of its nearest ancestor that has one (the root as a last resort). */
function roundOf(ctx: HandlerContext, nodeId: string): number {
  for (let id: string | null | undefined = nodeId, hops = 0; id && hops < 64; hops++) {
    const ps = ctx.parents.get(id);
    if (ps) return ps.round;
    id = getNode(ctx.db, id)?.parentId;
  }
  try { return ctx.parents.root().round; } catch { return 0; }
}

/** Stored in the caller's progress ledger; the master's `looping` feeds the stall check. */
async function reportProgress(ctx: HandlerContext, nodeId: string, entry: LedgerEntry): Promise<ToolReply> {
  appendLedger(ctx.db, { taskId: ctx.taskId, parentNodeId: nodeId, round: roundOf(ctx, nodeId), source: 'agent', entry });
  const ps = ctx.parents.get(nodeId);
  if (ps) ps.looping = entry.looping === true;
  return { ok: true, text: 'Progress recorded.' };
}

/**
 * The parent's direct children (latest versions) that hold up its finish as done. Only its own children count: what
 * lies below them is theirs to settle (a delegating child's failed sub-node stays `failed` once that child is rerun or
 * reverted). A canceled child was reverted (dropped on purpose by the user) or replaced: it holds nothing up (F3). A
 * review node holds nothing up either: the node it reviews carries the outcome (one that could not review lets the node
 * pass).
 */
const openChildren = (ctx: HandlerContext, parentId: string): NodeRecord[] =>
  currentChildren(listNodes(ctx.db, ctx.taskId), parentId).filter((n) => n.status !== 'done' && n.status !== 'canceled');

/** The refusal of a finish as done while `open` children are not done; `who` is "The task" for the master, else "You". */
const notDoneYet = (who: string, open: NodeRecord[]): ToolReply => ({
  ok: false,
  text: `${who} cannot finish as done while these nodes are not done: ${open.map((n) => `${n.key ?? n.id} (${n.status})`).join(', ')}. Wait for their reports, deal with the failures, or finish with outcome "failed".`,
});

async function taskFinish(ctx: HandlerContext, nodeId: string,
  a: { outcome: 'done' | 'failed'; summary: string }): Promise<ToolReply> {
  const state = ctx.parents.get(nodeId);
  if (nodeId !== ctx.masterId || !state?.root) return { ok: false, text: 'only the master agent can finish the task' };
  if (state.finish) return FINISHED;
  if (a.outcome === 'done') {
    const open = openChildren(ctx, nodeId);
    if (open.length > 0) return notDoneYet('The task', open);
  }
  state.finish = { outcome: a.outcome, summary: a.summary };
  return { ok: true, text: 'Finish accepted. End your turn now.' };
}

/**
 * A node that leads a sub-plan ends its part (D6). As done only while none of its direct children (latest versions,
 * not review nodes) is open; its done gate follows (the loop acts on `finish`). In that gate (`gate`), where its fix
 * turns run, a new finish replaces the first one (as failed: it gives up). Never the master's tool: the master ends the
 * task with task_finish.
 */
async function nodeFinish(ctx: HandlerContext, nodeId: string,
  a: { outcome: 'done' | 'failed'; summary: string }): Promise<ToolReply> {
  const state = ctx.parents.get(nodeId);
  if (!state || !ctx.isDelegating(nodeId)) {
    return {
      ok: false, text: nodeId === ctx.masterId || state?.root
        ? 'node_finish is only for nodes that lead a sub-plan; the master ends the task with task_finish'
        : 'only a node that leads a sub-plan can call node_finish',
    };
  }
  if (state.finish && !state.gate) return NODE_FINISHED;
  if (a.outcome === 'done') {
    const open = openChildren(ctx, nodeId);
    if (open.length > 0) return notDoneYet('You', open);
  }
  state.finish = { outcome: a.outcome, summary: a.summary };
  return {
    ok: true, text: a.outcome === 'done' ? 'Finish accepted. End your turn now; the kernel runs your done checks next.' : 'Finish accepted. End your turn now.',
  };
}

const PERMISSION_DETAIL_MAX = 2000;
const NO_HUMAN = 'No human is available to approve this. The kernel runs your done-criteria checks itself.';
const permissionReply = (r: { behavior: 'allow'; updatedInput: unknown } | { behavior: 'deny'; message: string }): ToolReply =>
  ({ ok: true, text: JSON.stringify(r) }); // a denial is a normal result: the CLI reads the JSON, not an error

/**
 * Asks the user to allow what node `nodeId` wants to do (`detail`, capped at PERMISSION_DETAIL_MAX) and waits for the
 * answer: Claude's permission prompts and Codex's command and file-change approvals (D4) take this one path. The
 * vendor CLI waits too, so this holds up the node's turn (R9): the node shows `needs_attention` while a person decides
 * (when it can), and `running` again afterwards. The request lives as long as both `callSignal` (the HTTP call, or the
 * Codex request) and the node's turn do; once either ends it expires, never answered later, and the answer is false.
 * A request that fails is reported as a notice and refused. Always false in a headless run: nobody can answer.
 */
export async function askPermission(ctx: HandlerContext, nodeId: string, detail: string, callSignal?: AbortSignal): Promise<boolean> {
  const { db, human } = ctx;
  if (human.headless) return false;
  const turn = ctx.turnSignal(nodeId);
  const signal = callSignal ? AbortSignal.any([callSignal, turn]) : turn;
  const node = getNode(db, nodeId);
  const flagged = node !== undefined && canTransition(node.status, 'needs_attention') && !signal.aborted;
  if (flagged) transitionNode(db, nodeId, 'needs_attention');
  let allowed = false;
  try {
    allowed = await requestApproval(db, human, { taskId: ctx.taskId, nodeId, signal }, 'permission', detail.slice(0, PERMISSION_DETAIL_MAX));
  } catch (e) {
    ctx.notice(`permission request for ${detail.split('\n', 1)[0]!.slice(0, 80)} failed: ${errText(e)}`);
  }
  if (flagged && !turn.aborted && getNode(db, nodeId)?.status === 'needs_attention') transitionNode(db, nodeId, 'running');
  return allowed && !signal.aborted;
}

/**
 * Claude's permission prompt (`--permission-prompt-tool`): see `askPermission`. The answer is the JSON the CLI reads;
 * a request that expired (the HTTP call or the node's turn ended) says so.
 */
async function permission(
  ctx: HandlerContext, nodeId: string, a: { tool_name: string; input: unknown }, callSignal?: AbortSignal,
): Promise<ToolReply> {
  if (ctx.human.headless) return permissionReply({ behavior: 'deny', message: NO_HUMAN });
  const turn = ctx.turnSignal(nodeId);
  const signal = callSignal ? AbortSignal.any([callSignal, turn]) : turn;
  if (await askPermission(ctx, nodeId, `${a.tool_name}: ${JSON.stringify(a.input) ?? ''}`, callSignal)) {
    return permissionReply({ behavior: 'allow', updatedInput: a.input });
  }
  return permissionReply({
    behavior: 'deny',
    message: signal.aborted ? 'The permission request expired before the user answered.' : 'The user denied this request.',
  });
}

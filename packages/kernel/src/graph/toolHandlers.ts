import { canTransition } from '../core/stateMachine.js';
import type { LedgerEntry, NodeRecord, Vendor } from '../core/types.js';
import type { ToolHandlers, ToolReply } from '../mcp/toolServer.js';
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
import { doneCommandsErrors, validatePlan, type PlanSpec } from './plan.js';
import { renderBrief, tag } from './prompts.js';
import { needsApproval, type GraphLimits } from './scheduler.js';

export interface FinishRequest { outcome: 'done' | 'failed'; summary: string }

/**
 * Run state the handlers share with the orchestrator loop. Handlers record decisions here and change the
 * database (new nodes, reopened or waiting nodes); the loop starts runs only after the master's turn ends.
 */
export interface RunState {
  planAccepted: boolean;
  finish: FinishRequest | null;
  /** Nodes created during the master turn in flight; they may start only after that turn ends. */
  fresh: Set<string>;
  /** Failed children reopened during the master turn in flight (node id → the parent's message). */
  reopens: Map<string, string>;
  /** Number of the master turn in flight (or the last one). */
  round: number;
  /** The latest `looping` the master reported since the last stall check. */
  looping: boolean;
}

export interface HandlerContext {
  db: Db; taskId: string; masterId: string; human: HumanChannel; limits: GraphLimits;
  masterVendor: Vendor; vendors: Vendor[]; models: Partial<Record<Vendor, string>>; state: RunState;
  /** The run's abort signal (the run is stopping). */
  signal: AbortSignal;
  /** The signal of the node's turn in flight (aborted when it has none): a node's requests to the human end with it. */
  turnSignal: (nodeId: string) => AbortSignal;
  notice: (text: string) => void;
}

const FINISHED: ToolReply = { ok: false, text: 'task_finish was already accepted; end your turn' };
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

/** The parent's children, latest version of each. */
function currentChildren(nodes: NodeRecord[], parentId: string): NodeRecord[] {
  const superseded = supersededIds(nodes);
  return nodes.filter((n) => n.parentId === parentId && !superseded.has(n.id));
}

const findChild = (ctx: HandlerContext, parentId: string, key: string): NodeRecord | undefined =>
  currentChildren(listNodes(ctx.db, ctx.taskId), parentId).find((n) => n.key === key);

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
    nodeAdd: async (nodeId, plan) => nodeAdd(ctx, nodeId, plan),
    nodeMessage: async (nodeId, a) => nodeMessage(ctx, nodeId, a),
    nodeRerun: async (nodeId, a) => nodeRerun(ctx, nodeId, a),
    askHuman: async (nodeId, a) => askHuman(ctx, nodeId, a.question),
    reportProgress: async (nodeId, entry) => reportProgress(ctx, nodeId, entry),
  };
}

type PlanCheck = { ok: true; nodes: NodeRecord[]; children: number } | { ok: false; errors: string[]; reply: ToolReply };

/**
 * Validates `plan` as new children of `parentId` against the database as it is now. New keys must be unused in
 * the task; dependencies may name only nodes of this plan or the parent's existing children (never the parent).
 */
function checkPlan(ctx: HandlerContext, parentId: string, plan: PlanSpec, tool: 'plan_submit' | 'node_add'): PlanCheck {
  const { limits } = ctx;
  const nodes = listNodes(ctx.db, ctx.taskId);
  const children = currentChildren(nodes, parentId);
  const check = validatePlan(plan, {
    parentDepth: nodes.find((n) => n.id === parentId)!.depth,
    existingKeys: keysOf(nodes), dependableKeys: keysOf(children),
    existingChildCount: children.length, existingNodeCount: nodes.length,
    limits: { maxDepth: limits.maxDepth, maxFanout: limits.maxFanout, maxTotalNodes: limits.maxTotalNodes, vendors: ctx.vendors },
  });
  if (check.ok) return { ok: true, nodes, children: children.length };
  const what = tool === 'plan_submit' ? 'The plan was' : 'The new nodes were';
  return {
    ok: false, errors: check.errors,
    reply: { ok: false, text: [`${what} rejected. Fix these problems and call ${tool} again:`, ...check.errors.map((e) => `- ${e}`)].join('\n') },
  };
}

/**
 * The master's plan goes to the human for review. They approve it, possibly edited, or ask the master to revise it
 * (the reply is their feedback, tagged as theirs). An approved plan is checked again before any node exists: an
 * edit that breaks the plan rules goes back to the human with the problems, and the call keeps waiting.
 */
async function planSubmit(ctx: HandlerContext, nodeId: string, plan: PlanSpec): Promise<ToolReply> {
  const { db, masterId, state } = ctx;
  if (nodeId !== masterId) return { ok: false, text: 'only the master agent can submit the plan' };
  const closed = (): ToolReply | null =>
    (state.finish ? FINISHED : state.planAccepted ? { ok: false, text: 'a plan was already accepted; use node_add' } : null);
  const early = closed();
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
    const late = closed();
    if (late) return late;
    const check = checkPlan(ctx, nodeId, review.plan, 'plan_submit');
    if (check.ok) return acceptPlan(ctx, nodeId, review.plan, check.nodes, canonical(review.plan) !== canonical(plan));
    if (ctx.human.headless) return check.reply; // nobody to show the problems to
    candidate = review.plan;
    errors = check.errors;
  }
}

/** JSON with object keys sorted, to tell whether the person changed the plan. */
const canonical = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'object' && x !== null && !Array.isArray(x)
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));

/** Creates the approved plan's nodes and stores the plan, in one transaction. */
function acceptPlan(ctx: HandlerContext, nodeId: string, plan: PlanSpec, existing: NodeRecord[], edited: boolean): ToolReply {
  inTransaction(ctx.db, () => {
    createQueuedChildren(ctx, nodeId, plan, existing);
    setTaskPlan(ctx.db, ctx.taskId, JSON.stringify(plan));
  });
  ctx.state.planAccepted = true;
  const accepted = `Plan accepted with ${plan.nodes.length} node(s): ${plan.nodes.map((n) => n.key).join(', ')}. End your turn now; you will be woken when the nodes have results.`;
  return {
    ok: true,
    text: edited ? ['The user changed your plan before approving it. The approved plan:', describePlan(plan), '', accepted].join('\n') : accepted,
  };
}

/** New nodes for a running plan: beyond the automatic limits (unless all read-only) they need an approval. */
async function nodeAdd(ctx: HandlerContext, nodeId: string, plan: PlanSpec): Promise<ToolReply> {
  const { db, taskId, masterId, state, limits } = ctx;
  if (nodeId !== masterId) return { ok: false, text: 'only the master agent can add nodes' };
  if (state.finish) return FINISHED;
  if (!state.planAccepted) return { ok: false, text: 'no plan has been accepted yet; submit your plan with plan_submit' };
  let check = checkPlan(ctx, nodeId, plan, 'node_add');
  if (!check.ok) return check.reply;
  const guarded = needsApproval({ readOnly: plan.nodes.every((n) => n.readOnly === true) }, {
    fanoutAfter: check.children + plan.nodes.length, totalAfter: check.nodes.length + plan.nodes.length, limits,
  });
  if (guarded) {
    if (!(await requestApproval(db, ctx.human, asking(ctx, nodeId), 'node_add', describePlan(plan)))) {
      return { ok: false, text: 'The new nodes were not approved. Continue with the nodes you have, or revise the addition.' };
    }
    if (state.finish) return FINISHED;
    check = checkPlan(ctx, nodeId, plan, 'node_add');
    if (!check.ok) return check.reply;
  }
  for (const n of createQueuedChildren(ctx, nodeId, plan, check.nodes)) recordMetric(db, { taskId, nodeId: n.id, kind: 'node_added' });
  return {
    ok: true,
    text: `Added ${plan.nodes.length} node(s): ${plan.nodes.map((n) => n.key).join(', ')}. They start after your turn ends; you will be woken with their reports.`,
  };
}

/** Creates the plan's nodes as queued children of `parentId`, with dispatch and depends_on edges, in one transaction. */
function createQueuedChildren(ctx: HandlerContext, parentId: string, plan: PlanSpec, existing: NodeRecord[]): NodeRecord[] {
  const { db, taskId } = ctx;
  const depth = existing.find((n) => n.id === parentId)!.depth + 1;
  return inTransaction(db, (): NodeRecord[] => {
    const idByKey = new Map(currentChildren(existing, parentId).flatMap((n) => (n.key ? [[n.key, n.id] as [string, string]] : [])));
    const created = plan.nodes.map((spec) => {
      const vendor = spec.vendor ?? ctx.masterVendor;
      const siblings = plan.nodes.filter((o) => o !== spec).map((o) => ({ key: o.key, title: o.title, goal: o.goal }));
      const node = createNode(db, {
        taskId, parentId, role: spec.role ?? 'general-engineer', vendor,
        model: spec.model ?? ctx.models[vendor] ?? null, brief: renderBrief(spec, siblings, process.platform), cwd: '',
        key: spec.key, title: spec.title, depth, readOnly: spec.readOnly ?? false, doneCommands: spec.doneCommands,
      });
      idByKey.set(spec.key, node.id);
      addEdge(db, { taskId, from: parentId, to: node.id, kind: 'dispatch' });
      ctx.state.fresh.add(node.id);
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
  const { db, taskId, state } = ctx;
  if (state.finish) return FINISHED;
  const child = findChild(ctx, nodeId, a.key);
  if (!child) return noChild(a.key);
  if (child.status === 'done') return { ok: false, text: 'node is done; use node_rerun' };
  if (child.status !== 'failed') return { ok: false, text: 'node is busy; wait for its report' };
  if (!child.cwd) return { ok: false, text: `node ${a.key} never got a worktree; use node_rerun` };
  transitionNode(db, child.id, 'running');
  updateNode(db, child.id, { gateAttempts: 0, error: null });
  recordMetric(db, { taskId, nodeId: child.id, kind: 'reopen' });
  state.reopens.set(child.id, a.message);
  return { ok: true, text: `Node ${a.key} is reopened and continues with your message after your turn ends; you will be woken with its report.` };
}

/** The caller's child `key` if node_rerun may replace it, else why not. */
function rerunTarget(ctx: HandlerContext, parentId: string, key: string): NodeRecord | ToolReply {
  const old = findChild(ctx, parentId, key);
  if (!old) return noChild(key);
  if (old.status !== 'failed' && old.status !== 'done') {
    return { ok: false, text: `node ${key} is ${old.status}; node_rerun works only on failed or done nodes` };
  }
  return old;
}
const isReply = (x: NodeRecord | ToolReply): x is ToolReply => 'ok' in x;

/**
 * Runs a failed or done child again as a new version (approval required): same key, a new branch from the
 * parent's current commit, optionally another vendor or model, and optionally new check commands (checked by the
 * plan rule). Dependents that have not started wait for the new version; the user is told that dependents which
 * already started or finished may be stale.
 */
async function nodeRerun(ctx: HandlerContext, nodeId: string,
  a: { key: string; vendor?: Vendor; model?: string; note?: string; doneCommands?: string[] }): Promise<ToolReply> {
  const { db, taskId, state } = ctx;
  if (state.finish) return FINISHED;
  if (a.vendor !== undefined && !ctx.vendors.includes(a.vendor)) {
    return { ok: false, text: `vendor "${a.vendor}" is not available; use one of: ${ctx.vendors.join(', ')}` };
  }
  const old = rerunTarget(ctx, nodeId, a.key);
  if (isReply(old)) return old;
  if (a.doneCommands !== undefined) {
    const errors = doneCommandsErrors(`Node "${a.key}"`, old.readOnly, a.doneCommands);
    if (errors.length > 0) {
      return { ok: false, text: ['The rerun was rejected. Fix these problems and call node_rerun again:', ...errors.map((e) => `- ${e}`)].join('\n') };
    }
  }
  const vendor = a.vendor ?? old.vendor;
  const model = a.model ?? (a.vendor !== undefined && a.vendor !== old.vendor ? ctx.models[a.vendor] ?? null : old.model);
  const checks = a.doneCommands === undefined ? '' : `; new check commands: ${a.doneCommands.length > 0 ? a.doneCommands.map((c) => `\`${c}\``).join(', ') : 'none'}`;
  const detail = `Rerun ${a.key} (version ${old.version} ${old.status}) as version ${old.version + 1} on ${vendor}${model ? ` (${model})` : ''}${checks}${a.note ? `: ${a.note}` : ''}`;
  if (!(await requestApproval(db, ctx.human, asking(ctx, nodeId), 'rerun', detail))) return { ok: false, text: `The rerun of ${a.key} was not approved.` };
  if (state.finish) return FINISHED;
  const again = rerunTarget(ctx, nodeId, a.key);
  if (isReply(again)) return again;
  if (again.id !== old.id) return { ok: false, text: `node ${a.key} changed while the rerun was waiting for approval; check it again` };

  const next = createRerun(ctx, old, { vendor, model, note: a.note, doneCommands: a.doneCommands });
  recordMetric(db, { taskId, nodeId: next.id, kind: 'rerun' });
  const nodes = listNodes(db, taskId);
  const superseded = supersededIds(nodes);
  const stale = listEdges(db, taskId)
    .filter((e) => e.kind === 'depends_on' && e.to === old.id && !superseded.has(e.from))
    .map((e) => nodes.find((n) => n.id === e.from)!);
  if (stale.length > 0) {
    ctx.notice(`Node "${a.key}" runs again as version ${next.version}; ${stale.map((n) => `"${n.key ?? n.id}"`).join(', ')} already started or finished with the previous version, so the result may be stale.`);
  }
  return { ok: true, text: `Node ${a.key} runs again as version ${next.version} after your turn ends; you will be woken with its report.` };
}

interface RerunChanges {
  vendor: Vendor | 'fake'; model: string | null; note: string | undefined;
  /** Replace the old version's check commands; undefined keeps them. */
  doneCommands: string[] | undefined;
}

function createRerun(ctx: HandlerContext, old: NodeRecord, changes: RerunChanges): NodeRecord {
  const { db, taskId } = ctx;
  const { vendor, model } = changes;
  return inTransaction(db, (): NodeRecord => {
    const nodes = listNodes(db, taskId);
    const superseded = supersededIds(nodes);
    const latest = new Map(nodes.filter((n) => n.key && !superseded.has(n.id)).map((n) => [n.key, n.id]));
    const created = createNode(db, {
      taskId, parentId: old.parentId, role: old.role, vendor, model, brief: rerunBrief(old, changes), cwd: '',
      key: old.key ?? undefined, title: old.title, depth: old.depth, readOnly: old.readOnly,
      doneCommands: changes.doneCommands ?? old.doneCommands, version: old.version + 1, supersedes: old.id,
    });
    addEdge(db, { taskId, from: old.parentId!, to: created.id, kind: 'dispatch' });
    // Same dependencies as before, each on the latest version of that node.
    for (const e of listEdges(db, taskId).filter((x) => x.kind === 'depends_on' && x.from === old.id)) {
      const key = nodes.find((n) => n.id === e.to)?.key;
      addEdge(db, { taskId, from: created.id, to: (key && latest.get(key)) || e.to, kind: 'depends_on' });
    }
    repointDependencies(db, old.id, created.id);
    transitionNode(db, created.id, 'approved');
    ctx.state.fresh.add(created.id);
    return transitionNode(db, created.id, 'queued');
  });
}

/** The old brief, the parent's note, the new check commands if they changed, and what became of the previous version. */
function rerunBrief(old: NodeRecord, changes: Pick<RerunChanges, 'note' | 'doneCommands'>): string {
  const { note, doneCommands } = changes;
  const checks = doneCommands === undefined ? [] : [tag('kernel', doneCommands.length > 0
    ? `The parent changed your done checks. The kernel will run these commands when you finish, instead of the ones above:\n${doneCommands.map((c) => `- \`${c}\``).join('\n')}`
    : 'The parent changed your done checks: the kernel runs no commands for this node.')];
  const previous = old.status === 'done'
    ? `The previous attempt (version ${old.version}) finished; its changes are already in your worktree. Its summary:\n${old.summary ?? '(none)'}`
    : `The previous attempt (version ${old.version}) failed and its changes were not kept. The error:\n${old.error ?? '(none)'}`;
  return [old.brief, ...(note?.trim() ? [tag('parent', note)] : []), ...checks, tag('kernel', previous)].join('\n\n');
}

/**
 * The node waits for the user (`waiting_input`) and gets the answer tagged as the user's. The question belongs to
 * the node's turn: when the turn ends (or the run stops) first, it expires and the reply is an error; the end of the
 * turn moves the node back to `running`.
 */
async function askHuman(ctx: HandlerContext, nodeId: string, question: string): Promise<ToolReply> {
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

/** Stored in the caller's progress ledger; the master's `looping` feeds the stall check. */
async function reportProgress(ctx: HandlerContext, nodeId: string, entry: LedgerEntry): Promise<ToolReply> {
  appendLedger(ctx.db, { taskId: ctx.taskId, parentNodeId: nodeId, round: ctx.state.round, source: 'agent', entry });
  if (nodeId === ctx.masterId) ctx.state.looping = entry.looping === true;
  return { ok: true, text: 'Progress recorded.' };
}

async function taskFinish(ctx: HandlerContext, nodeId: string,
  a: { outcome: 'done' | 'failed'; summary: string }): Promise<ToolReply> {
  const { db, taskId, masterId, state } = ctx;
  if (nodeId !== masterId) return { ok: false, text: 'only the master agent can finish the task' };
  if (state.finish) return FINISHED;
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

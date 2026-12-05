import type { Owns, Vendor } from '../core/types.js';
import { effortProblem, modelProblem } from '../models/catalog.js';
import { ownsErrors } from '../registry/globs.js';
import { DEFAULT_ROLE, type Role } from '../roles/types.js';
import type { ModelCatalog } from '../server/apiTypes.js';

export interface PlanNodeSpec {
  key: string; title: string; goal: string; deliverables: string;
  resources?: string; boundaries?: string;
  doneCommands: string[]; dependsOn?: string[]; readOnly?: boolean;
  /** Left out: the role's route, then the task's defaults (§5.3). */
  vendor?: Vendor; model?: string; effort?: string; role?: string;
  /** What the node owns: repo-relative path globs and interface tags (each at most 20). */
  owns?: Partial<Owns>;
  /** It may split its part into a sub-plan of its own (§7.8): a writing node whose sub-nodes stay within the maximum depth. */
  mayDelegate?: boolean;
}
export interface PlanSpec { nodes: PlanNodeSpec[]; notes?: string }
export interface PlanLimits { maxDepth: number; maxFanout: number; maxTotalNodes: number; vendors: readonly Vendor[] }
export interface PlanContext {
  /** Every key already used in the task (new keys must differ); `dependableKeys` are the parent's existing children. */
  parentDepth: number; existingKeys: string[]; dependableKeys: string[];
  existingChildCount: number; existingNodeCount: number; limits: PlanLimits;
  /** The names of the roles that exist; a node's role must be one of them. */
  roles: string[];
  /** The models and efforts a node's `model` and `effort` must be among. */
  catalog: ModelCatalog;
  /**
   * The vendor and model a node will run with. Vendor (D8): its own, else its role's route's when the task uses it, else
   * the master's. Model: its own, else the route's (same vendor), else the task's default for the vendor, else null.
   */
  settingsFor(node: { role: string; vendor?: Vendor; model?: string }): { vendor: Vendor; model: string | null };
}

const KEY_RE = /^[a-z][a-z0-9-]{0,31}$/;

const blank = (s: unknown): boolean => typeof s !== 'string' || s.trim() === '';
const strList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const notCommandList = (label: string): string => `${label}: doneCommands must be an array of command strings.`;
/** A node's optional fields that must be texts when present. */
const OPTIONAL_TEXTS = ['resources', 'boundaries', 'vendor', 'model', 'effort', 'role'] as const;

/**
 * The rule for a node's check commands, for plans and for node_rerun: an array of strings; a node that writes
 * code needs at least one, a read-only node none. `label` names the node (`Node "api"`).
 */
export function doneCommandsErrors(label: string, readOnly: boolean, cmds: unknown): string[] {
  if (!strList(cmds)) return [notCommandList(label)];
  if (readOnly) {
    return cmds.length > 0 ? [`${label} is read-only, so its doneCommands must be empty; remove the commands or make the node writable.`] : [];
  }
  return cmds.length === 0 ? [`${label} writes code, so it needs at least one command in doneCommands that exits with code 0 when the work is correct.`] : [];
}

/** Checks a submitted plan. Every error is a sentence the planning model can act on. */
export function validatePlan(plan: PlanSpec, ctx: PlanContext): { ok: true } | { ok: false; errors: string[] } {
  const raw = (plan as { nodes?: unknown } | null | undefined)?.nodes;
  if (!Array.isArray(raw)) return { ok: false, errors: ['plan.nodes must be an array of node objects.'] };
  const shape: string[] = [];
  const clean: PlanNodeSpec[] = [];
  raw.forEach((n: unknown, i) => {
    if (typeof n !== 'object' || n === null || Array.isArray(n)) {
      shape.push(`Node #${i + 1} is not an object; every entry in plan.nodes must be a node object.`);
      return;
    }
    const o = n as Record<string, unknown>;
    const label = typeof o.key === 'string' ? `node "${o.key}"` : `node #${i + 1}`;
    const node = { ...o } as unknown as PlanNodeSpec;
    if (o.dependsOn !== undefined && !strList(o.dependsOn)) {
      shape.push(`${label}: dependsOn must be an array of keys.`);
      node.dependsOn = [];
    }
    if (!strList(o.doneCommands)) {
      shape.push(notCommandList(label));
      node.doneCommands = [];
    }
    // Optional fields: the kernel uses them as texts (the brief, the stored node), so another type is an error here.
    for (const f of OPTIONAL_TEXTS) {
      if (o[f] !== undefined && typeof o[f] !== 'string') shape.push(`${label}: ${f} must be a text.`);
    }
    if (o.readOnly !== undefined && typeof o.readOnly !== 'boolean') shape.push(`${label}: readOnly must be true or false.`);
    if (o.mayDelegate !== undefined && typeof o.mayDelegate !== 'boolean') shape.push(`${label}: mayDelegate must be true or false.`);
    shape.push(...ownsErrors(label, o.owns));
    clean.push(node);
  });
  const notes = (plan as { notes?: unknown }).notes;
  if (notes !== undefined && typeof notes !== 'string') shape.push('plan.notes must be a text.');
  if (shape.length > 0) return { ok: false, errors: shape };
  return validateShaped({ ...plan, nodes: clean }, ctx);
}

function validateShaped(plan: PlanSpec, ctx: PlanContext): { ok: true } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const { limits } = ctx;
  if (plan.nodes.length === 0) errors.push('The plan must contain at least one node.');

  if (ctx.parentDepth + 1 > limits.maxDepth) {
    errors.push(`Nodes at depth ${ctx.parentDepth + 1} are not allowed; the maximum depth is ${limits.maxDepth}.`);
  }
  if (ctx.existingChildCount + plan.nodes.length > limits.maxFanout) {
    errors.push(`A node may have at most ${limits.maxFanout} children; it has ${ctx.existingChildCount} and this plan adds ${plan.nodes.length}. Remove some nodes or merge related ones.`);
  }
  if (ctx.existingNodeCount + plan.nodes.length > limits.maxTotalNodes) {
    errors.push(`The task may have at most ${limits.maxTotalNodes} nodes in total; it has ${ctx.existingNodeCount} and this plan adds ${plan.nodes.length}. Remove some nodes or merge related ones.`);
  }

  const seen = new Set<string>();
  for (const n of plan.nodes) {
    const label = `Node "${n.key}"`;
    if (typeof n.key !== 'string' || !KEY_RE.test(n.key)) {
      errors.push(`Node key "${String(n.key)}" is invalid; a key must start with a lowercase letter and contain only lowercase letters, digits and hyphens (at most 32 characters).`);
    }
    if (seen.has(n.key)) errors.push(`Node key "${n.key}" is a duplicate within this plan; give each node its own key.`);
    else if (ctx.existingKeys.includes(n.key)) errors.push(`Node key "${n.key}" already exists in this task; choose a different key.`);
    seen.add(n.key);

    for (const f of ['title', 'goal', 'deliverables'] as const) {
      if (blank(n[f])) errors.push(`${label} needs a non-empty ${f}.`);
    }
    if (n.vendor !== undefined && !limits.vendors.includes(n.vendor)) {
      errors.push(`${label} uses vendor "${String(n.vendor)}", which is not available; use one of: ${limits.vendors.join(', ')}.`);
    } else errors.push(...settingsErrors(label, n, ctx));
    if (typeof n.role === 'string' && !ctx.roles.includes(n.role)) {
      errors.push(`${label} uses role "${n.role}", which does not exist; use one of: ${ctx.roles.join(', ')}.`);
    }
    errors.push(...doneCommandsErrors(label, Boolean(n.readOnly), n.doneCommands ?? []));
    if (n.mayDelegate === true) {
      const subDepth = ctx.parentDepth + 2;
      if (n.readOnly === true) errors.push(`${label} is read-only and cannot delegate.`);
      else if (subDepth > limits.maxDepth) {
        errors.push(`${label} cannot delegate: its sub-nodes would be at depth ${subDepth}, beyond the maximum depth ${limits.maxDepth}.`);
      }
    }
  }

  const planKeys = new Set(plan.nodes.map((n) => n.key));
  for (const n of plan.nodes) {
    for (const d of n.dependsOn ?? []) {
      if (planKeys.has(d) || ctx.dependableKeys.includes(d)) continue;
      errors.push(ctx.existingKeys.includes(d)
        ? `Node "${n.key}" cannot depend on "${d}"; depend only on keys in this plan or on existing sibling nodes.`
        : `Node "${n.key}" has unknown dependency "${d}"; depend only on keys in this plan or on existing sibling nodes.`);
    }
  }

  const cycle = findCycle(plan.nodes);
  if (cycle) errors.push(`The dependencies contain a cycle (${cycle.join(' -> ')}); remove one dependsOn link so the nodes can run in order.`);

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

/**
 * A node's own model and effort against the catalog, on the vendor it will run on (D8). Its effort is checked against
 * the model it will run with (Ruling 7): its own, else its route's or the task's default; with none (or with a model of
 * its own that is not offered), against the vendor's default-model efforts.
 */
function settingsErrors(label: string, n: PlanNodeSpec, ctx: PlanContext): string[] {
  if (n.model === undefined && n.effort === undefined) return [];
  const { vendor, model } = ctx.settingsFor({ ...n, role: n.role ?? DEFAULT_ROLE });
  const modelErr = n.model === undefined ? null : modelProblem(ctx.catalog, vendor, n.model);
  const effortErr = n.effort === undefined ? null : effortProblem(ctx.catalog, vendor, modelErr === null ? model : null, n.effort);
  return [modelErr, effortErr].flatMap((p) => (p === null ? [] : [`${label}: ${p}`]));
}

/**
 * A copy of the plan in which each node that writes code and gives no check commands gets its role's default ones
 * (a node without a role has general-engineer's). Read-only nodes, nodes with commands and nodes whose role does
 * not exist are left as they are.
 */
export function applyRoleDefaults(plan: PlanSpec, roles: Map<string, Role>): PlanSpec {
  if (!Array.isArray(plan?.nodes)) return plan;
  return {
    ...plan,
    nodes: plan.nodes.map((n) => {
      if (typeof n !== 'object' || n === null || n.readOnly === true || (Array.isArray(n.doneCommands) && n.doneCommands.length > 0)) return n;
      const defaults = roles.get(typeof n.role === 'string' ? n.role : DEFAULT_ROLE)?.doneCommands ?? [];
      return defaults.length > 0 ? { ...n, doneCommands: [...defaults] } : n;
    }),
  };
}

/** DFS over in-plan dependencies; returns the cycle's key path or null. */
function findCycle(nodes: PlanNodeSpec[]): string[] | null {
  const deps = new Map<string, string[]>();
  for (const n of nodes) deps.set(n.key, (n.dependsOn ?? []).filter((d) => nodes.some((m) => m.key === d)));
  const state = new Map<string, 1 | 2>(); // 1 = on stack, 2 = done
  const stack: string[] = [];
  const visit = (k: string): string[] | null => {
    if (state.get(k) === 2) return null;
    if (state.get(k) === 1) return [...stack.slice(stack.indexOf(k)), k];
    state.set(k, 1);
    stack.push(k);
    for (const d of deps.get(k) ?? []) {
      const c = visit(d);
      if (c) return c;
    }
    stack.pop();
    state.set(k, 2);
    return null;
  };
  for (const k of deps.keys()) {
    const c = visit(k);
    if (c) return c;
  }
  return null;
}

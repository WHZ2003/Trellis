import type { Vendor } from '../core/types.js';
import { looksSecret, normalizeGlob } from '../memory/match.js';
import { effortProblem, modelProblem } from '../models/catalog.js';
import type { ModelCatalog } from '../server/apiTypes.js';
import type { Db } from '../store/db.js';
import { emitStoreChange, inTransaction } from '../store/changes.js';
import {
  BUILTIN_ROLES, DEFAULT_ROLE, ORCHESTRATOR_ROLE, REVIEWER_ROLE, ROLE_NAME_RE, type Role, type RoleView, type Route,
} from './types.js';

export class RoleValidationError extends Error {}

const BUILTIN = new Map(BUILTIN_ROLES.map((r) => [r.name, r]));
const announce = (db: Db): void => emitStoreChange(db, { taskId: '', kind: 'roles' });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const bad = (m: string): never => { throw new RoleValidationError(m); };

function customRows(db: Db): Map<string, Role> {
  const out = new Map<string, Role>();
  const rows = db.prepare('SELECT name, json FROM roles').all() as { name: string; json: string }[];
  for (const r of rows) {
    try { out.set(r.name, JSON.parse(r.json) as Role); } catch { /* an unreadable row is ignored */ }
  }
  return out;
}

/** The master's card keeps only its title and description: the rest is forced, whatever was stored. */
function forced(role: Role): Role {
  return role.name !== ORCHESTRATOR_ROLE ? role
    : { ...role, writablePaths: [], maxAutonomy: 'full', doneCommands: [], review: { enabled: false, vendor: 'other', role: REVIEWER_ROLE } };
}

function view(role: Role, rows: Map<string, Role>): RoleView {
  const builtin = BUILTIN.has(role.name);
  return { ...forced(role), builtin, customized: builtin && rows.has(role.name), master: role.name === ORCHESTRATOR_ROLE };
}

/** The master's card first, then the other built-in roles (with any edits applied), then custom ones by name. */
export function listRoles(db: Db): RoleView[] {
  const rows = customRows(db);
  const builtins = BUILTIN_ROLES.map((b) => view(rows.get(b.name) ?? b, rows));
  const master = builtins.filter((r) => r.master);
  const others = builtins.filter((r) => !r.master);
  const customs = [...rows.values()].filter((r) => !BUILTIN.has(r.name)).sort((a, b) => (a.name < b.name ? -1 : 1)).map((r) => view(r, rows));
  return [...master, ...others, ...customs];
}

/** The roles a worker node can take: every role but the master's. */
export function workerRoles(db: Db): RoleView[] {
  return listRoles(db).filter((r) => !r.master);
}

export function getRole(db: Db, name: string): Role | undefined {
  const row = db.prepare('SELECT json FROM roles WHERE name = ?').get(name) as { json: string } | undefined;
  if (row) { try { return forced(JSON.parse(row.json) as Role); } catch { /* fall through to the built-in */ } }
  const b = BUILTIN.get(name);
  return b && forced(b);
}

/** The named role, or general-engineer with `missing: true` when it no longer exists. */
export function roleOrDefault(db: Db, name: string): { role: Role; missing: boolean } {
  const r = getRole(db, name);
  if (r) return { role: r, missing: false };
  return { role: getRole(db, DEFAULT_ROLE)!, missing: true };
}

function str(o: Record<string, unknown>, f: string, min: number, max: number, label = f): string {
  const v = o[f];
  if (typeof v !== 'string') return bad(`${label} must be a string`);
  if (v.length < min || v.length > max) return bad(`${label} must be ${min}-${max} characters`);
  return v;
}

function strList(v: unknown, label: string, maxItems: number, check: (s: string) => string): string[] {
  if (!Array.isArray(v)) return bad(`${label} must be a list`);
  if (v.length > maxItems) return bad(`${label} has at most ${maxItems} items`);
  return v.map((s) => {
    if (typeof s !== 'string') return bad(`${label} items must be strings`);
    return check(s);
  });
}

export function saveRole(db: Db, input: unknown): RoleView {
  if (!isObject(input)) return bad('the role must be a JSON object');
  const name = input.name;
  if (typeof name !== 'string' || !ROLE_NAME_RE.test(name)) {
    return bad('name must match ^[a-z][a-z0-9-]{0,31}$: only title may contain Chinese; name allows lowercase letters, digits and hyphens');
  }
  const title = str(input, 'title', 1, 40);
  const description = str(input, 'description', 1, 2000);
  if (name === ORCHESTRATOR_ROLE) {
    if (looksSecret(JSON.stringify([title, description]))) return bad('a role must not contain anything that looks like a secret (key, token or password)');
    const master = forced({ name, title, description, writablePaths: [], maxAutonomy: 'full', doneCommands: [], review: BUILTIN.get(name)!.review });
    db.prepare(
      'INSERT INTO roles (name, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at',
    ).run(name, JSON.stringify(master), new Date().toISOString());
    announce(db);
    return view(master, customRows(db));
  }
  const writablePaths = strList(input.writablePaths, 'writablePaths', 20, (s) => {
    const g = normalizeGlob(s);
    if (g === null) return bad(`writablePaths: "${s}" must be a path relative to the repository, without ".."`);
    return g;
  });
  const maxAutonomy = input.maxAutonomy;
  if (maxAutonomy !== 'edits' && maxAutonomy !== 'full') return bad('maxAutonomy must be "edits" or "full"');
  const doneCommands = strList(input.doneCommands, 'doneCommands', 10, (s) => {
    if (s.length < 1 || s.length > 500) return bad('doneCommands items must be 1-500 characters');
    if (/[\r\n]/.test(s)) return bad('doneCommands items must not contain a line break');
    return s;
  });
  const rv = input.review;
  if (!isObject(rv)) return bad('review must be an object');
  if (typeof rv.enabled !== 'boolean') return bad('review.enabled must be true or false');
  if (rv.vendor !== 'other' && rv.vendor !== 'claude' && rv.vendor !== 'codex') return bad('review.vendor must be "other", "claude" or "codex"');
  if (typeof rv.role !== 'string') return bad('review.role must be a role name');
  if (rv.role === ORCHESTRATOR_ROLE) return bad(`review.role: "${ORCHESTRATOR_ROLE}" is the master's role and cannot review`);
  if (rv.role !== name && !getRole(db, rv.role)) return bad(`review.role: no role named "${rv.role}"`);
  const role: Role = { name, title, description, writablePaths, maxAutonomy, doneCommands, review: { enabled: rv.enabled, vendor: rv.vendor, role: rv.role } };
  if (looksSecret(JSON.stringify([title, description, writablePaths, doneCommands]))) return bad('a role must not contain anything that looks like a secret (key, token or password)');
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO roles (name, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at',
  ).run(name, JSON.stringify(role), now);
  announce(db);
  return view(role, customRows(db));
}

/** Built-ins are reset to their defaults (the master's card also loses its route); custom roles are removed with their route. 'none' when there is no such role. */
export function deleteRole(db: Db, name: string): 'deleted' | 'reset' | 'none' {
  const builtin = BUILTIN.has(name);
  const result = inTransaction(db, () => {
    const n = db.prepare('DELETE FROM roles WHERE name = ?').run(name).changes;
    if (name === ORCHESTRATOR_ROLE) db.prepare('DELETE FROM routes WHERE role = ?').run(name); // unlike the other built-ins, whose routes stay
    if (builtin) return 'reset' as const;
    if (n === 0) return 'none' as const;
    db.prepare('DELETE FROM routes WHERE role = ?').run(name);
    return 'deleted' as const;
  });
  if (result !== 'none') announce(db);
  return result;
}

export function listRoutes(db: Db): Route[] {
  const rows = db.prepare('SELECT role, vendor, model, effort FROM routes ORDER BY role').all() as
    { role: string; vendor: Vendor; model: string | null; effort: string | null }[];
  return rows.map((r) => ({ role: r.role, vendor: r.vendor, model: r.model, effort: r.effort }));
}

/**
 * Stores a role's route, replacing the whole route. A model or effort it sets must be one `catalog` offers for the vendor
 * (and model); the model the route already stores for the same vendor is not checked again, so a hand-typed legacy model
 * can be sent back unchanged with a new effort (D7).
 */
export function setRoute(db: Db, input: unknown, catalog: ModelCatalog): Route {
  if (!isObject(input)) return bad('the route must be a JSON object');
  const role = input.role;
  if (typeof role !== 'string' || !getRole(db, role)) return bad(`role: no role named "${String(role)}"`);
  const vendor = input.vendor;
  if (vendor !== 'claude' && vendor !== 'codex') return bad('vendor must be "claude" or "codex"');
  const m = input.model ?? null;
  if (m !== null && (typeof m !== 'string' || !/^\S{1,100}$/.test(m))) return bad('model must be null or 1-100 characters without spaces');
  const e = input.effort ?? null;
  if (e !== null && (typeof e !== 'string' || e === '')) return bad('effort must be null or a non-empty text');
  const stored = listRoutes(db).find((r) => r.role === role);
  const unchanged = m !== null && stored?.vendor === vendor && stored.model === m;
  const problem = (m === null || unchanged ? null : modelProblem(catalog, vendor, m)) ?? (e === null ? null : effortProblem(catalog, vendor, m, e));
  if (problem) return bad(problem);
  const route: Route = { role, vendor, model: m, effort: e };
  db.prepare(
    'INSERT INTO routes (role, vendor, model, effort, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(role) DO UPDATE SET vendor = excluded.vendor, model = excluded.model, effort = excluded.effort, updated_at = excluded.updated_at',
  ).run(role, vendor, route.model, route.effort, new Date().toISOString());
  announce(db);
  return route;
}

export function deleteRoute(db: Db, role: string): boolean {
  const n = db.prepare('DELETE FROM routes WHERE role = ?').run(role).changes;
  if (n > 0) announce(db);
  return n > 0;
}

/**
 * An effort a node did not ask for (its role's route's, the task's default for its vendor, or its previous version's)
 * that its vendor and model do not support: the node runs with the CLI's default effort instead (Ruling 6).
 */
export interface DroppedEffort { effort: string; from: 'route' | 'task' | 'kept' }

/**
 * Vendor, model and effort for a node (§5.3). The vendor: the plan's, then the role's route (when the task uses its
 * vendor), then the master's. The model and the effort each: the plan's, then the route's (when the node runs on the
 * route's vendor), then the task's default for the node's vendor, else null (the CLI decides). With `ctx.catalog`, an
 * inherited effort the resolved model does not support becomes null and is returned as `droppedEffort`; the node's own
 * effort is never dropped (the plan check refuses it).
 */
export function resolveNodeSettings(
  node: { vendor?: Vendor; model?: string; effort?: string; role: string }, routes: Route[],
  ctx: { vendors: readonly Vendor[]; masterVendor: Vendor; models: Partial<Record<Vendor, string>>; efforts: Partial<Record<Vendor, string>>;
    catalog?: ModelCatalog },
): { vendor: Vendor; model: string | null; effort: string | null; ignoredRoute?: Route; droppedEffort?: DroppedEffort } {
  const route = routes.find((r) => r.role === node.role);
  let vendor: Vendor = ctx.masterVendor;
  let ignoredRoute: Route | undefined;
  if (node.vendor) vendor = node.vendor;
  else if (route) {
    if (ctx.vendors.includes(route.vendor)) vendor = route.vendor; else ignoredRoute = route;
  }
  const own = route && route.vendor === vendor ? route : undefined;
  const model = node.model ?? own?.model ?? ctx.models[vendor] ?? null;
  let effort = node.effort ?? own?.effort ?? ctx.efforts[vendor] ?? null;
  let droppedEffort: DroppedEffort | undefined;
  if (node.effort === undefined && effort !== null && ctx.catalog && effortProblem(ctx.catalog, vendor, model, effort) !== null) {
    droppedEffort = { effort, from: own?.effort != null ? 'route' : 'task' };
    effort = null;
  }
  return { vendor, model, effort, ...(ignoredRoute ? { ignoredRoute } : {}), ...(droppedEffort ? { droppedEffort } : {}) };
}

/**
 * Tells the user that node `node` runs with the default effort because `d.effort` is not supported on `vendor`/`model`:
 * once per role for a route's effort, once per vendor for a task default (`told` keeps what was said), every time for
 * a previous version's effort.
 */
export function noticeDroppedEffort(told: Set<string>, notice: (t: string) => void,
  d: DroppedEffort & { role: string; vendor: Vendor; model: string | null; node: string }): void {
  const key = d.from === 'route' ? `effort:role:${d.role}` : d.from === 'task' ? `effort:task:${d.vendor}` : null;
  if (key !== null) {
    if (told.has(key)) return;
    told.add(key);
  }
  const on = d.model !== null ? `${d.vendor} model "${d.model}"` : `${d.vendor}'s default model`;
  notice(d.from === 'route' ? `the effort "${d.effort}" of role "${d.role}" is not supported by ${on}; node "${d.node}" runs with the default effort`
    : d.from === 'task' ? `the task's ${d.vendor} effort "${d.effort}" is not supported by ${on}; node "${d.node}" runs with the default effort`
      : `the effort "${d.effort}" of node "${d.node}" is not supported by ${on}; its new version runs with the default effort`);
}

export function capAutonomy(task: 'edits' | 'full', role: Role): 'edits' | 'full' {
  return task === 'edits' || role.maxAutonomy === 'edits' ? 'edits' : 'full';
}


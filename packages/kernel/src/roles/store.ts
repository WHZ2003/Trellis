import type { Vendor } from '../core/types.js';
import { looksSecret, normalizeGlob } from '../memory/match.js';
import type { Db } from '../store/db.js';
import { emitStoreChange, inTransaction } from '../store/changes.js';
import {
  BUILTIN_ROLES, DEFAULT_ROLE, ROLE_NAME_RE, type Role, type RoleView, type Route,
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

function view(role: Role, rows: Map<string, Role>): RoleView {
  const builtin = BUILTIN.has(role.name);
  return { ...role, builtin, customized: builtin && rows.has(role.name) };
}

/** Built-in roles first (with any edits applied), then custom ones by name. */
export function listRoles(db: Db): RoleView[] {
  const rows = customRows(db);
  const builtins = BUILTIN_ROLES.map((b) => view(rows.get(b.name) ?? b, rows));
  const customs = [...rows.values()].filter((r) => !BUILTIN.has(r.name)).sort((a, b) => (a.name < b.name ? -1 : 1)).map((r) => view(r, rows));
  return [...builtins, ...customs];
}

export function getRole(db: Db, name: string): Role | undefined {
  const row = db.prepare('SELECT json FROM roles WHERE name = ?').get(name) as { json: string } | undefined;
  if (row) { try { return JSON.parse(row.json) as Role; } catch { /* fall through to the built-in */ } }
  return BUILTIN.get(name);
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

/** Built-ins are reset to their defaults; custom roles are removed with their route. 'none' when there is no such role. */
export function deleteRole(db: Db, name: string): 'deleted' | 'reset' | 'none' {
  const builtin = BUILTIN.has(name);
  const result = inTransaction(db, () => {
    const n = db.prepare('DELETE FROM roles WHERE name = ?').run(name).changes;
    if (builtin) return 'reset' as const;
    if (n === 0) return 'none' as const;
    db.prepare('DELETE FROM routes WHERE role = ?').run(name);
    return 'deleted' as const;
  });
  if (result !== 'none') announce(db);
  return result;
}

export function listRoutes(db: Db): Route[] {
  const rows = db.prepare('SELECT role, vendor, model FROM routes ORDER BY role').all() as { role: string; vendor: Vendor; model: string | null }[];
  return rows.map((r) => ({ role: r.role, vendor: r.vendor, model: r.model }));
}

export function setRoute(db: Db, input: unknown): Route {
  if (!isObject(input)) return bad('the route must be a JSON object');
  const role = input.role;
  if (typeof role !== 'string' || !getRole(db, role)) return bad(`role: no role named "${String(role)}"`);
  const vendor = input.vendor;
  if (vendor !== 'claude' && vendor !== 'codex') return bad('vendor must be "claude" or "codex"');
  const m = input.model ?? null;
  if (m !== null && (typeof m !== 'string' || !/^\S{1,100}$/.test(m))) return bad('model must be null or 1-100 characters without spaces');
  const route: Route = { role, vendor, model: m };
  db.prepare(
    'INSERT INTO routes (role, vendor, model, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(role) DO UPDATE SET vendor = excluded.vendor, model = excluded.model, updated_at = excluded.updated_at',
  ).run(role, vendor, route.model, new Date().toISOString());
  announce(db);
  return route;
}

export function deleteRoute(db: Db, role: string): boolean {
  const n = db.prepare('DELETE FROM routes WHERE role = ?').run(role).changes;
  if (n > 0) announce(db);
  return n > 0;
}

/** Vendor and model for a node: the plan's, then the role's route, then the master's vendor with the task's models. */
export function resolveVendorModel(
  node: { vendor?: Vendor; model?: string; role: string }, routes: Route[],
  ctx: { vendors: readonly Vendor[]; masterVendor: Vendor; models: Partial<Record<Vendor, string>> },
): { vendor: Vendor; model: string | null; ignoredRoute?: Route } {
  const route = routes.find((r) => r.role === node.role);
  let vendor: Vendor = ctx.masterVendor;
  let routeModel: string | null = null;
  let ignoredRoute: Route | undefined;
  if (node.vendor) {
    vendor = node.vendor;
    if (route && route.vendor === vendor) routeModel = route.model;
  } else if (route) {
    if (ctx.vendors.includes(route.vendor)) { vendor = route.vendor; routeModel = route.model; } else ignoredRoute = route;
  }
  const model = node.model ?? routeModel ?? ctx.models[vendor] ?? null;
  return ignoredRoute ? { vendor, model, ignoredRoute } : { vendor, model };
}

export function capAutonomy(task: 'edits' | 'full', role: Role): 'edits' | 'full' {
  return task === 'edits' || role.maxAutonomy === 'edits' ? 'edits' : 'full';
}


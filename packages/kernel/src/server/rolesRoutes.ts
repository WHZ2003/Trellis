import type { CatalogSource } from '../models/catalog.js';
import { deleteRole, deleteRoute, listRoles, listRoutes, RoleValidationError, saveRole, setRoute } from '../roles/store.js';
import type { Db } from '../store/db.js';
import { fail, type RouteRequest, type RouteResponse } from './routes.js';

const ok = (body: unknown): RouteResponse => ({ status: 200, body });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function jsonBody(body: Buffer): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(body.toString('utf8'));
    return isObject(v) ? v : null;
  } catch { return null; }
}

/**
 * `/api/roles` and `/api/routes`; null when the path is not one of theirs. A route's model and effort are checked against
 * `catalog`: a Codex route against Codex's fetched list, a Claude route against the built-in values (no fetch, D3).
 */
export async function handleRolesRoute(db: Db, req: RouteRequest, catalog: CatalogSource): Promise<RouteResponse | null> {
  const parts = req.pathname.split('/').filter((p) => p !== '');
  if (parts[0] !== 'api' || (parts[1] !== 'roles' && parts[1] !== 'routes') || parts.length > 3) return null;
  let name: string | undefined;
  try { name = parts[2] === undefined ? undefined : decodeURIComponent(parts[2]); } catch { return fail(400, 'bad path'); }
  const m = req.method;
  if (parts[1] === 'roles' && name === undefined) {
    if (m !== 'GET' && m !== 'HEAD') return fail(405, 'method not allowed');
    return ok({ roles: listRoles(db), routes: listRoutes(db) });
  }
  if (name === undefined) return null;
  try {
    if (m === 'PUT') {
      const body = jsonBody(req.body);
      if (!body) return fail(400, 'the body must be a JSON object');
      if (parts[1] === 'roles') return ok(saveRole(db, { ...body, name }));
      const c = body.vendor === 'codex' ? await catalog.get() : catalog.peek();
      return ok(setRoute(db, { ...body, role: name }, c));
    }
    if (m === 'DELETE') {
      if (parts[1] === 'roles') {
        const result = deleteRole(db, name);
        return result === 'none' ? fail(404, 'role not found') : ok({ result });
      }
      return deleteRoute(db, name) ? ok({ ok: true }) : fail(404, 'route not found');
    }
  } catch (e) {
    if (e instanceof RoleValidationError) return fail(400, e.message);
    throw e;
  }
  return fail(405, 'method not allowed');
}

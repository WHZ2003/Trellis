import type { Vendor } from '../core/types.js';
import { effortProblem, modelProblem } from '../models/catalog.js';
import type { ModelCatalog } from '../server/apiTypes.js';
import type { Db } from '../store/db.js';
import { UsageError } from '../cli/args.js';
import { listRoutes, resolveNodeSettings } from './store.js';
import { ORCHESTRATOR_ROLE, type Route } from './types.js';

/** What decides the master's vendor, model and effort: its own choice, then the 主控 card's route, then the task's defaults. */
export interface MasterInput {
  masterVendor: Vendor; masterModel?: string; masterEffort?: string;
  vendors: readonly Vendor[]; models: Partial<Record<Vendor, string>>; efforts: Partial<Record<Vendor, string>>;
  catalog?: ModelCatalog;
}

/** The master's vendor, model and effort: its own choice, else the 主控 card's route (on the master's vendor), else the task default. */
export function masterSettings(routes: Route[], input: MasterInput): ReturnType<typeof resolveNodeSettings> {
  return resolveNodeSettings({
    role: ORCHESTRATOR_ROLE, vendor: input.masterVendor,
    ...(input.masterModel !== undefined ? { model: input.masterModel } : {}),
    ...(input.masterEffort !== undefined ? { effort: input.masterEffort } : {}),
  }, routes, input);
}

/** The master's vendor when none is chosen: the card's route vendor when the task uses it, else claude. */
export function defaultMasterVendor(db: Db, vendors: readonly Vendor[]): Vendor {
  const route = listRoutes(db).find((r) => r.role === ORCHESTRATOR_ROLE);
  return route && vendors.includes(route.vendor) ? route.vendor : 'claude';
}

/** The master's vendor for a graph run (`--master`, else the default); a usage error when `--vendors` lacks it. */
export function resolveMasterVendor(db: Db, graph: { master?: Vendor; vendors: readonly Vendor[] }): Vendor {
  const master = graph.master ?? defaultMasterVendor(db, graph.vendors);
  if (!graph.vendors.includes(master)) throw new UsageError(`--vendors must include the master vendor (${master})`);
  return master;
}

/** The first problem with the master's own model or effort choice (prefixed `master model: ` / `master effort: `); null when none. */
export function masterChoiceProblem(catalog: ModelCatalog, routes: Route[], input: MasterInput): string | null {
  if (input.masterModel !== undefined) {
    const p = modelProblem(catalog, input.masterVendor, input.masterModel);
    if (p) return `master model: ${p}`;
  }
  if (input.masterEffort !== undefined) {
    const { model } = masterSettings(routes, { ...input, catalog: undefined });
    const p = effortProblem(catalog, input.masterVendor, model, input.masterEffort);
    if (p) return `master effort: ${p}`;
  }
  return null;
}

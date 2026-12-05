// The models and reasoning efforts each CLI offers (Plan 6a, D3/D4). Claude's are the CLI's own aliases; Codex's come from
// `codex app-server` (codexModels.ts) and fall back to "default model only" when they cannot be fetched.
import type { Vendor } from '../core/types.js';
import type { ModelCatalog, ModelOption, VendorModels } from '../server/apiTypes.js';
import { loadCodexModels } from './codexModels.js';

export const CLAUDE_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export const CODEX_FALLBACK_EFFORTS: readonly string[] = ['low', 'medium', 'high'];
/** Aliases of `claude --model`; each is checked live (test/live/catalog.live.test.ts). */
export const CLAUDE_MODELS: readonly ModelOption[] = ['fable', 'opus', 'sonnet', 'haiku'].map((value) => ({
  value, label: value.charAt(0).toUpperCase() + value.slice(1), efforts: [...CLAUDE_EFFORTS], defaultEffort: null,
}));

/** How long after a failed Codex load `get()` keeps answering with the fallback before it tries again. */
export const RETRY_AFTER_MS = 60_000;

const claudeModels = (): VendorModels => ({ models: CLAUDE_MODELS.map((m) => ({ ...m, efforts: [...m.efforts] })),
  efforts: [...CLAUDE_EFFORTS], source: 'builtin' });
const codexFallback = (): VendorModels => ({ models: [], efforts: [...CODEX_FALLBACK_EFFORTS], source: 'fallback' });

/** The efforts a model supports; `null` is the default model; a model not in the list (a legacy hand-typed value) is not judged. */
export function effortsFor(c: ModelCatalog, vendor: Vendor, model: string | null): string[] {
  const v = c[vendor];
  if (model === null) return v.efforts;
  const found = v.models.find((m) => m.value === model);
  if (found) return found.efforts;
  return vendor === 'claude' ? [...CLAUDE_EFFORTS] : v.efforts;
}

const list = (values: readonly string[], none: string): string => (values.length > 0 ? values.join(', ') : none);

/** A sentence for a person or a model when `model` is not offered by `vendor`; null when it is. */
export function modelProblem(c: ModelCatalog, vendor: Vendor, model: string): string | null {
  const v = c[vendor];
  if (v.models.some((m) => m.value === model)) return null;
  return `model "${model}" is not available on ${vendor}; use one of: ${list(v.models.map((m) => m.value), 'none (only the default)')}, or leave it out.`;
}

/** A sentence when `effort` is not supported by `vendor` (and `model`, when given); null when it is. */
export function effortProblem(c: ModelCatalog, vendor: Vendor, model: string | null, effort: string): string | null {
  const allowed = effortsFor(c, vendor, model);
  if (allowed.includes(effort)) return null;
  return `effort "${effort}" is not supported by ${vendor}${model !== null ? ` model "${model}"` : ''}; use one of: ${list(allowed, 'none')}, or leave it out.`;
}

/**
 * The first problem with a task's default model and effort per vendor (the command line's flags, a new-task request),
 * prefixed with `label(vendor, 'model' | 'effort')`; null when every value is offered. An effort is checked against the
 * vendor's default model for the task.
 */
export function defaultsProblem(c: ModelCatalog, models: Partial<Record<Vendor, string>>, efforts: Partial<Record<Vendor, string>>,
  label: (vendor: Vendor, what: 'model' | 'effort') => string): string | null {
  for (const [vendor, model] of Object.entries(models) as [Vendor, string][]) {
    const p = modelProblem(c, vendor, model);
    if (p) return `${label(vendor, 'model')}: ${p}`;
  }
  for (const [vendor, effort] of Object.entries(efforts) as [Vendor, string][]) {
    const p = effortProblem(c, vendor, models[vendor] ?? null, effort);
    if (p) return `${label(vendor, 'effort')}: ${p}`;
  }
  return null;
}

export interface CatalogSource {
  /** Fetches Codex's models when needed (one request at a time) and returns the catalog; never rejects. */
  get(): Promise<ModelCatalog>;
  /** The catalog as known now, without fetching; Codex is the fallback until a fetch has succeeded. */
  peek(): ModelCatalog;
}

/** The catalog for a task run with `vendors`: Codex's list is fetched only when the task uses Codex (D3). */
export function catalogFor(source: CatalogSource, vendors: readonly Vendor[]): Promise<ModelCatalog> {
  return vendors.includes('codex') ? source.get() : Promise.resolve(source.peek());
}

export function createModelCatalog(deps: { loadCodex?: () => Promise<VendorModels>; now?: () => number } = {}): CatalogSource {
  const loadCodex = deps.loadCodex ?? (() => loadCodexModels());
  const now = deps.now ?? Date.now;
  let codex: VendorModels = codexFallback();
  let loaded = false;
  let failedAt: number | undefined;
  let inflight: Promise<void> | undefined;

  const peek = (): ModelCatalog => ({ claude: claudeModels(), codex });
  const get = async (): Promise<ModelCatalog> => {
    if (!loaded && !inflight && (failedAt === undefined || now() - failedAt >= RETRY_AFTER_MS)) {
      inflight = loadCodex().then(
        (v) => { codex = v; loaded = true; failedAt = undefined; },
        () => { codex = codexFallback(); failedAt = now(); },
      ).finally(() => { inflight = undefined; });
    }
    if (inflight) await inflight;
    return peek();
  };
  return { get, peek };
}

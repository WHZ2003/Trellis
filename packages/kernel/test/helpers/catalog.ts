import { CODEX_FALLBACK_EFFORTS, createModelCatalog, type CatalogSource } from '../../src/models/catalog.js';
import type { ModelCatalog, ModelOption } from '../../src/server/apiTypes.js';

/** A Codex model for a test catalog. */
export const codexModel = (value: string, efforts: string[] = ['low', 'medium', 'high']): ModelOption =>
  ({ value, label: value, efforts, defaultEffort: null });

/**
 * A catalog with Claude's built-in values and the given Codex models (each named model offers low, medium and high
 * unless given as a `ModelOption`); with no Codex models it is the fallback catalog. It never starts a CLI.
 */
export function catalogWith(codex: (string | ModelOption)[] = [], codexEfforts: string[] = [...CODEX_FALLBACK_EFFORTS]): ModelCatalog {
  const claude = createModelCatalog({ loadCodex: () => Promise.reject(new Error('test')) }).peek().claude;
  const models = codex.map((m) => (typeof m === 'string' ? codexModel(m) : m));
  return { claude, codex: { models, efforts: codexEfforts, source: models.length > 0 ? 'cli' : 'fallback' } };
}

/** The fallback catalog: Claude's built-in values, Codex with only the default model. */
export const FALLBACK = catalogWith();

/** A catalog source that always answers `c` and counts the calls to `get()`. */
export function sourceOf(c: ModelCatalog = FALLBACK): CatalogSource & { gets: number } {
  const s = { gets: 0, get: async () => { s.gets += 1; return c; }, peek: () => c };
  return s;
}

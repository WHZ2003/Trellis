import type { ModelCatalog, Vendor } from '@trellis/api';

/** `vendor` null means "not set" (only offered where a picker allows it). */
export interface ModelChoice { vendor: Vendor | null; model: string | null }

/**
 * The efforts a vendor/model pair accepts. No CLI chosen: none. No model (the CLI's default) or a model the catalog does
 * not know (a hand-typed legacy name): the vendor's own list. Before the catalog has loaded: none known.
 */
export function effortOptions(c: ModelCatalog | null, vendor: Vendor | null, model: string | null): string[] {
  if (c === null || vendor === null) return [];
  const vm = c[vendor];
  const option = model === null ? undefined : vm.models.find((m) => m.value === model);
  return option === undefined ? vm.efforts : option.efforts;
}

/** The effort to keep after the model changed: it falls back to the default (null) when the new model does not take it. */
export function keepEffort(c: ModelCatalog | null, vendor: Vendor | null, model: string | null, effort: string | null): string | null {
  if (effort === null || c === null) return effort;
  return effortOptions(c, vendor, model).includes(effort) ? effort : null;
}

/** Option value: '' (not set) or `${vendor}|${model ?? ''}`. */
export function encodeChoice(c: ModelChoice): string {
  return c.vendor === null ? '' : `${c.vendor}|${c.model ?? ''}`;
}

export function decodeChoice(v: string): ModelChoice {
  const i = v.indexOf('|');
  if (i < 0) return { vendor: null, model: null };
  const model = v.slice(i + 1);
  return { vendor: v.slice(0, i) as Vendor, model: model === '' ? null : model };
}

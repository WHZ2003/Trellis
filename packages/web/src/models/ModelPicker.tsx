import type { ModelCatalog, Vendor } from '@trellis/api';
import { S } from '../strings';
import { decodeChoice, effortOptions, encodeChoice, type ModelChoice } from './options';

/**
 * One dropdown with a group per CLI: the CLI's "default" first, then its models. A value the catalog does not list (a
 * hand-typed legacy name) stays selectable as "<value>（自定义）"; the catalog not being loaded yet shows just the value.
 */
export function ModelPicker(p: {
  label: string; catalog: ModelCatalog | null; vendors: readonly Vendor[]; value: ModelChoice; onChange(v: ModelChoice): void;
  allowUnset?: boolean; unsetLabel?: string; disabled?: boolean;
  /** Leave out each CLI's own "default" option (the unset option stands for it). */
  noGroupDefault?: boolean;
}) {
  const { catalog, value } = p;
  // The current CLI always has its group, even if the task no longer lists it.
  const vendors = value.vendor !== null && !p.vendors.includes(value.vendor) ? [...p.vendors, value.vendor] : p.vendors;
  return (
    <label className="field"><span>{p.label}</span>
      <select value={encodeChoice(value)} disabled={p.disabled === true} onChange={(e) => p.onChange(decodeChoice(e.target.value))}>
        {p.allowUnset === true && <option value="">{p.unsetLabel ?? S.models.default}</option>}
        {vendors.map((v) => {
          const listed = catalog?.[v].models ?? [];
          const custom = value.vendor === v && value.model !== null && !listed.some((m) => m.value === value.model) ? value.model : null;
          return (
            <optgroup key={v} label={S.models.group[v]}>
              {p.noGroupDefault !== true && <option value={encodeChoice({ vendor: v, model: null })}>{S.models.groupDefault[v]}</option>}
              {listed.map((m) => <option key={m.value} value={encodeChoice({ vendor: v, model: m.value })}>{m.label}</option>)}
              {custom !== null && <option value={encodeChoice({ vendor: v, model: custom })}>{catalog === null ? custom : S.models.custom(custom)}</option>}
            </optgroup>
          );
        })}
      </select></label>
  );
}

/** The reasoning-effort dropdown of a vendor/model pair. With no CLI chosen it only offers "default" and is disabled. */
export function EffortPicker(p: {
  label: string; catalog: ModelCatalog | null; vendor: Vendor | null; model: string | null; value: string | null;
  onChange(e: string | null): void; disabled?: boolean; unsetLabel?: string;
}) {
  const options = effortOptions(p.catalog, p.vendor, p.model);
  const custom = p.value !== null && !options.includes(p.value) ? p.value : null;
  return (
    <label className="field"><span>{p.label}</span>
      <select value={p.value ?? ''} disabled={p.disabled === true || p.vendor === null} onChange={(e) => p.onChange(e.target.value === '' ? null : e.target.value)}>
        <option value="">{p.unsetLabel ?? S.models.default}</option>
        {options.map((e) => <option key={e} value={e}>{e}</option>)}
        {custom !== null && <option value={custom}>{p.catalog === null ? custom : S.models.custom(custom)}</option>}
      </select></label>
  );
}

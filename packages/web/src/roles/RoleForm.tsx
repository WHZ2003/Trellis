import { useState, type FormEvent } from 'react';
import type { Role, RoleView, Route, Vendor } from '@trellis/api';
import type { Api } from '../api/client';
import { EffortPicker, ModelPicker } from '../models/ModelPicker';
import { keepEffort } from '../models/options';
import { useModels } from '../models/useModels';
import { S } from '../strings';

const R = S.rolesPage;
const VENDORS: Vendor[] = ['claude', 'codex'];
export type RoleFormApi = Pick<Api, 'saveRole' | 'setRoute' | 'deleteRoute'> & Partial<Pick<Api, 'getModels'>>;

const lines = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter((l) => l !== '');

/**
 * Edits one role (or makes a new one when `role` is null) together with its route. Saving sends every field; a failure
 * shows the service's error text as it is and keeps the form open.
 */
export function RoleForm(props: { api: RoleFormApi; role: RoleView | null; route: Route | null; roleNames: string[]; onDone(): void }) {
  const { api, role, route } = props;
  const [name, setName] = useState(role?.name ?? '');
  const [title, setTitle] = useState(role?.title ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const [paths, setPaths] = useState((role?.writablePaths ?? []).join('\n'));
  const [autonomy, setAutonomy] = useState<Role['maxAutonomy']>(role?.maxAutonomy ?? 'full');
  const [commands, setCommands] = useState((role?.doneCommands ?? []).join('\n'));
  const [reviewOn, setReviewOn] = useState(role?.review.enabled ?? true);
  const [reviewVendor, setReviewVendor] = useState<Role['review']['vendor']>(role?.review.vendor ?? 'other');
  const [reviewRole, setReviewRole] = useState(role?.review.role ?? 'reviewer');
  const [vendor, setVendor] = useState<Vendor | null>(route?.vendor ?? null);
  const [model, setModel] = useState<string | null>(route?.model ?? null);
  const [effort, setEffort] = useState<string | null>(route?.effort ?? null);
  const catalog = useModels(api as Pick<Api, 'getModels'>);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const master = role?.master === true;

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const roleName = role?.name ?? name.trim();
    setBusy(true);
    try {
      await api.saveRole(roleName, {
        title, description, writablePaths: lines(paths), maxAutonomy: autonomy, doneCommands: lines(commands),
        review: { enabled: reviewOn, vendor: reviewVendor, role: reviewRole },
      });
      if (vendor !== null) {
        if (route === null || route.vendor !== vendor || route.model !== model || route.effort !== effort) await api.setRoute(roleName, { vendor, model, effort });
      } else if (route !== null) {
        await api.deleteRoute(roleName);
      }
      props.onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <form className="card form role-form" aria-label={role === null ? R.newFormTitle : R.formTitle(role.name)} onSubmit={(e) => { void submit(e); }} noValidate>
      <h3>{role === null ? R.newFormTitle : R.formTitle(role.name)}</h3>
      {role === null && (
        <label className="field"><span>{R.field.name}</span>
          <input type="text" value={name} onChange={(e) => setName(e.target.value)} /></label>
      )}
      <label className="field"><span>{R.field.title}</span>
        <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} /></label>
      <label className="field"><span>{master ? R.field.planning : R.field.description}</span>
        <textarea rows={4} value={description} onChange={(e) => setDescription(e.target.value)} /></label>
      {master && <p className="muted">{R.masterHint}</p>}
      <div className="field-row">
        <ModelPicker label={R.field.vendor} catalog={catalog} vendors={VENDORS} allowUnset unsetLabel={R.noVendor} value={{ vendor, model }}
          onChange={(c) => { setVendor(c.vendor); setModel(c.model); setEffort(c.vendor === null ? null : keepEffort(catalog, c.vendor, c.model, effort)); }} />
        <EffortPicker label={R.field.effort} catalog={catalog} vendor={vendor} model={model} value={effort} onChange={setEffort} />
      </div>
      {!master && <>
      <label className="field"><span>{R.field.writablePaths}</span>
        <textarea rows={3} value={paths} onChange={(e) => setPaths(e.target.value)} /></label>
      <label className="field"><span>{R.field.maxAutonomy}</span>
        <select value={autonomy} onChange={(e) => setAutonomy(e.target.value as Role['maxAutonomy'])}>
          <option value="edits">{R.autonomy.edits}</option>
          <option value="full">{R.autonomy.full}</option>
        </select></label>
      <p className="muted">{R.autonomyHint}</p>
      <label className="field"><span>{R.field.doneCommands}</span>
        <textarea rows={3} value={commands} onChange={(e) => setCommands(e.target.value)} /></label>
      <label className="check"><input type="checkbox" checked={reviewOn} onChange={(e) => setReviewOn(e.target.checked)} />{R.field.reviewEnabled}</label>
      <div className="field-row">
        <label className="field"><span>{R.field.reviewVendor}</span>
          <select value={reviewVendor} onChange={(e) => setReviewVendor(e.target.value as Role['review']['vendor'])}>
            {(['other', 'claude', 'codex'] as const).map((v) => <option key={v} value={v}>{R.reviewVendor[v]}</option>)}
          </select></label>
        <label className="field"><span>{R.field.reviewRole}</span>
          <input type="text" list="role-names" value={reviewRole} onChange={(e) => setReviewRole(e.target.value)} />
          <datalist id="role-names">{props.roleNames.map((n) => <option key={n} value={n} />)}</datalist></label>
      </div>
      </>}
      {error !== null && <p className="notice notice-error" role="alert">{R.saveFailed(error)}</p>}
      <div className="form-actions">
        <button type="button" className="btn" onClick={props.onDone}>{R.cancel}</button>
        <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? R.saving : R.save}</button>
      </div>
    </form>
  );
}

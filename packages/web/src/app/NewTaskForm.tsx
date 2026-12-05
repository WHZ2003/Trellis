import { useState, type FormEvent } from 'react';
import type { NewTaskRequest, Vendor } from '@trellis/api';
import type { Api } from '../api/client';
import { EffortPicker, ModelPicker } from '../models/ModelPicker';
import { keepEffort } from '../models/options';
import { useModels } from '../models/useModels';
import { useRoles } from '../roles/useRoles';
import { S } from '../strings';

const VENDORS: readonly Vendor[] = ['claude', 'codex'];

/** Full autonomy has no sandbox on Windows; the page says so before the task starts. */
function onWindows(): boolean {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  return /win/i.test(nav.userAgentData?.platform ?? nav.platform ?? '');
}

const isInt = (raw: string, min: number, max: number): boolean => {
  const n = Number(raw);
  return raw.trim() !== '' && Number.isInteger(n) && n >= min && n <= max;
};

/** The same rules as the command line's graph mode; returns the request, or the first problem found. */
function build(f: {
  title: string; text: string; master: Vendor; masterModel: string; masterEffort: string; vendors: Vendor[]; models: Partial<Record<Vendor, string>>; efforts: Partial<Record<Vendor, string>>;
  autonomy: 'edits' | 'full'; maxParallel: string; gateFixMax: string; maxDepth: string; review: boolean;
}): { request: NewTaskRequest } | { error: string } {
  if (f.text.trim() === '') return { error: S.newTask.errTextRequired };
  if (f.vendors.length === 0) return { error: S.newTask.errVendorsRequired };
  if (!f.vendors.includes(f.master)) return { error: S.newTask.errMasterNotInVendors };
  if (!isInt(f.maxParallel, 1, 8)) return { error: S.newTask.errMaxParallel };
  if (!isInt(f.gateFixMax, 0, 5)) return { error: S.newTask.errGateFixMax };
  if (!isInt(f.maxDepth, 1, 3)) return { error: S.newTask.errMaxDepth };
  const models: Partial<Record<Vendor, string>> = {};
  const efforts: Partial<Record<Vendor, string>> = {};
  for (const v of f.vendors) {
    const m = f.models[v];
    if (m !== undefined && m !== '') models[v] = m;
    const e = f.efforts[v];
    if (e !== undefined && e !== '') efforts[v] = e;
  }
  const request: NewTaskRequest = {
    text: f.text, masterVendor: f.master, vendors: f.vendors, autonomy: f.autonomy,
    maxParallel: Number(f.maxParallel), gateFixMax: Number(f.gateFixMax),
  };
  if (f.title.trim() !== '') request.title = f.title.trim();
  if (!f.review) request.review = false;
  if (Number(f.maxDepth) !== 1) request.maxDepth = Number(f.maxDepth); // 1 is the kernel's default
  if (f.masterModel !== '') request.masterModel = f.masterModel;
  if (f.masterEffort !== '') request.masterEffort = f.masterEffort;
  if (Object.keys(models).length > 0) request.models = models;
  if (Object.keys(efforts).length > 0) request.efforts = efforts;
  return { request };
}

export function NewTaskForm(props: { api: Pick<Api, 'createTask'> & Partial<Pick<Api, 'getModels' | 'roles'>>; onCreated: (taskId: string) => void; onCancel?: () => void }) {
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  // null until the user picks one: then the vendor follows the 主控 card's route (once the roles have loaded)
  const [masterPick, setMasterPick] = useState<Vendor | null>(null);
  const [masterModel, setMasterModel] = useState('');
  const [masterEffort, setMasterEffort] = useState('');
  const rolesData = useRoles(props.api as Pick<Api, 'roles'>).data;
  const masterRole = rolesData?.roles.find((r) => r.master === true);
  const route = masterRole === undefined ? undefined : rolesData?.routes.find((r) => r.role === masterRole.name);
  const master: Vendor = masterPick ?? (route?.vendor as Vendor | undefined) ?? 'claude';
  const onCard = route !== undefined && route.vendor === master;
  const cardModel = onCard ? route.model : undefined;
  const cardEffort = onCard ? route.effort : undefined;
  const [vendors, setVendors] = useState<Vendor[]>([...VENDORS]);
  const [models, setModels] = useState<Partial<Record<Vendor, string>>>({});
  const [efforts, setEfforts] = useState<Partial<Record<Vendor, string>>>({});
  const catalog = useModels(props.api as Pick<Api, 'getModels'>);
  const [autonomy, setAutonomy] = useState<'edits' | 'full'>('edits');
  const [maxParallel, setMaxParallel] = useState('2');
  const [gateFixMax, setGateFixMax] = useState('2');
  const [maxDepth, setMaxDepth] = useState('1');
  const [review, setReview] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const toggle = (v: Vendor): void => {
    setVendors((cur) => VENDORS.filter((x) => (x === v ? !cur.includes(x) : cur.includes(x))));
  };

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const built = build({ title, text, master, masterModel, masterEffort, vendors, models, efforts, autonomy, maxParallel, gateFixMax, maxDepth, review });
    if ('error' in built) { setError(built.error); return; }
    setError(null);
    setBusy(true);
    try {
      const { taskId } = await props.api.createTask(built.request);
      props.onCreated(taskId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <form className="card form" onSubmit={(e) => { void submit(e); }} noValidate>
      <label className="field">
        <span>{S.newTask.title}</span>
        <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={S.newTask.titleHint} />
      </label>
      <label className="field">
        <span>{S.newTask.text}</span>
        <textarea rows={8} value={text} onChange={(e) => setText(e.target.value)} placeholder={S.newTask.textHint} />
      </label>
      <label className="field">
        <span>{S.newTask.master}</span>
        <select value={master} onChange={(e) => { setMasterPick(e.target.value as Vendor); setMasterModel(''); setMasterEffort(''); }}>
          {VENDORS.map((v) => <option key={v} value={v}>{S.vendor[v]}</option>)}
        </select>
      </label>
      <div className="field-row">
        <ModelPicker label={S.newTask.masterModel} catalog={catalog} vendors={[master]} allowUnset noGroupDefault
          unsetLabel={cardModel ? S.newTask.byCard(cardModel) : S.newTask.byTask}
          value={{ vendor: masterModel === '' ? null : master, model: masterModel === '' ? null : masterModel }}
          onChange={(c) => {
            const m = c.vendor === null ? '' : (c.model ?? '');
            setMasterPick(master); // a picked model pins the vendor, so roles loading late cannot change it
            setMasterModel(m);
            setMasterEffort((cur) => keepEffort(catalog, master, m === '' ? (cardModel ?? models[master] ?? null) : m, cur || null) ?? '');
          }} />
        <EffortPicker label={S.newTask.masterEffort} catalog={catalog} vendor={master}
          model={masterModel || cardModel || models[master] || null}
          unsetLabel={cardEffort ? S.newTask.byCard(cardEffort) : S.newTask.byTask}
          value={masterEffort || null} onChange={(e) => { setMasterPick(master); setMasterEffort(e ?? ''); }} />
      </div>
      <fieldset className="field">
        <legend>{S.newTask.vendors}</legend>
        {VENDORS.map((v) => (
          <label key={v} className="check">
            <input type="checkbox" checked={vendors.includes(v)} onChange={() => toggle(v)} />
            {S.vendor[v]}
          </label>
        ))}
      </fieldset>
      {VENDORS.map((v) => (
        <div key={v} className="field-row">
          <ModelPicker label={`${S.vendor[v]} ${S.newTask.model}`} catalog={catalog} vendors={[v]} disabled={!vendors.includes(v)}
            value={{ vendor: v, model: models[v] || null }}
            onChange={(c) => {
              setModels((cur) => ({ ...cur, [v]: c.model ?? '' }));
              setEfforts((cur) => ({ ...cur, [v]: keepEffort(catalog, v, c.model, cur[v] || null) ?? '' }));
            }} />
          <EffortPicker label={`${S.vendor[v]} ${S.newTask.effort}`} catalog={catalog} vendor={v} model={models[v] || null} disabled={!vendors.includes(v)}
            value={efforts[v] || null} onChange={(e) => setEfforts((cur) => ({ ...cur, [v]: e ?? '' }))} />
        </div>
      ))}
      <label className="field">
        <span>{S.newTask.autonomy}</span>
        <select value={autonomy} onChange={(e) => setAutonomy(e.target.value as 'edits' | 'full')}>
          <option value="edits">{S.newTask.autonomyEdits}</option>
          <option value="full">{S.newTask.autonomyFull}</option>
        </select>
      </label>
      {autonomy === 'full' && onWindows() && <p className="notice notice-warn">{S.newTask.fullWindowsWarning}</p>}
      <div className="field-row">
        <label className="field">
          <span>{S.newTask.maxParallel}</span>
          <input type="number" min={1} max={8} value={maxParallel} onChange={(e) => setMaxParallel(e.target.value)} />
        </label>
        <label className="field">
          <span>{S.newTask.gateFixMax}</span>
          <input type="number" min={0} max={5} value={gateFixMax} onChange={(e) => setGateFixMax(e.target.value)} />
        </label>
        <label className="field">
          <span>{S.newTask.maxDepth}</span>
          <input type="number" min={1} max={3} value={maxDepth} onChange={(e) => setMaxDepth(e.target.value)} />
        </label>
      </div>
      <label className="check">
        <input type="checkbox" checked={review} onChange={(e) => setReview(e.target.checked)} />
        {S.newTask.review}
      </label>
      <p className="muted">{S.newTask.reviewHint}</p>
      {error !== null && <p className="notice notice-error" role="alert">{error}</p>}
      <div className="form-actions">
        {props.onCancel && <button type="button" className="btn" onClick={props.onCancel}>{S.newTask.cancel}</button>}
        <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? S.newTask.submitting : S.newTask.submit}</button>
      </div>
    </form>
  );
}

import { useMemo, useRef, useState } from 'react';
import type { HumanRequestView, ModelCatalog, PlanNodeSpec, PlanSpec, Vendor } from '@trellis/api';
import type { Api } from '../api/client';
import { EffortPicker, ModelPicker } from '../models/ModelPicker';
import { keepEffort, type ModelChoice } from '../models/options';
import { useModels } from '../models/useModels';
import { RespondOutcome } from '../requests/RequestCard';
import { locked, useRespond } from '../requests/useRespond';
import { S } from '../strings';
import { useRoles } from '../roles/useRoles';
import { parsePlanDetail } from './planGraph';

const BOTH: Vendor[] = ['claude', 'codex'];

/** One editable table row. `uid` identifies it across edits; `origKey` is the key the server's error messages know it by. */
interface Row {
  uid: number; origKey: string | null;
  key: string; title: string; goal: string; deliverables: string; resources: string; boundaries: string;
  doneCommands: string;
  /** A number is the uid of another row (so a rename follows); a string is a key outside the plan, kept as it is. */
  dependsOn: (number | string)[]; readOnly: boolean; mayDelegate: boolean; vendor: Vendor | null; model: string | null; effort: string | null; role: string;
  /** Comma-separated owned path globs and interface tags. */
  ownsPaths: string; ownsInterfaces: string;
  /** The plan's own vendor/model/effort; they go back unchanged until the user touches this row's model or effort picker. */
  orig: { vendor: Vendor | null; model: string | null; effort: string | null }; touched: boolean;
}

const toRow = (n: PlanNodeSpec, uid: number, uids: Map<string, number>): Row => ({
  uid, origKey: n.key, key: n.key, title: n.title, goal: n.goal, deliverables: n.deliverables, resources: n.resources ?? '',
  boundaries: n.boundaries ?? '', doneCommands: (n.doneCommands ?? []).join('\n'), dependsOn: (n.dependsOn ?? []).map((k) => uids.get(k) ?? k),
  readOnly: n.readOnly === true, mayDelegate: n.mayDelegate === true, vendor: n.vendor ?? null, model: n.model ?? null, effort: n.effort ?? null, role: n.role ?? '',
  ownsPaths: (n.owns?.paths ?? []).join(', '), ownsInterfaces: (n.owns?.interfaces ?? []).join(', '),
  orig: { vendor: n.vendor ?? null, model: n.model ?? null, effort: n.effort ?? null }, touched: false,
});

/**
 * What the model picker shows for a row. A model with no vendor (the task decides the vendor) shows under the CLI whose
 * catalog lists it; a model no catalog lists is shown under the first CLI as a custom entry.
 */
function shownChoice(r: Row, catalog: ModelCatalog | null, vendors: readonly Vendor[]): ModelChoice {
  if (r.vendor !== null || r.model === null) return { vendor: r.vendor, model: r.model };
  const owner = catalog === null ? undefined : vendors.find((v) => catalog[v].models.some((m) => m.value === r.model));
  return { vendor: owner ?? vendors[0] ?? null, model: r.model };
}

const commaList = (text: string): string[] => text.split(',').map((x) => x.trim()).filter((x) => x !== '');

/** The row back as a plan node: blank optional fields are left out, command lines are trimmed and empty ones dropped. */
function toSpec(r: Row, rows: Row[]): PlanNodeSpec {
  const spec: PlanNodeSpec = {
    key: r.key.trim(), title: r.title, goal: r.goal, deliverables: r.deliverables,
    doneCommands: r.doneCommands.split('\n').map((c) => c.trim()).filter((c) => c !== ''),
  };
  if (r.resources.trim() !== '') spec.resources = r.resources;
  if (r.boundaries.trim() !== '') spec.boundaries = r.boundaries;
  const deps = r.dependsOn
    .map((d) => (typeof d === 'number' ? rows.find((o) => o.uid === d)?.key.trim() ?? '' : d))
    .filter((k) => k !== '');
  if (deps.length > 0) spec.dependsOn = deps;
  if (r.readOnly) spec.readOnly = true;
  if (r.mayDelegate) spec.mayDelegate = true;
  // No CLI chosen: no model or effort either. A CLI's "default" is the vendor alone.
  const pick = r.touched ? r : r.orig; // an untouched row sends the plan's values as they came (even a model with no vendor)
  if (pick.vendor !== null) spec.vendor = pick.vendor;
  if (pick.model !== null) spec.model = pick.model;
  if (pick.effort !== null) spec.effort = pick.effort;
  if (r.role.trim() !== '') spec.role = r.role.trim();
  const paths = commaList(r.ownsPaths);
  const interfaces = commaList(r.ownsInterfaces);
  if (paths.length > 0 || interfaces.length > 0) spec.owns = { ...(paths.length > 0 ? { paths } : {}), ...(interfaces.length > 0 ? { interfaces } : {}) };
  return spec;
}

/**
 * Sorts the server's validation errors: a message that names one of the plan's keys in quotes (the first such key is
 * the node it is about: `Node "ui" needs …`) belongs to that row, the rest are about the plan as a whole.
 */
function splitErrors(errors: string[], keys: Set<string>): { byKey: Map<string, string[]>; general: string[] } {
  const byKey = new Map<string, string[]>();
  const general: string[] = [];
  for (const e of errors) {
    const key = [...e.matchAll(/"([^"]*)"/g)].map((m) => m[1] as string).find((k) => keys.has(k));
    if (key === undefined) general.push(e);
    else byKey.set(key, [...(byKey.get(key) ?? []), e]);
  }
  return { byKey, general };
}

const blankRow = (uid: number): Row => ({
  uid, origKey: null, key: '', title: '', goal: '', deliverables: '', resources: '', boundaries: '', doneCommands: '', dependsOn: [],
  readOnly: false, mayDelegate: false, vendor: null, model: null, effort: null, role: '', ownsPaths: '', ownsInterfaces: '',
  orig: { vendor: null, model: null, effort: null }, touched: false,
});

/**
 * The review of a proposed plan: an editable table of its nodes, the cost estimate, and the three ways to answer
 * (start with the edited plan, send the planner written feedback, or ask for a whole new plan); the planner is the master,
 * or for a sub-plan the delegating node that owns it. Give it a `key` of the
 * request id (`ownerKey`: the key of the delegating node whose sub-plan this is; none for the master's own plan): a plan that comes back with validation errors is a new request and starts from its own plan.
 */
export function PlanReview(props: {
  api: Pick<Api, 'respond'> & Partial<Pick<Api, 'roles' | 'getModels'>>; request: HumanRequestView; ownerKey?: string | null; disabled?: boolean;
  /** The task's CLI list (null or none: both CLIs); the model pickers offer only these. */
  vendors?: Vendor[] | null;
}) {
  const { api, request } = props;
  const vendors = props.vendors ?? BOTH;
  const catalog = useModels(api as Pick<Api, 'getModels'>);
  /** A delegating node's sub-plan: the node, not the master, revises it. */
  const sub = Boolean(props.ownerKey);
  const detail = useMemo(() => parsePlanDetail(request.detail), [request.detail]);
  const nextUid = useRef(0);
  const [rows, setRows] = useState<Row[]>(() => {
    const specs = detail?.plan.nodes ?? [];
    const first = specs.map((n) => nextUid.current++);
    const uids = new Map<string, number>();
    specs.forEach((n, i) => { if (!uids.has(n.key)) uids.set(n.key, first[i]!); });
    return specs.map((n, i) => toRow(n, first[i]!, uids));
  });
  const [feedback, setFeedback] = useState('');
  const library = useRoles(props.api as Pick<Api, 'roles'>).data?.roles ?? [];
  const { state, submit } = useRespond(api, request.id);
  const off = locked(state) || props.disabled === true; // disabled: this service does not run the task
  const update = (uid: number, patch: Partial<Row>): void => setRows((rs) => rs.map((r) => (r.uid === uid ? { ...r, ...patch } : r)));
  const { byKey, general } = useMemo(
    () => splitErrors(detail?.errors ?? [], new Set(rows.map((r) => r.origKey).filter((k): k is string => k !== null))),
    [detail, rows]);

  if (!detail) return <p className="notice notice-error" role="alert">{S.requests.failed(S.plan.title)}</p>;

  const rename = (row: Row, key: string): void => update(row.uid, { key });
  const remove = (row: Row): void => setRows((rs) => rs
    .filter((r) => r.uid !== row.uid)
    .map((r) => (r.dependsOn.includes(row.uid) ? { ...r, dependsOn: r.dependsOn.filter((d) => d !== row.uid) } : r)));
  const toggleDep = (row: Row, uid: number): void =>
    update(row.uid, { dependsOn: row.dependsOn.includes(uid) ? row.dependsOn.filter((d) => d !== uid) : [...row.dependsOn, uid] });

  const plan: PlanSpec = { nodes: rows.map((r) => toSpec(r, rows)), ...(detail.plan.notes !== undefined ? { notes: detail.plan.notes } : {}) };
  const col = S.plan.col;
  const cell = (label: string, n: number): string => S.plan.cell(label, n);

  return (
    <section className="plan-review" role="region" aria-label={S.plan.title}>
      <header className="plan-head">
        <h2 className="plan-title">{sub ? S.plan.subTitle(props.ownerKey!) : S.plan.masterTitle}</h2>
        <span className="muted">{S.plan.estimate(detail.estimateUsd)}</span>
      </header>

      {general.length > 0 && (
        <ul className="notice notice-error plan-errors" aria-label={S.plan.errorsTitle}>
          {general.map((e, i) => <li key={i}>{e}</li>)}
        </ul>
      )}

      <div className="plan-table-wrap">
        <table className="plan-table" aria-label={S.plan.nodes}>
          <thead>
            <tr>
              <th scope="col">#</th>
              {[col.key, col.title, col.goal, col.deliverables, col.resources, col.boundaries, col.doneCommands, col.dependsOn,
                col.readOnly, col.mayDelegate, col.model, col.effort, col.role, col.ownsPaths, col.ownsInterfaces].map((h) => <th key={h} scope="col">{h}</th>)}
              <th scope="col"><span className="sr-only">{S.plan.addRow}</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && <tr><td colSpan={17} className="muted">{S.plan.emptyPlan}</td></tr>}
            {rows.map((r, i) => {
              const n = i + 1;
              const errs = r.origKey === null ? undefined : byKey.get(r.origKey);
              return (
                <tr key={r.uid} data-plan-row="" {...(errs ? { 'aria-invalid': true } : {})} className={errs ? 'has-error' : undefined}>
                  <td>{n}</td>
                  <td>
                    <input type="text" aria-label={cell(col.key, n)} value={r.key} disabled={off} onChange={(e) => rename(r, e.target.value)} />
                    {errs && <ul className="row-errors">{errs.map((e, j) => <li key={j}>{e}</li>)}</ul>}
                  </td>
                  <td><input type="text" aria-label={cell(col.title, n)} value={r.title} disabled={off} onChange={(e) => update(r.uid, { title: e.target.value })} /></td>
                  <td><textarea rows={2} aria-label={cell(col.goal, n)} value={r.goal} disabled={off} onChange={(e) => update(r.uid, { goal: e.target.value })} /></td>
                  <td><textarea rows={2} aria-label={cell(col.deliverables, n)} value={r.deliverables} disabled={off} onChange={(e) => update(r.uid, { deliverables: e.target.value })} /></td>
                  <td><textarea rows={2} aria-label={cell(col.resources, n)} value={r.resources} disabled={off} onChange={(e) => update(r.uid, { resources: e.target.value })} /></td>
                  <td><textarea rows={2} aria-label={cell(col.boundaries, n)} value={r.boundaries} disabled={off} onChange={(e) => update(r.uid, { boundaries: e.target.value })} /></td>
                  <td><textarea rows={2} aria-label={cell(col.doneCommands, n)} value={r.doneCommands} disabled={off} onChange={(e) => update(r.uid, { doneCommands: e.target.value })} /></td>
                  <td>
                    <div className="plan-deps">
                      {rows.filter((o) => o.uid !== r.uid && o.key.trim() !== '').map((o) => (
                        <label key={o.uid} className="plan-dep">
                          <input type="checkbox" aria-label={S.plan.dependency(n, o.key)} checked={r.dependsOn.includes(o.uid)} disabled={off}
                            onChange={() => toggleDep(r, o.uid)} />
                          <span>{o.key}</span>
                        </label>
                      ))}
                    </div>
                  </td>
                  <td><input type="checkbox" aria-label={cell(col.readOnly, n)} checked={r.readOnly} disabled={off} onChange={(e) => update(r.uid, { readOnly: e.target.checked })} /></td>
                  <td><input type="checkbox" aria-label={cell(col.mayDelegate, n)} checked={r.mayDelegate} disabled={off} onChange={(e) => update(r.uid, { mayDelegate: e.target.checked })} /></td>
                  <td>
                    <ModelPicker label={cell(col.model, n)} catalog={catalog} vendors={vendors} allowUnset unsetLabel={S.plan.vendorDefault} disabled={off}
                      value={shownChoice(r, catalog, vendors)}
                      onChange={(c) => update(r.uid, { vendor: c.vendor, model: c.model, touched: true, effort: keepEffort(catalog, c.vendor, c.model, c.vendor === null ? null : r.effort) })} />
                  </td>
                  <td>
                    <EffortPicker label={cell(col.effort, n)} catalog={catalog} vendor={shownChoice(r, catalog, vendors).vendor} model={r.model} value={r.effort} disabled={off}
                      onChange={(effort) => update(r.uid, { effort, touched: true })} />
                  </td>
                  <td>
                    <select aria-label={cell(col.role, n)} value={r.role} disabled={off} onChange={(e) => update(r.uid, { role: e.target.value })}>
                      <option value="">{S.plan.roleDefault}</option>
                      {r.role !== '' && !library.some((x) => x.name === r.role && !x.master) && <option value={r.role}>{S.plan.roleUnknown(r.role)}</option>}
                      {library.filter((x) => !x.master).map((x) => <option key={x.name} value={x.name}>{x.title}</option>)}
                    </select>
                  </td>
                  <td><input type="text" aria-label={cell(col.ownsPaths, n)} value={r.ownsPaths} disabled={off} onChange={(e) => update(r.uid, { ownsPaths: e.target.value })} /></td>
                  <td><input type="text" aria-label={cell(col.ownsInterfaces, n)} value={r.ownsInterfaces} disabled={off} onChange={(e) => update(r.uid, { ownsInterfaces: e.target.value })} /></td>
                  <td><button type="button" className="btn btn-danger" disabled={off} onClick={() => remove(r)}>{S.plan.deleteRow(n)}</button></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="form-actions plan-add">
        <button type="button" className="btn" disabled={off} onClick={() => setRows((rs) => [...rs, blankRow(nextUid.current++)])}>{S.plan.addRow}</button>
      </div>

      <label className="field"><span>{S.plan.feedback}</span>
        <textarea rows={2} value={feedback} disabled={off} onChange={(e) => setFeedback(e.target.value)} /></label>
      <div className="form-actions">
        <button type="button" className="btn" disabled={off}
          onClick={() => void submit({ decision: 'revise', feedback: sub ? S.plan.subRegenerateFeedback : S.plan.regenerateFeedback })}>
          {S.plan.regenerate}
        </button>
        <button type="button" className="btn" disabled={off || feedback.trim() === ''}
          onClick={() => void submit({ decision: 'revise', feedback: feedback.trim() })}>{sub ? S.plan.subRevise : S.plan.revise}</button>
        <button type="button" className="btn btn-primary" disabled={off} onClick={() => void submit({ decision: 'approve', plan })}>{S.plan.start}</button>
      </div>
      <RespondOutcome state={state} />
    </section>
  );
}

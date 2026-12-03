import { useState, type ReactNode } from 'react';
import type { MemoryEntry, ProposalView } from '@trellis/api';
import type { Api } from '../api/client';
import { S } from '../strings';
import { allFields, FieldsEditor, toForm, type FieldsForm } from './EntryFields';
import { useRun } from './useRun';

const P = S.memoryPage.proposal;
type Resolve = Pick<Api, 'resolveProposal'>;

const asRecord = (x: unknown): Record<string, unknown> => (typeof x === 'object' && x !== null ? x as Record<string, unknown> : {});
const asStrings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((i): i is string => typeof i === 'string') : []);
const str = (x: unknown): string => (typeof x === 'string' ? x : '');

function Card(props: { title: string; proposal: ProposalView; children: ReactNode }) {
  return (
    <section className="proposal-card card" data-proposal={props.proposal.id} aria-label={props.title}>
      <h4>{props.title}</h4>
      {props.children}
    </section>
  );
}

const Brief = ({ e }: { e: MemoryEntry }) => (
  <>
    <strong>{e.title}</strong> <span className="muted">{e.id} · {S.memory.trust[e.trust]}</span>
    <p className="entry-body">{e.body}</p>
    {e.correction !== undefined && <p>{S.memoryPage.detail.wrong}：{e.correction.wrong}<br />{S.memoryPage.detail.right}：{e.correction.right}</p>}
  </>
);

/** Buttons of one proposal; `busy` covers all of them, the refusal shows right under them. */
function Buttons(props: { run: ReturnType<typeof useRun>; children: ReactNode }) {
  return (
    <>
      {props.run.error !== null && <div className="notice notice-error" role="alert">{props.run.error}</div>}
      <div className="card-actions">{props.children}</div>
    </>
  );
}

function Promote({ p, api, onChanged }: { p: ProposalView; api: Resolve; onChanged: () => void }) {
  const preChecked = asStrings(asRecord(p.detail).checked);
  const [checked, setChecked] = useState<Set<string>>(() => new Set(preChecked));
  const r = useRun();
  const groups = new Map<string, MemoryEntry[]>();
  for (const e of p.entries) groups.set(e.taskId ?? '', [...(groups.get(e.taskId ?? '') ?? []), e]);
  const toggle = (id: string): void => setChecked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const ids = p.entries.map((e) => e.id).filter((id) => checked.has(id));
  return (
    <Card title={P.promoteTitle} proposal={p}>
      {[...groups].map(([task, entries]) => (
        <div key={task}>
          <h5>{task === '' ? P.groupNone : P.group(task)}</h5>
          <ul className="plain-list">
            {entries.map((e) => (
              <li key={e.id}>
                <label className="check">
                  <input type="checkbox" checked={checked.has(e.id)} disabled={r.busy} onChange={() => toggle(e.id)} />
                  {e.id} {e.title}
                </label>
              </li>
            ))}
          </ul>
        </div>
      ))}
      <Buttons run={r}>
        <button type="button" className="btn btn-primary" disabled={r.busy || ids.length === 0}
          onClick={() => void r.run(() => api.resolveProposal(p.id, { action: 'accept', entryIds: ids }), onChanged)}>{P.promote}</button>
        <button type="button" className="btn" disabled={r.busy}
          onClick={() => void r.run(() => api.resolveProposal(p.id, { action: 'reject' }), onChanged)}>{P.reject}</button>
      </Buttons>
    </Card>
  );
}

function Conflict({ p, api, onChanged }: { p: ProposalView; api: Resolve; onChanged: () => void }) {
  const d = asRecord(p.detail);
  const cor = p.entries.find((e) => e.id === str(d.correctionId));
  const agent = p.entries.find((e) => e.id === str(d.agentEntryId));
  const r = useRun();
  const resolve = (resolution: 'keep_correction' | 'use_agent'): void => {
    void r.run(() => api.resolveProposal(p.id, { action: 'accept', resolution }), onChanged);
  };
  return (
    <Card title={P.conflictTitle} proposal={p}>
      <div className="conflict-sides">
        <div><h5>{P.correctionSide}</h5>{cor && <Brief e={cor} />}</div>
        <div><h5>{P.agentSide}</h5>{agent && <Brief e={agent} />}</div>
      </div>
      <Buttons run={r}>
        <button type="button" className="btn btn-primary" disabled={r.busy} onClick={() => resolve('keep_correction')}>{P.keepCorrection}</button>
        <button type="button" className="btn" disabled={r.busy} onClick={() => resolve('use_agent')}>{P.useAgent}</button>
      </Buttons>
    </Card>
  );
}

function Invalidate({ p, api, onChanged }: { p: ProposalView; api: Resolve; onChanged: () => void }) {
  const d = asRecord(p.detail);
  const r = useRun();
  return (
    <Card title={P.invalidateTitle} proposal={p}>
      {p.entries.map((e) => <div key={e.id}><Brief e={e} /></div>)}
      <p>{P.invalidateReason(str(d.reason), str(d.byNodeKey))}</p>
      <Buttons run={r}>
        <button type="button" className="btn btn-primary" disabled={r.busy}
          onClick={() => void r.run(() => api.resolveProposal(p.id, { action: 'accept' }), onChanged)}>{P.confirmInvalid}</button>
        <button type="button" className="btn" disabled={r.busy}
          onClick={() => void r.run(() => api.resolveProposal(p.id, { action: 'reject' }), onChanged)}>{P.reject}</button>
      </Buttons>
    </Card>
  );
}

function Merge({ p, api, onChanged }: { p: ProposalView; api: Resolve; onChanged: () => void }) {
  const m = asRecord(asRecord(p.detail).merged);
  const withPair = typeof m.wrong === 'string' || typeof m.right === 'string';
  const [form, setForm] = useState<FieldsForm>(() => toForm({
    title: str(m.title), body: str(m.body), wrong: str(m.wrong), right: str(m.right),
    paths: asStrings(m.paths), symbols: asStrings(m.symbols), keywords: asStrings(m.keywords),
  }));
  const r = useRun();
  return (
    <Card title={P.mergeTitle} proposal={p}>
      <h5>{P.members}</h5>
      <ul className="plain-list">{p.entries.map((e) => <li key={e.id}>{e.id} {e.title}</li>)}</ul>
      <h5>{P.merged}</h5>
      <p className="notice notice-warn">{P.mergeNote}</p>
      <FieldsEditor form={form} withPair={withPair} disabled={r.busy} onChange={(patch) => setForm((f) => ({ ...f, ...patch }))} />
      <Buttons run={r}>
        <button type="button" className="btn btn-primary" disabled={r.busy}
          onClick={() => void r.run(() => api.resolveProposal(p.id, { action: 'accept', fields: allFields(form, withPair) }), onChanged)}>{P.merge}</button>
        <button type="button" className="btn" disabled={r.busy}
          onClick={() => void r.run(() => api.resolveProposal(p.id, { action: 'reject' }), onChanged)}>{P.reject}</button>
      </Buttons>
    </Card>
  );
}

/** The open proposals, one card per kind: promote, conflict, invalidate, merge. */
export function ProposalList(props: { proposals: ProposalView[]; api: Resolve; onChanged: () => void }) {
  const { api, onChanged } = props;
  return (
    <div className="proposal-list">
      {props.proposals.map((p) => {
        switch (p.kind) {
          case 'promote': return <Promote key={p.id} p={p} api={api} onChanged={onChanged} />;
          case 'conflict': return <Conflict key={p.id} p={p} api={api} onChanged={onChanged} />;
          case 'invalidate': return <Invalidate key={p.id} p={p} api={api} onChanged={onChanged} />;
          case 'merge': return <Merge key={p.id} p={p} api={api} onChanged={onChanged} />;
          default: return <p key={p.id} className="muted">{P.unknown}</p>;
        }
      })}
    </div>
  );
}

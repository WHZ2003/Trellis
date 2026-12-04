import { useState, type FormEvent } from 'react';
import type { MemoryEntry } from '@trellis/api';
import type { Api, MemoryFilter } from '../api/client';
import { TopBar } from '../app/TopBar';
import { S } from '../strings';
import { EntryDetail } from './EntryDetail';
import { ProposalList } from './ProposalList';
import { useMemoryPage } from './useMemory';
import { useRun } from './useRun';

const P = S.memoryPage;
type PageApi = Pick<Api, 'listMemory' | 'getMemoryEntry' | 'memoryEntryAction' | 'listProposals' | 'resolveProposal'>;

const DEFAULT_STATUS = 'active,needs_recheck';
const TYPES = ['correction', 'decision', 'fact', 'note'] as const;
const STATUSES = ['active', 'needs_recheck', 'superseded', 'quarantined', 'archived'] as const;
const TRUSTS = ['user_verified', 'agent', 'provisional'] as const;
const SCOPES = ['graph', 'project'] as const;

function Select(props: { label: string; value: string; options: readonly (readonly [string, string])[]; onChange: (v: string) => void }) {
  return (
    <label className="filter">
      <span>{props.label}</span>
      <select value={props.value} onChange={(e) => props.onChange(e.target.value)}>
        {props.options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      </select>
    </label>
  );
}

/** A list of entries, each row opening its detail in place. `listKey` keeps two lists that show the same entry apart. */
function EntryList(props: {
  listKey: string; entries: MemoryEntry[]; api: PageApi; open: string | null; onOpen: (key: string | null) => void; onChanged: () => void;
}) {
  if (props.entries.length === 0) return <p className="muted">{P.empty}</p>;
  return (
    <ul className="entry-list plain-list">
      {props.entries.map((e) => {
        const key = `${props.listKey}:${e.id}`;
        const isOpen = props.open === key;
        return (
          <li key={key} className="entry-row card">
            <div className="entry-head">
              <span className="muted">{e.id}</span>
              <button type="button" className="btn btn-quiet entry-title" aria-expanded={isOpen} onClick={() => props.onOpen(isOpen ? null : key)}>{e.title}</button>
              <span className="badge">{P.type[e.type]}</span>
              <span className="badge">{P.scope[e.scope]}</span>
              <span className="badge">{S.memory.trust[e.trust]}</span>
              <span className="badge">{S.memory.entryStatus[e.status]}</span>
              {e.pinned && <span className="badge badge-running">{P.pinned}</span>}
            </div>
            {isOpen && <EntryDetail api={props.api} entryId={e.id} onChanged={props.onChanged} />}
          </li>
        );
      })}
    </ul>
  );
}

/** One provisional decision with confirm and reject; a refusal of the service shows right beside it. */
function ProvisionalRow(props: { entry: MemoryEntry; api: PageApi; onChanged: () => void }) {
  const { entry: e, api, onChanged } = props;
  const { busy, error, run } = useRun();
  const act = (action: 'confirm' | 'reject'): void => { void run(() => api.memoryEntryAction(e.id, { action }), onChanged); };
  return (
    <li className="entry-row card">
      <div className="entry-head">
        <span className="muted">{e.id}</span>
        <strong>{e.title}</strong>
        <span className="badge">{S.memory.entryStatus[e.status]}</span>
      </div>
      <p className="entry-body">{e.body}</p>
      <p className="muted">{P.provisional.confirmNote}</p>
      <p className="muted">{P.provisional.rejectNote}</p>
      {error !== null && <div className="notice notice-error" role="alert">{error}</div>}
      <div className="card-actions">
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => act('confirm')}>{P.provisional.confirm}</button>
        <button type="button" className="btn" disabled={busy} onClick={() => act('reject')}>{P.provisional.reject}</button>
      </div>
    </li>
  );
}

/**
 * The shared-memory browser: filtered entries, the open proposals, and the entries that wait on the user (needs recheck,
 * quarantined). With a `taskId` it shows only what that task can see. It reloads on every memory change.
 */
export function MemoryPage(props: { api: PageApi; taskId: string | null; onBack(): void }) {
  const { api, taskId } = props;
  const [type, setType] = useState('');
  const [status, setStatus] = useState('');
  const [trust, setTrust] = useState('');
  const [scope, setScope] = useState('');
  const [draftQ, setDraftQ] = useState('');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);

  const filter: MemoryFilter = { status: status === '' ? DEFAULT_STATUS : status, type, trust, scope, q, ...(taskId === null ? {} : { task: taskId }) };
  const { main, recheck, quarantined, proposals, provisional, reloadAll } = useMemoryPage(api, filter);
  const submit = (e: FormEvent): void => { e.preventDefault(); setQ(draftQ.trim()); };
  const all = [P.filter.all, ''] as const;
  const opt = (values: readonly string[], label: (v: string) => string): (readonly [string, string])[] =>
    [[all[1], all[0]], ...values.map((v) => [v, label(v)] as const)];

  const listOf = (l: typeof main, key: string) => {
    if (l.data === null) {
      return l.error !== null
        ? <div className="notice notice-error" role="alert">{S.loadFailed}：{l.error}</div>
        : <p className="muted">{P.loading}</p>;
    }
    return <EntryList listKey={key} entries={l.data.entries} api={api} open={open} onOpen={setOpen} onChanged={reloadAll} />;
  };

  return (
    <>
      <TopBar title={P.title} onBack={props.onBack} backLabel={P.back}>
        {taskId !== null && <span className="muted">{P.scopedTo(taskId)}</span>}
      </TopBar>
      <main className="page memory-page">
        <form className="memory-filters" role="search" aria-label={P.filter.group} onSubmit={submit}>
          <Select label={P.filter.type} value={type} options={opt(TYPES, (v) => P.type[v as keyof typeof P.type])} onChange={setType} />
          <Select label={P.filter.status} value={status}
            options={[['', P.filter.defaultStatus], ...STATUSES.map((v) => [v, S.memory.entryStatus[v]] as const)]} onChange={setStatus} />
          <Select label={P.filter.trust} value={trust} options={opt(TRUSTS, (v) => S.memory.trust[v as keyof typeof S.memory.trust])} onChange={setTrust} />
          <Select label={P.filter.scope} value={scope} options={opt(SCOPES, (v) => P.scope[v as keyof typeof P.scope])} onChange={setScope} />
          <label className="filter"><span>{P.filter.search}</span>
            <input type="text" value={draftQ} onChange={(e) => setDraftQ(e.target.value)} /></label>
          <button type="submit" className="btn">{P.filter.searchGo}</button>
        </form>

        <h2 className="page-title">{P.proposals.title}</h2>
        {proposals.data === null
          ? (proposals.error !== null
            ? <div className="notice notice-error" role="alert">{S.loadFailed}：{proposals.error}</div>
            : <p className="muted">{P.loading}</p>)
          : proposals.data.length === 0
            ? <p className="muted">{P.proposals.empty}</p>
            : <ProposalList proposals={proposals.data} api={api} onChanged={reloadAll} />}

        <section aria-label={P.provisional.title}>
          <h2 className="page-title">{P.provisional.title}</h2>
          <p className="muted">{P.provisional.hint}</p>
          {provisional.data === null
            ? (provisional.error !== null
              ? <div className="notice notice-error" role="alert">{S.loadFailed}：{provisional.error}</div>
              : <p className="muted">{P.loading}</p>)
            : (() => {
              const open = provisional.data.entries.filter((e) => e.trust === 'provisional' && e.type === 'decision' && (e.status === 'active' || e.status === 'needs_recheck'));
              return open.length === 0
                ? <p className="muted">{P.provisional.empty}</p>
                : <ul className="entry-list plain-list">{open.map((e) => <ProvisionalRow key={e.id} entry={e} api={api} onChanged={reloadAll} />)}</ul>;
            })()}
        </section>

        <h2 className="page-title">{P.entriesTitle}</h2>
        {listOf(main, 'main')}

        <h2 className="page-title">{P.recheckTitle}</h2>
        <p className="muted">{P.recheckHint}</p>
        {listOf(recheck, 'recheck')}

        <h2 className="page-title">{P.quarantinedTitle}</h2>
        <p className="muted">{P.quarantinedHint}</p>
        {listOf(quarantined, 'quarantined')}
      </main>
    </>
  );
}

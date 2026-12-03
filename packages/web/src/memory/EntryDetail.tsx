import { useState } from 'react';
import type { MemoryEntry } from '@trellis/api';
import type { Api } from '../api/client';
import { useLoad } from '../api/useLoad';
import { S } from '../strings';
import { changedFields, FieldsEditor, toForm, type FieldsForm } from './EntryFields';
import { memoryRelevant } from './useMemory';
import { useRun } from './useRun';

const P = S.memoryPage;

function EditForm(props: { entry: MemoryEntry; api: Pick<Api, 'memoryEntryAction'>; onDone: () => void }) {
  const { entry, api } = props;
  const original = { title: entry.title, body: entry.body, wrong: entry.correction?.wrong, right: entry.correction?.right, ...entry.triggers };
  const withPair = entry.correction !== undefined;
  const [form, setForm] = useState<FieldsForm>(() => toForm(original));
  const { busy, error, run } = useRun();
  const fields = changedFields(form, original, withPair);
  const unchanged = Object.keys(fields).length === 0;
  return (
    <div className="entry-edit" role="group" aria-label={P.actions.edit}>
      <p className="notice notice-warn">{P.edit.note}</p>
      <FieldsEditor form={form} withPair={withPair} disabled={busy} onChange={(patch) => setForm((f) => ({ ...f, ...patch }))} />
      {error !== null && <div className="notice notice-error" role="alert">{error}</div>}
      <div className="card-actions">
        <button type="button" className="btn btn-primary" disabled={busy || unchanged} title={unchanged ? P.edit.nothingChanged : undefined}
          onClick={() => void run(() => api.memoryEntryAction(entry.id, { action: 'edit', fields }), props.onDone)}>{P.edit.save}</button>
        <button type="button" className="btn" disabled={busy} onClick={props.onDone}>{P.edit.cancel}</button>
      </div>
    </div>
  );
}

/**
 * One entry opened: every version, where it came from (including what the user said), its code references, triggers and
 * validity, how often it was read, and the actions on it. Editing saves a new version that counts as verified by the user.
 */
export function EntryDetail(props: { api: Pick<Api, 'getMemoryEntry' | 'memoryEntryAction'>; entryId: string; onChanged: () => void }) {
  const { api, entryId } = props;
  const { data, error, reload } = useLoad(() => api.getMemoryEntry(entryId), memoryRelevant, [api, entryId]);
  const [editing, setEditing] = useState(false);
  const { busy, error: actionError, run } = useRun();

  if (data === null) {
    return error !== null
      ? <div className="notice notice-error" role="alert">{S.loadFailed}：{error}</div>
      : <p className="muted">{P.detail.loading}</p>;
  }
  const { entry, versions, reads } = data;
  const act = (action: 'archive' | 'restore' | 'pin' | 'unpin'): void => {
    void run(() => api.memoryEntryAction(entry.id, { action }), () => { reload(); props.onChanged(); });
  };
  const canRestore = entry.status === 'archived' || entry.status === 'needs_recheck' || entry.status === 'quarantined';
  const canArchive = entry.status === 'active' || entry.status === 'needs_recheck';
  const t = P.detail;
  const list = (xs: string[]): string => (xs.length === 0 ? t.none : xs.join(', '));
  return (
    <div className="entry-detail" aria-label={t.title}>
      <div className="card-actions">
        {canArchive && <button type="button" className="btn" disabled={busy} onClick={() => act('archive')}>{P.actions.archive}</button>}
        {canRestore && <button type="button" className="btn" disabled={busy} onClick={() => act('restore')}>{P.actions.restore}</button>}
        {entry.status !== 'superseded' && (entry.pinned
          ? <button type="button" className="btn" disabled={busy} onClick={() => act('unpin')}>{P.actions.unpin}</button>
          : <button type="button" className="btn" disabled={busy} onClick={() => act('pin')}>{P.actions.pin}</button>)}
        {entry.status !== 'superseded' && !editing && (
          <button type="button" className="btn" disabled={busy} onClick={() => setEditing(true)}>{P.actions.edit}</button>
        )}
      </div>
      {actionError !== null && <div className="notice notice-error" role="alert">{actionError}</div>}
      {editing && <EditForm entry={entry} api={api} onDone={() => { setEditing(false); reload(); props.onChanged(); }} />}
      <p className="entry-body">{entry.body}</p>
      {entry.correction !== undefined && (
        <p className="entry-pair"><span>{t.wrong}：{entry.correction.wrong}</span><br /><span>{t.right}：{entry.correction.right}</span></p>
      )}
      <h4>{t.source}</h4>
      <p>{t.sourceBy(entry.source.by, entry.source.nodeKey, entry.source.cli)}</p>
      {entry.source.userWords !== null && <p>{t.userWords(entry.source.userWords)}</p>}
      <h4>{t.codeRefs}</h4>
      <p>{entry.codeRefs.length === 0 ? t.none : entry.codeRefs.map((r) => `${r.file}#${r.symbol}`).join(', ')}</p>
      <h4>{t.triggers}</h4>
      <p>{t.triggerRow(list(entry.triggers.paths), list(entry.triggers.symbols), list(entry.triggers.keywords))}</p>
      <p>{t.validity(entry.validFrom)}</p>
      <p>{t.reads(reads.length)}</p>
      <h4>{t.versions}</h4>
      <ul className="entry-versions">
        {versions.map((v) => (
          <li key={v.version}>
            <span>{t.versionRow(v.version, S.memory.trust[v.trust], v.createdAt)}</span> <strong>{v.title}</strong>
          </li>
        ))}
      </ul>
    </div>
  );
}

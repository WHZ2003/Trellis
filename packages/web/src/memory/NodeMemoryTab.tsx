import type { NodeMemoryView } from '@trellis/api';
import { S } from '../strings';

/** What one node read from shared memory, wrote into it, and the correction cards it raised. */
export function NodeMemoryTab({ data, error }: { data: NodeMemoryView | null; error: string | null }) {
  const t = S.memory.tab;
  if (data === null) {
    return error !== null
      ? <div className="notice notice-error" role="alert">{S.loadFailed}：{error}</div>
      : <p className="muted">{t.loading}</p>;
  }
  return (
    <div className="node-memory">
      {error !== null && <div className="notice notice-error" role="alert">{S.loadFailed}：{error}</div>}
      <h4>{t.reads}</h4>
      {data.reads.length === 0 ? <p className="muted">{t.noReads}</p> : (
        <ul>{data.reads.map((r, i) => (
          <li key={`${r.entryId}:${r.at}:${i}`}>
            {t.readRow(r.entryId, r.title, S.memory.via[r.via], r.match === null ? t.noMatch : S.memory.match[r.match], r.at)}
          </li>
        ))}</ul>
      )}
      <h4>{t.written}</h4>
      {data.written.length === 0 ? <p className="muted">{t.noWritten}</p> : (
        <ul>{data.written.map((e) => (
          <li key={`${e.id}:${e.version}`}>{t.writtenRow(e.id, e.title, S.memory.entryStatus[e.status], S.memory.trust[e.trust])}</li>
        ))}</ul>
      )}
      <h4>{t.cards}</h4>
      {data.cards.length === 0 ? <p className="muted">{t.noCards}</p> : (
        <ul>{data.cards.map((c) => <li key={c.id}>{t.card(S.memory.cardStatus[c.status], c.userText)}</li>)}</ul>
      )}
    </div>
  );
}

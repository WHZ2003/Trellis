import { useState } from 'react';
import type { CardDraft, MemoryCard, Scope } from '@trellis/api';
import type { Api } from '../api/client';
import { S } from '../strings';

const lines = (text: string): string[] => text.split(/\r?\n/).map((x) => x.trim()).filter((x) => x !== '');
const items = (text: string): string[] => text.split(/[,，\r\n]/).map((x) => x.trim()).filter((x) => x !== '');

interface Form { wrong: string; right: string; paths: string; symbols: string; keywords: string; scope: Scope }

const toForm = (d: CardDraft | null): Form => ({
  wrong: d?.wrong ?? '', right: d?.right ?? '', paths: (d?.paths ?? []).join('\n'), symbols: (d?.symbols ?? []).join(', '),
  keywords: (d?.keywords ?? []).join(', '), scope: d?.scope ?? 'project',
});

function Editor(props: { card: MemoryCard; api: Pick<Api, 'saveCard' | 'ignoreCard'>; onChanged: () => void }) {
  const { card, api, onChanged } = props;
  const [form, setForm] = useState<Form>(() => toForm(card.draft));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const t = S.memory.card;
  const set = (patch: Partial<Form>): void => setForm((f) => ({ ...f, ...patch }));

  const run = async (op: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    try {
      await op();
      setError(null);
    } catch (e) {
      setError(t.failed(e instanceof Error ? e.message : String(e)));
    }
    setBusy(false);
    onChanged(); // also after a refusal: a 409 means the card is no longer what this page shows
  };
  const save = (): Promise<void> => run(() => api.saveCard(card.id, {
    wrong: form.wrong, right: form.right, paths: lines(form.paths), symbols: items(form.symbols), keywords: items(form.keywords), scope: form.scope,
  }));

  return (
    <div className="correction-card" role="group" aria-label={t.label}>
      {card.status === 'failed' && <p className="notice notice-warn">{t.failedNote}</p>}
      <label className="field"><span>{t.wrong}</span>
        <textarea rows={2} value={form.wrong} onChange={(e) => set({ wrong: e.target.value })} /></label>
      <label className="field"><span>{t.right}</span>
        <textarea rows={2} value={form.right} onChange={(e) => set({ right: e.target.value })} /></label>
      <label className="field"><span>{t.paths}</span>
        <textarea rows={2} value={form.paths} onChange={(e) => set({ paths: e.target.value })} /></label>
      <label className="field"><span>{t.symbols}</span>
        <input type="text" value={form.symbols} onChange={(e) => set({ symbols: e.target.value })} /></label>
      <label className="field"><span>{t.keywords}</span>
        <input type="text" value={form.keywords} onChange={(e) => set({ keywords: e.target.value })} /></label>
      <fieldset className="field card-scope">
        <legend>{t.scope}</legend>
        <label><input type="radio" name={`scope-${card.id}`} checked={form.scope === 'project'} onChange={() => set({ scope: 'project' })} />{t.scopeProject}</label>
        <label><input type="radio" name={`scope-${card.id}`} checked={form.scope === 'graph'} onChange={() => set({ scope: 'graph' })} />{t.scopeGraph}</label>
      </fieldset>
      {error !== null && <div className="notice notice-error" role="alert">{error}</div>}
      <div className="card-actions">
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void save()}>{t.save}</button>
        <button type="button" className="btn" disabled={busy} onClick={() => void run(() => api.ignoreCard(card.id))}>{t.ignore}</button>
      </div>
    </div>
  );
}

/**
 * A correction card in the conversation. Drafting shows a note; proposed and failed cards are an editable form
 * (save sends the edited fields, ignore drops it); a saved card says so; ignored and not-a-correction cards are
 * not shown. The form keeps what the user typed when the same card reloads, and starts over when its status changes.
 */
export function CorrectionCard(props: { card: MemoryCard; api: Pick<Api, 'saveCard' | 'ignoreCard'>; onChanged: () => void }) {
  const { card } = props;
  switch (card.status) {
    case 'ignored': case 'not_correction': return null;
    case 'drafting': return <div className="correction-card muted">{S.memory.card.drafting}</div>;
    case 'saved': return <div className="correction-card muted">{S.memory.card.saved(card.entryId)}</div>;
    case 'proposed': case 'failed': return <Editor key={`${card.id}:${card.status}`} {...props} />;
  }
}

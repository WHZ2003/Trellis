import type { EntryEdit } from '@trellis/api';
import { S } from '../strings';

/** The editable text of an entry as the form holds it: lists are one text field each. */
export interface FieldsForm { title: string; body: string; wrong: string; right: string; paths: string; symbols: string; keywords: string }

const lines = (text: string): string[] => text.split(/\r?\n/).map((x) => x.trim()).filter((x) => x !== '');
const items = (text: string): string[] => text.split(/[,，\r\n]/).map((x) => x.trim()).filter((x) => x !== '');

interface Source {
  title: string; body: string; wrong?: string; right?: string; paths: string[]; symbols: string[]; keywords: string[];
}

export const toForm = (s: Source): FieldsForm => ({
  title: s.title, body: s.body, wrong: s.wrong ?? '', right: s.right ?? '',
  paths: s.paths.join('\n'), symbols: s.symbols.join(', '), keywords: s.keywords.join(', '),
});

const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Only the fields that differ from `original`; wrong and right only when the entry has them. */
export function changedFields(form: FieldsForm, original: Source, withPair: boolean): EntryEdit {
  const out: EntryEdit = {};
  if (form.title !== original.title) out.title = form.title;
  if (form.body !== original.body) out.body = form.body;
  if (withPair) {
    if (form.wrong !== (original.wrong ?? '')) out.wrong = form.wrong;
    if (form.right !== (original.right ?? '')) out.right = form.right;
  }
  if (!same(lines(form.paths), original.paths)) out.paths = lines(form.paths);
  if (!same(items(form.symbols), original.symbols)) out.symbols = items(form.symbols);
  if (!same(items(form.keywords), original.keywords)) out.keywords = items(form.keywords);
  return out;
}

/** Every field, as the merge proposal sends the (possibly edited) drafted text. */
export function allFields(form: FieldsForm, withPair: boolean): EntryEdit {
  return {
    title: form.title, body: form.body, ...(withPair ? { wrong: form.wrong, right: form.right } : {}),
    paths: lines(form.paths), symbols: items(form.symbols), keywords: items(form.keywords),
  };
}

/** Text fields of an entry; wrong and right only for a correction. */
export function FieldsEditor(props: { form: FieldsForm; withPair: boolean; disabled?: boolean; onChange: (patch: Partial<FieldsForm>) => void }) {
  const { form, onChange } = props;
  const t = S.memoryPage.edit;
  return (
    <>
      <label className="field"><span>{t.title}</span>
        <input type="text" value={form.title} disabled={props.disabled} onChange={(e) => onChange({ title: e.target.value })} /></label>
      <label className="field"><span>{t.body}</span>
        <textarea rows={3} value={form.body} disabled={props.disabled} onChange={(e) => onChange({ body: e.target.value })} /></label>
      {props.withPair && (
        <>
          <label className="field"><span>{t.wrong}</span>
            <textarea rows={2} value={form.wrong} disabled={props.disabled} onChange={(e) => onChange({ wrong: e.target.value })} /></label>
          <label className="field"><span>{t.right}</span>
            <textarea rows={2} value={form.right} disabled={props.disabled} onChange={(e) => onChange({ right: e.target.value })} /></label>
        </>
      )}
      <label className="field"><span>{t.paths}</span>
        <textarea rows={2} value={form.paths} disabled={props.disabled} onChange={(e) => onChange({ paths: e.target.value })} /></label>
      <label className="field"><span>{t.symbols}</span>
        <input type="text" value={form.symbols} disabled={props.disabled} onChange={(e) => onChange({ symbols: e.target.value })} /></label>
      <label className="field"><span>{t.keywords}</span>
        <input type="text" value={form.keywords} disabled={props.disabled} onChange={(e) => onChange({ keywords: e.target.value })} /></label>
    </>
  );
}

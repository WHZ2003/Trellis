import { Fragment } from 'react';
import type { Api } from '../api/client';
import { useLoad } from '../api/useLoad';
import { S } from '../strings';

export type DiffLineKind = 'meta' | 'hunk' | 'add' | 'del' | 'ctx';
export interface DiffLine { kind: DiffLineKind; text: string }
export interface DiffFile { path: string; lines: DiffLine[] }

const HEADER = 'diff --git ';

function classify(line: string, inHunk: boolean): DiffLineKind {
  if (line.startsWith('@@')) return 'hunk';
  if (!inHunk) return 'meta'; // index, ---, +++, mode and rename lines before the first hunk
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  return 'ctx';
}

/** Splits a unified diff at its `diff --git` headers; anything before the first header becomes a file with an empty path. */
export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: DiffFile | null = null;
  let inHunk = false;
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    if (line.startsWith(HEADER)) {
      const m = / b\/(.*)$/.exec(line);
      cur = { path: m?.[1] ?? line.slice(HEADER.length), lines: [{ kind: 'meta', text: line }] };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (cur === null) { cur = { path: '', lines: [] }; files.push(cur); }
    if (line.startsWith('@@')) inHunk = true;
    cur.lines.push({ kind: classify(line, inHunk), text: line });
  }
  return files;
}

/** The node's changes against its base: monospace, one block per file, added and removed lines coloured. */
export function ChangesTab({ api, nodeId }: { api: Pick<Api, 'getDiff'>; nodeId: string }) {
  const diff = useLoad(() => api.getDiff(nodeId), (m) => m.type === 'change' && (m.taskId === '*' || (m.nodeId === nodeId && m.kind !== 'ledger')), [api, nodeId]);
  if (diff.error !== null && diff.data === null) return <div className="notice notice-error" role="alert">{S.loadFailed}：{diff.error}</div>;
  if (diff.data === null) return <p className="muted">{S.changes.loading}</p>;
  const files = parseDiff(diff.data.text);
  return (
    <div className="changes" aria-label={S.changes.label}>
      {diff.data.truncated && <p className="notice notice-warn" role="note">{S.changes.truncated}</p>}
      {files.length === 0 && <p className="muted">{S.changes.empty}</p>}
      {files.map((f, i) => (
        <section key={`${i}:${f.path}`} className="diff-file">
          {f.path !== '' && <h4 className="diff-path">{S.changes.file(f.path)}</h4>}
          <pre className="diff-body">
            {f.lines.map((l, j) => <Fragment key={j}><span className={`diff-line diff-${l.kind}`}>{l.text}</span>{'\n'}</Fragment>)}
          </pre>
        </section>
      ))}
    </div>
  );
}

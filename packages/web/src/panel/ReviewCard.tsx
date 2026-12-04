import { useState } from 'react';
import type { Api } from '../api/client';
import { S } from '../strings';
import type { ReviewEvent } from './groupConversation';

type Finding = ReviewEvent['findings'][number];
type Verdict = 'true' | 'false';
const R = S.review;

/**
 * One confirmed red flag (the kernel re-ran its command and it failed): title, explanation, the command, the check
 * output folded away, and the two verdict buttons. All texts come from the reviewing agent and render as plain text.
 */
function RedFinding(props: { finding: Finding; index: number; reviewId: string; setVerdict: Api['setFindingVerdict'] | undefined }) {
  const { finding: f, index, reviewId, setVerdict } = props;
  const [verdict, setLocal] = useState<Verdict | null>(f.userVerdict ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const press = async (which: Verdict): Promise<void> => {
    if (!setVerdict || busy) return;
    setBusy(true);
    setError(null);
    try {
      const record = await setVerdict(reviewId, index, verdict === which ? null : which);
      setLocal(record.findings[index]?.userVerdict ?? null);
    } catch (e) {
      setError(R.verdictFailed(e instanceof Error ? e.message : String(e)));
    } finally { setBusy(false); }
  };
  return (
    <li className="finding finding-red">
      <strong>{f.title}</strong>
      {f.file !== undefined && <span className="muted"> {R.at(f.file, f.line)}</span>}
      <p className="finding-detail">{f.detail}</p>
      {f.command !== undefined && <p><span className="muted">{R.command}：</span><code>{f.command}</code></p>}
      {f.output !== undefined && f.output !== '' && (
        <details><summary>{R.output}</summary><pre className="tool-output">{f.output}</pre></details>
      )}
      {setVerdict && (
        <div className="card-actions">
          <button type="button" className="btn" aria-pressed={verdict === 'true'} disabled={busy} onClick={() => void press('true')}>{R.isTrue}</button>
          <button type="button" className="btn" aria-pressed={verdict === 'false'} disabled={busy} onClick={() => void press('false')}>{R.isFalse}</button>
        </div>
      )}
      {error !== null && <div className="notice notice-error" role="alert">{error}</div>}
    </li>
  );
}

/**
 * One review round on the reviewed node: the verdict, the confirmed red flags, the comments and the files the reviewer
 * added. `reviewer` names the review node (its key, from the snapshot); without it the node's id stands in.
 */
export function ReviewCard(props: { event: ReviewEvent; api?: Pick<Api, 'setFindingVerdict'>; reviewer?: string | undefined }) {
  const { event: e, api } = props;
  const indexed = e.findings.map((f, index) => ({ f, index }));
  const reds = indexed.filter(({ f }) => f.severity === 'red' && f.confirmed === true);
  const comments = indexed.filter(({ f }) => !(f.severity === 'red' && f.confirmed === true));
  return (
    <section className={`review-card review-${e.outcome}`} aria-label={R.label}>
      <p className="review-summary">{R.summary(R.verdict[e.outcome], e.round, props.reviewer ?? e.reviewNodeId)}</p>
      {e.outcome === 'error' && <p className="notice notice-warn">{R.errorNote(e.error ?? '')}</p>}
      {reds.length > 0 && (
        <section aria-label={R.redTitle}>
          <h4>{R.redTitle}</h4>
          <ul className="plain-list">
            {reds.map(({ f, index }) => <RedFinding key={index} finding={f} index={index} reviewId={e.reviewId} setVerdict={api?.setFindingVerdict} />)}
          </ul>
        </section>
      )}
      {comments.length > 0 && (
        <section aria-label={R.commentTitle}>
          <h4>{R.commentTitle}</h4>
          <ul className="plain-list">
            {comments.map(({ f, index }) => (
              <li key={index} className="finding">
                <strong>{f.title}</strong>
                {f.file !== undefined && <span className="muted"> {R.at(f.file, f.line)}</span>}
                <p className="finding-detail">{f.detail}</p>
                {f.downgraded !== undefined && <p className="muted">{R.downgraded(f.downgraded)}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {e.addedFiles.length > 0 && (
        <div>
          <h4>{R.addedFiles}</h4>
          <ul className="plain-list">{e.addedFiles.map((p) => <li key={p}><code>{p}</code></li>)}</ul>
        </div>
      )}
    </section>
  );
}

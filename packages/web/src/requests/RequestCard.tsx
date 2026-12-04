import { useState, type FormEvent } from 'react';
import type { HumanRequestView } from '@trellis/api';
import type { Api } from '../api/client';
import { S } from '../strings';
import { locked, useRespond, type RespondState } from './useRespond';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const field = (detail: unknown, name: string): string => (isObject(detail) && typeof detail[name] === 'string' ? detail[name] : '');

/** The outcome line under a form: the reply text after success, the error otherwise. */
export function RespondOutcome({ state }: { state: RespondState }) {
  if (state.busy) return <p className="muted">{S.requests.submitting}</p>;
  if (state.error !== null) return <p className="notice notice-error" role="alert">{state.error}</p>;
  if (state.done && state.text !== null) return <p className="action-reply" role="status">{state.text}</p>;
  return null;
}

/**
 * One open question or approval: the text of the ask and the controls to answer it. A request that is no longer open
 * is shown greyed out as expired, with nothing to press. Plan reviews have their own editor (PlanReview). `disabled`:
 * this service does not run the request's task, so the controls are locked.
 */
export function RequestCard(props: { api: Pick<Api, 'respond'>; request: HumanRequestView; disabled?: boolean }) {
  const { api, request } = props;
  const { state, submit } = useRespond(api, request.id);
  const [answer, setAnswer] = useState('');
  const off = locked(state) || props.disabled === true;

  if (request.status !== 'open') {
    return <p className="request-card is-expired muted">{request.status === 'expired' ? S.requests.expired : S.requests.answered}</p>;
  }

  if (request.kind === 'question') {
    const send = (e: FormEvent): void => {
      e.preventDefault();
      if (answer.trim() !== '' && !off) void submit({ answer: answer.trim() });
    };
    return (
      <form className="request-card" onSubmit={send}>
        <p className="request-text">{field(request.detail, 'question')}</p>
        <label className="field"><span>{S.requests.answerLabel}</span>
          <textarea rows={2} value={answer} disabled={off} onChange={(e) => setAnswer(e.target.value)} /></label>
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={off || answer.trim() === ''}>{S.requests.answer}</button>
        </div>
        <RespondOutcome state={state} />
      </form>
    );
  }

  return (
    <div className="request-card">
      {request.approvalKind !== null && (
        <span className="node-badge" title={S.requests.approvalKind[request.approvalKind]}>{S.requests.approvalKind[request.approvalKind]}</span>
      )}
      <p className="request-text">{field(request.detail, 'text')}</p>
      <div className="form-actions">
        <button type="button" className="btn" disabled={off} onClick={() => void submit({ approved: false })}>{S.requests.reject}</button>
        <button type="button" className="btn btn-primary" disabled={off} onClick={() => void submit({ approved: true })}>{S.requests.approve}</button>
      </div>
      <RespondOutcome state={state} />
    </div>
  );
}

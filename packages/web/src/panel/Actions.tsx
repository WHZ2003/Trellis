import { useState, type FormEvent } from 'react';
import type { NodeView, RerunEdits } from '@trellis/api';
import type { Api, NodeActionBody } from '../api/client';
import { S } from '../strings';
import { actionAvailability } from './availability';
import { draftChanges, rerunEdits, type Draft } from './draft';

export { actionAvailability, type Availability } from './availability';
export type { Draft } from './draft';

type Reply = { text: string; tone: 'ok' | 'error' };
type Form = 'instructions' | null;

/** The step-in controls of one node, with the service's reply text shown under them. */
export function Actions(props: { api: Pick<Api, 'nodeAction'>; node: NodeView; taskRunning: boolean; draft: Draft; onApplied?: () => void }) {
  const { api, node, taskRunning, draft } = props;
  const can = actionAvailability(node, taskRunning);
  const master = node.parentId === null || node.kind === 'review';
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<Reply | null>(null);
  const [form, setForm] = useState<Form>(null);
  /** Revert discards the node's work: it asks first, in the page (no window.confirm), like cancelling a task. */
  const [askRevert, setAskRevert] = useState(false);
  const [message, setMessage] = useState('');
  const [brief, setBrief] = useState('');
  const [doneCommands, setDoneCommands] = useState('');

  /** Sends the action and shows the reply; resolves true when the service accepted it. */
  const run = async (body: NodeActionBody): Promise<boolean> => {
    setBusy(true);
    setReply(null);
    try {
      const r = await api.nodeAction(node.id, body);
      setReply({ text: r.text, tone: r.ok ? 'ok' : 'error' });
      return r.ok;
    } catch (e) {
      setReply({ text: S.actions.failed(e instanceof Error ? e.message : String(e)), tone: 'error' });
      return false;
    } finally { setBusy(false); }
  };

  const sendMessage = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const text = message.trim();
    if (text === '' || !can.message) return;
    if (await run({ action: 'message', text })) setMessage('');
  };

  const submitInstructions = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    // what was changed in the header's pickers goes along: role, CLI, model and effort
    const edits: RerunEdits = rerunEdits(draftChanges(node, draft));
    if (brief.trim() !== '') edits.brief = brief.trim();
    const cmds = doneCommands.split('\n').map((c) => c.trim()).filter((c) => c !== '');
    if (cmds.length > 0) edits.doneCommands = cmds;
    if (await run({ action: 'rerun', edits })) { setForm(null); props.onApplied?.(); }
  };

  const toggle = (f: Exclude<Form, null>): void => setForm(form === f ? null : f);

  return (
    <div className="actions" role="group" aria-label={S.actions.group}>
      {!taskRunning && <p className="muted">{S.actions.notRunning}</p>}
      {!master && (
        <div className="action-row">
          {node.mayDelegate ? null : node.status === 'paused'
            ? <button type="button" className="btn" disabled={busy || !can.resume} onClick={() => void run({ action: 'resume' })}>{S.actions.resume}</button>
            : <button type="button" className="btn" disabled={busy || !can.pause} onClick={() => void run({ action: 'pause' })}>{S.actions.pause}</button>}
          <button type="button" className="btn" aria-expanded={form === 'instructions'} disabled={busy || !can.rerun} onClick={() => toggle('instructions')}>
            {S.actions.rerunInstructions}
          </button>
          {!askRevert && (
            <button type="button" className="btn btn-danger" disabled={busy || !can.revert} onClick={() => setAskRevert(true)}>
              {S.actions.revert}
            </button>
          )}
          {node.status === 'done' && <span className="muted">{S.actions.revertDoneHint}</span>}
          {node.mayDelegate && <span className="muted">{S.actions.subtreeNote}</span>}
        </div>
      )}
      {!master && askRevert && (
        <div className="action-row revert-ask">
          <span>{S.actions.revertAsk}</span>
          <button type="button" className="btn btn-danger" disabled={busy || !can.revert}
            onClick={() => { setAskRevert(false); void run({ action: 'revert' }); }}>{S.actions.revertConfirm}</button>
          <button type="button" className="btn" onClick={() => setAskRevert(false)}>{S.actions.revertBack}</button>
        </div>
      )}

      {form === 'instructions' && (
        <form className="rerun-form" onSubmit={(e) => void submitInstructions(e)}>
          <label className="field"><span>{S.actions.brief}</span>
            <textarea rows={3} value={brief} placeholder={S.actions.keepHint} onChange={(e) => setBrief(e.target.value)} /></label>
          <label className="field"><span>{S.actions.doneCommands}</span>
            <textarea rows={2} value={doneCommands} placeholder={S.actions.keepHint} onChange={(e) => setDoneCommands(e.target.value)} /></label>
          <div className="form-actions">
            <button type="button" className="btn" onClick={() => setForm(null)}>{S.actions.cancel}</button>
            <button type="submit" className="btn btn-primary" disabled={busy}>{S.actions.submit}</button>
          </div>
        </form>
      )}
      <form className="message-form" onSubmit={(e) => void sendMessage(e)}>
        <label className="field"><span>{S.actions.message}</span>
          <textarea rows={2} value={message} placeholder={S.actions.messagePlaceholder} disabled={!can.message}
            onChange={(e) => setMessage(e.target.value)} /></label>
        {/* D3: only a child takes the message into its turn in flight; the master, and a node that delegates (D9), hear it
            at their next turn (R10). */}
        {!master && (node.status === 'running' || node.status === 'needs_attention')
          && <p className="muted">{node.mayDelegate ? S.actions.nextTurnHint : S.actions.interjectHint}</p>}
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={busy || !can.message || message.trim() === ''}>{S.actions.send}</button>
        </div>
      </form>

      {busy && <p className="muted">{S.actions.working}</p>}
      {!busy && reply !== null && (reply.tone === 'ok'
        ? <p className="action-reply" role="status">{reply.text}</p>
        : <p className="notice notice-error" role="alert">{reply.text}</p>)}
    </div>
  );
}

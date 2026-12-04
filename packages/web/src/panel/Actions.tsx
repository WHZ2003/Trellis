import { useState, type FormEvent } from 'react';
import type { NodeView, RerunEdits, Vendor } from '@trellis/api';
import type { Api, NodeActionBody } from '../api/client';
import { S } from '../strings';

/** Common model names per vendor, offered as suggestions (the field also takes any other text). */
export const MODEL_CHOICES: Record<Vendor, string[]> = {
  claude: ['opus', 'sonnet', 'haiku'], // aliases the Claude CLI accepts
  codex: [], // free text only
};
export const VENDORS: Vendor[] = ['claude', 'codex'];

/** The role and model the header lets the user edit; they are applied by a rerun, not live. */
export interface Draft { role: string; model: string }

export interface Availability { pause: boolean; resume: boolean; message: boolean; rerun: boolean; revert: boolean }

// A child waiting for an answer is not running: the kernel refuses to pause it (F10).
const PAUSABLE = new Set(['running', 'verifying']);
// A canceled child (reverted by the user) can be brought back as a new version (F3). A delegating node is also rerun
// while it is `running`, its usual state while it waits for its sub-nodes (the kernel refuses while it is finishing).
const RERUNNABLE = new Set(['failed', 'done', 'paused', 'canceled']);
const REVERTABLE = new Set(['running', 'paused', 'failed', 'verifying']);

/**
 * Which step-in actions make sense for a node. Mirrors the kernel's rules so the page does not offer obviously invalid
 * clicks; the service stays the authority and its reply text is always shown. The master (no parent) can only be messaged.
 */
export function actionAvailability(node: NodeView, taskRunning: boolean): Availability {
  const none: Availability = { pause: false, resume: false, message: false, rerun: false, revert: false };
  if (!taskRunning || node.superseded) return none;
  const master = node.parentId === null;
  // A review node only takes a message: its session is the reviewer's, and the kernel runs and ends it.
  if (node.kind === 'review') return { ...none, message: node.status !== 'canceled' };
  return {
    // A delegating node is paused through its sub-nodes; the kernel refuses to pause or resume it.
    pause: !master && !node.mayDelegate && PAUSABLE.has(node.status),
    resume: !master && !node.mayDelegate && node.status === 'paused',
    message: master || node.status !== 'canceled',
    rerun: !master && (RERUNNABLE.has(node.status) || (node.mayDelegate && node.status === 'running')),
    revert: !master && REVERTABLE.has(node.status),
  };
}

type Reply = { text: string; tone: 'ok' | 'error' };
type Form = 'instructions' | 'model' | null;

/** The step-in controls of one node, with the service's reply text shown under them. */
export function Actions(props: { api: Pick<Api, 'nodeAction'>; node: NodeView; taskRunning: boolean; draft: Draft }) {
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
  const [vendor, setVendor] = useState<Vendor>(node.vendor === 'codex' ? 'codex' : 'claude');
  const [model, setModel] = useState(draft.model);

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
    const edits: RerunEdits = {};
    if (brief.trim() !== '') edits.brief = brief.trim();
    const cmds = doneCommands.split('\n').map((c) => c.trim()).filter((c) => c !== '');
    if (cmds.length > 0) edits.doneCommands = cmds;
    if (draft.role.trim() !== '' && draft.role !== node.role) edits.role = draft.role.trim();
    if (draft.model.trim() !== '' && draft.model !== (node.model ?? '')) edits.model = draft.model.trim();
    if (await run({ action: 'rerun', edits })) setForm(null);
  };

  const submitModel = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const edits: RerunEdits = { vendor };
    if (model.trim() !== '') edits.model = model.trim();
    if (await run({ action: 'rerun', edits })) setForm(null);
  };

  const toggle = (f: Exclude<Form, null>): void => {
    if (form !== f && f === 'model') setModel(draft.model);
    setForm(form === f ? null : f);
  };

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
          <button type="button" className="btn" aria-expanded={form === 'model'} disabled={busy || !can.rerun} onClick={() => toggle('model')}>
            {S.actions.rerunModel}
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
          <p className="muted">{S.panel.applyHint}</p>
          <div className="form-actions">
            <button type="button" className="btn" onClick={() => setForm(null)}>{S.actions.cancel}</button>
            <button type="submit" className="btn btn-primary" disabled={busy}>{S.actions.submit}</button>
          </div>
        </form>
      )}
      {form === 'model' && (
        <form className="rerun-form" onSubmit={(e) => void submitModel(e)}>
          <div className="field-row">
            <label className="field"><span>{S.actions.vendor}</span>
              <select value={vendor} onChange={(e) => setVendor(e.target.value as Vendor)}>
                {VENDORS.map((v) => <option key={v} value={v}>{S.vendor[v]}</option>)}
              </select></label>
            <label className="field"><span>{S.actions.model}</span>
              <input type="text" list={`models-${node.id}`} value={model} onChange={(e) => setModel(e.target.value)} />
              <datalist id={`models-${node.id}`}>{MODEL_CHOICES[vendor].map((m) => <option key={m} value={m} />)}</datalist></label>
          </div>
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

import { useState } from 'react';
import type { NodeView } from '@trellis/api';
import type { Api, NodeActionBody } from '../api/client';
import { S } from '../strings';
import { actionAvailability } from './availability';
import { draftChanges, hasChanges, rerunEdits, type Draft } from './draft';

type Reply = { text: string; tone: 'ok' | 'error' };

const ENDED = new Set(['done', 'failed', 'canceled']);
const shown = (v: string | null): string => v ?? S.models.default;

/**
 * The bar under the node header's pickers while they differ from the node: what changed, and the ways to apply it.
 * "Rerun" starts a new version of the node; "keep results" changes the model or effort for its next turn only.
 */
export function SettingsBar(props: {
  api: Pick<Api, 'nodeAction'>; node: NodeView; taskRunning: boolean; draft: Draft; onReset(): void; onApplied(): void;
}) {
  const { api, node, taskRunning, draft } = props;
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<Reply | null>(null);
  const changes = draftChanges(node, draft);
  const changed = hasChanges(changes);

  const items: string[] = [];
  if (changes.role !== undefined) items.push(S.settings.change(S.settings.field.role, node.role, changes.role));
  if (changes.vendor !== undefined) items.push(S.settings.change(S.settings.field.vendor, node.vendor === 'fake' ? 'fake' : S.vendor[node.vendor], S.vendor[changes.vendor]));
  if ('model' in changes && (changes.model ?? null) !== node.model) items.push(S.settings.change(S.settings.field.model, shown(node.model), shown(changes.model ?? null)));
  if ('effort' in changes && (changes.effort ?? null) !== node.effort) items.push(S.settings.change(S.settings.field.effort, shown(node.effort), shown(changes.effort ?? null)));

  const canRerun = actionAvailability(node, taskRunning).rerun;
  // Why "keep results" is unavailable; the first reason wins (the task, the node's end, the CLI, the role).
  const retuneBlock: string | null = !taskRunning ? S.actions.notRunning
    : node.kind === 'review' || ENDED.has(node.status) || node.superseded ? S.settings.ended
    : changes.vendor !== undefined ? S.settings.needsRerunVendor
    : changes.role !== undefined ? S.settings.needsRerunRole
    : null;

  const run = async (body: NodeActionBody): Promise<void> => {
    setBusy(true);
    setReply(null);
    try {
      const r = await api.nodeAction(node.id, body);
      setReply({ text: r.text, tone: r.ok ? 'ok' : 'error' });
      if (r.ok) props.onApplied();
    } catch (e) {
      setReply({ text: S.actions.failed(e instanceof Error ? e.message : String(e)), tone: 'error' });
    } finally { setBusy(false); }
  };
  const retune = (): void => {
    const body: NodeActionBody = { action: 'retune' };
    if ('model' in changes) body.model = changes.model ?? null;
    if ('effort' in changes) body.effort = changes.effort ?? null;
    void run(body);
  };

  return (
    <div className="settings-bar" role="group" aria-label={S.settings.group}>
      {changed && (
        <>
          <p className="settings-changes">{S.settings.changed(items)}</p>
          <div className="action-row">
            <button type="button" className="btn btn-primary" disabled={busy || !canRerun} onClick={() => void run({ action: 'rerun', edits: rerunEdits(changes) })}>
              {S.settings.rerun}
            </button>
            <button type="button" className="btn" disabled={busy || retuneBlock !== null} onClick={retune}>{S.settings.retune}</button>
            <button type="button" className="btn btn-quiet" disabled={busy} onClick={props.onReset}>{S.settings.undo}</button>
          </div>
          {retuneBlock !== null && <p className="muted">{retuneBlock}</p>}
        </>
      )}
      {busy && <p className="muted">{S.actions.working}</p>}
      {!busy && reply !== null && (reply.tone === 'ok'
        ? <p className="action-reply" role="status">{reply.text}</p>
        : <p className="notice notice-error" role="alert">{reply.text}</p>)}
    </div>
  );
}

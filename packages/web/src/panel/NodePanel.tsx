import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import type { HumanRequestView, NodeView, TaskSnapshot, Vendor } from '@trellis/api';
import type { Api } from '../api/client';
import { S } from '../strings';
import { Actions } from './Actions';
import { SettingsBar } from './SettingsBar';
import { draftOf, type Draft } from './draft';
import { EffortPicker, ModelPicker } from '../models/ModelPicker';
import { keepEffort } from '../models/options';
import { useModels } from '../models/useModels';
import { ChangesTab } from './ChangesTab';
import { NodeMemoryTab } from '../memory/NodeMemoryTab';
import { useRoles } from '../roles/useRoles';
import { useNodeMemory } from '../memory/useMemory';
import { Conversation, type NodeNameFn } from './Conversation';

export type { Draft };
export type PanelApi = Pick<Api, 'roles' | 'getModels' | 'getEvents' | 'getDiff' | 'nodeAction' | 'getNodeMemory' | 'rememberMessage' | 'saveCard' | 'ignoreCard'> & Partial<Pick<Api, 'setFindingVerdict'>>;
/** The pinned second conversation; its state lives in the task view. */
export interface PinControl { pinnedId: string | null; onPin(id: string): void; onUnpin(): void }

type Tab = 'conversation' | 'changes' | 'memory';
const TABS: Tab[] = ['conversation', 'changes', 'memory'];

const vendorLabel = (v: NodeView['vendor']): string => (v === 'fake' ? 'fake' : S.vendor[v]);

function NodeColumn(props: {
  api: PanelApi; taskId: string; node: NodeView; taskRunning: boolean; vendors: readonly Vendor[] | null; requests: HumanRequestView[]; pin: PinControl;
  nodeName: NodeNameFn; renderRequest?: (request: HumanRequestView) => ReactNode;
}) {
  const { api, node, taskRunning, requests, pin, nodeName, renderRequest } = props;
  const [tab, setTab] = useState<Tab>('conversation');
  const [draft, setDraft] = useState<Draft>(() => draftOf(node));
  // when the node itself changes (a rerun or "keep results" took effect) the pickers show its new values
  useEffect(() => { setDraft(draftOf(node)); }, [node.role, node.vendor, node.model, node.effort]); // eslint-disable-line react-hooks/exhaustive-deps
  const catalog = useModels(api);
  const vendors = props.vendors ?? (['claude', 'codex'] as const);
  const draftVendor = draft.vendor === 'fake' ? null : draft.vendor;
  const pinned = pin.pinnedId === node.id;
  // A review node and an old version cannot be rerun or retuned, so their pickers are only shown.
  const lockedHint = node.kind === 'review' ? S.panel.reviewLocked : node.superseded ? S.panel.supersededLocked : null;
  const locked = lockedHint !== null;
  const library = useRoles(api).data?.roles ?? [];
  const memory = useNodeMemory(api, node.id, props.taskId);
  const onRemember = async (text: string, seq: number): Promise<void> => {
    try { await api.rememberMessage(node.id, text, seq); } finally { memory.reload(); }
  };
  const style = { '--vendor': `var(--vendor-${node.vendor})` } as CSSProperties;

  return (
    <section className="node-column" aria-label={node.title}>
      <header className="node-header" style={style}>
        <div className="node-header-top">
          <h3 className="node-header-title">{node.title}</h3>
          <span className="vendor-mark">{vendorLabel(node.vendor)}</span>
          <span className={`status-tag status-${node.status}`}><span className="status-dot" aria-hidden="true" />{S.node.status[node.status]}</span>
          {node.parentId === null && <span className="node-badge" title={S.panel.master}>{S.panel.master}</span>}
          {node.kind === 'review' && <span className="node-badge" title={S.node.review}>{S.node.review}</span>}
          <button type="button" className="btn btn-quiet" onClick={() => (pinned ? pin.onUnpin() : pin.onPin(node.id))}>
            {pinned ? S.panel.unpin : S.panel.pin}
          </button>
        </div>
        <div className="node-controls">
          <label className="field"><span>{S.panel.role}</span>
            <select value={draft.role} disabled={locked || node.parentId === null} onChange={(e) => setDraft({ ...draft, role: e.target.value })}>
              {node.parentId === null
                ? <option value={node.role}>{library.find((r) => r.name === node.role)?.title ?? node.role}</option>
                : (
                  <>
                    {!library.some((r) => r.name === node.role) && <option value={node.role}>{library.length === 0 ? node.role : S.panel.roleDeleted(node.role)}</option>}
                    {library.filter((r) => !r.master).map((r) => <option key={r.name} value={r.name}>{r.title}</option>)}
                  </>
                )}
            </select></label>
          <ModelPicker label={S.panel.model} catalog={catalog} vendors={vendors} disabled={locked} value={{ vendor: draftVendor, model: draft.model }}
            onChange={(c) => setDraft({ ...draft, vendor: c.vendor ?? draft.vendor, model: c.model, effort: keepEffort(catalog, c.vendor, c.model, draft.effort) })} />
          <EffortPicker label={S.panel.effort} catalog={catalog} vendor={draftVendor} disabled={locked} model={draft.model} value={draft.effort}
            onChange={(effort) => setDraft({ ...draft, effort })} />
          <label className="field"><span>{S.panel.account}</span>
            <select disabled defaultValue=""><option value="">—</option></select></label>
        </div>
        {(node.owns.paths.length > 0 || node.owns.interfaces.length > 0) && <p className="node-owns">{S.panel.owns(node.owns.paths, node.owns.interfaces)}</p>}
        {locked && <p className="muted node-hint">{lockedHint}</p>}
        <p className="muted node-hint">{S.panel.accountHint}</p>
      </header>

      {requests.length > 0 && (
        <div className="node-requests" role="group" aria-label={S.panel.openRequests}>
          {requests.map((r) => (
            <div key={r.id}>{renderRequest ? renderRequest(r) : <p className="notice notice-warn">{S.panel.openRequestPlaceholder(S.panel.requestKind[r.kind])}</p>}</div>
          ))}
        </div>
      )}

      <SettingsBar api={api} node={node} taskRunning={taskRunning} draft={draft} onReset={() => setDraft(draftOf(node))} onApplied={() => setDraft(draftOf(node))} />
      <Actions api={api} node={node} taskRunning={taskRunning} draft={draft} onApplied={() => setDraft(draftOf(node))} />

      <div role="tablist" aria-label={S.panel.tabs.group} className="tabs">
        {TABS.map((t) => (
          <button key={t} type="button" role="tab" id={`tab-${node.id}-${t}`} aria-selected={tab === t} aria-controls={`tabpanel-${node.id}-${t}`}
            className={tab === t ? 'tab is-active' : 'tab'} onClick={() => setTab(t)}>{S.panel.tabs[t]}</button>
        ))}
      </div>
      {TABS.filter((t) => t === 'conversation' || t === tab).map((t) => (
        <div key={t} role="tabpanel" id={`tabpanel-${node.id}-${t}`} aria-labelledby={`tab-${node.id}-${t}`} className="tabpanel" hidden={tab !== t}>
          {t === 'conversation' && <Conversation api={api} nodeId={node.id} cards={memory.data?.cards ?? []} onRemember={onRemember} onCardsChanged={memory.reload} nodeName={nodeName} />}
          {t === 'changes' && <ChangesTab api={api} nodeId={node.id} />}
          {t === 'memory' && <NodeMemoryTab data={memory.data} error={memory.error} />}
        </div>
      ))}
    </section>
  );
}

/**
 * The right-hand panel: header with the editable role and model, step-in actions, and the conversation, changes and
 * memory tabs of the selected node. A pinned second node shows its conversation in a column beside it. `renderRequest`
 * is the seam for human requests: it gets each open request of the selected node (plain text placeholders until set).
 */
export function NodePanel(props: {
  api: PanelApi; snapshot: TaskSnapshot; selectedId: string | null; pin: PinControl;
  renderRequest?: (request: HumanRequestView) => ReactNode;
}) {
  const { api, snapshot, selectedId, pin, renderRequest } = props;
  const node = selectedId === null ? undefined : snapshot.nodes.find((n) => n.id === selectedId);
  const pinnedNode = pin.pinnedId === null || pin.pinnedId === selectedId ? undefined : snapshot.nodes.find((n) => n.id === pin.pinnedId);
  if (!node && !pinnedNode) return <p className="muted placeholder">{S.taskView.panelPlaceholder}</p>;
  const nodeName: NodeNameFn = (id) => {
    const n = snapshot.nodes.find((x) => x.id === id);
    return n === undefined ? undefined : n.key ?? n.title;
  };

  return (
    <div className="node-panel">
      {node
        ? <NodeColumn key={node.id} api={api} taskId={snapshot.task.id} node={node} taskRunning={snapshot.task.status === 'running' && snapshot.live} vendors={snapshot.task.vendors}
            requests={snapshot.requests.filter((r) => r.nodeId === node.id)} pin={pin} nodeName={nodeName} {...(renderRequest ? { renderRequest } : {})} />
        : <p className="muted placeholder node-column">{S.taskView.panelPlaceholder}</p>}
      {pinnedNode && (
        <section className="node-column pinned-column" aria-label={S.panel.pinnedTitle(pinnedNode.title)}>
          <header className="node-header">
            <div className="node-header-top">
              <h3 className="node-header-title">{pinnedNode.title}</h3>
              <span className="vendor-mark">{vendorLabel(pinnedNode.vendor)}</span>
              <button type="button" className="btn btn-quiet" onClick={pin.onUnpin}>{S.panel.unpin}</button>
            </div>
          </header>
          <Conversation key={pinnedNode.id} api={api} nodeId={pinnedNode.id} nodeName={nodeName} />
        </section>
      )}
    </div>
  );
}

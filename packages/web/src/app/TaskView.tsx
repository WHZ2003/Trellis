import { useCallback, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import type { HumanRequestView, TaskSnapshot } from '@trellis/api';
import type { Api } from '../api/client';
import { concerns } from '../api/changeBus';
import { useLoad } from '../api/useLoad';
import { GraphPane } from '../graph/GraphPane';
import { MetricsView } from '../metrics/MetricsView';
import { parsePlanDetail, pendingGraph } from '../plan/planGraph';
import { PlanReview } from '../plan/PlanReview';
import { RequestCard } from '../requests/RequestCard';
import { S } from '../strings';
import { resolveSelection } from './selection';
import { TaskTopBar, TopBar } from './TopBar';

export const MIN_GRAPH_WIDTH = 320;
export const MIN_PANEL_WIDTH = 300;
export const DEFAULT_PANEL_WIDTH = 420;
const STORAGE_KEY = 'trellis.panelWidth';
/** A dragged node's position on the graph (flow coordinates of its card's top-left corner). */
type XY = { x: number; y: number };
const KEY_STEP = 24;

/** The panel width kept inside both minimums for a workspace `total` px wide (the minimum panel wins when it cannot fit). */
export const clampPanelWidth = (w: number, total: number): number =>
  Math.max(MIN_PANEL_WIDTH, Math.min(w, total - MIN_GRAPH_WIDTH));

function loadWidth(): number {
  try {
    const n = Number(window.localStorage.getItem(STORAGE_KEY));
    return Number.isFinite(n) && n >= MIN_PANEL_WIDTH ? n : DEFAULT_PANEL_WIDTH;
  } catch { return DEFAULT_PANEL_WIDTH; }
}
function saveWidth(w: number): void {
  try { window.localStorage.setItem(STORAGE_KEY, String(Math.round(w))); } catch { /* storage may be blocked */ }
}

/**
 * Layout A: the graph on the left, a draggable splitter, the panel on the right. The graph is the task graph; the
 * panel area is filled by `panel` (it gets the snapshot and the selected node id) and shows a placeholder until then.
 * The selected node, the collapsed nodes, where the user dragged nodes to and the pinned node live here, per task, in
 * memory. A selection that is no longer on the graph (superseded by a rerun, collapsed away, removed) is followed to
 * the newest version of the same node, or cleared; the panel always gets that resolved id.
 */
/** The pinned second conversation, kept here per task so it survives selection changes. */
export interface PinState { pinnedId: string | null; onPin(id: string): void; onUnpin(): void }

export function TaskView(props: {
  api: Pick<Api, 'getTask' | 'respond' | 'cancelTask' | 'getMetrics'>; taskId: string; onBack: () => void;
  panel?: (snapshot: TaskSnapshot, selectedId: string | null, pin: PinState) => ReactNode;
}) {
  const { api, taskId } = props;
  const snap = useLoad<TaskSnapshot>(() => api.getTask(taskId), (m) => concerns(m, taskId), [api, taskId]);
  const [panelWidth, setPanelWidth] = useState(loadWidth);
  const [maximized, setMaximized] = useState(false);
  const [metricsState, setMetricsState] = useState<{ taskId: string; open: boolean }>({ taskId, open: false });
  const metricsOpen = metricsState.taskId === taskId && metricsState.open;
  const area = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<{ taskId: string; id: string | null }>({ taskId, id: null });
  const [collapsedState, setCollapsedState] = useState<{ taskId: string; ids: ReadonlySet<string> }>({ taskId, ids: new Set() });
  const [movedState, setMovedState] = useState<{ taskId: string; at: ReadonlyMap<string, XY> }>({ taskId, at: new Map() });
  const [pinState, setPinState] = useState<{ taskId: string; id: string | null }>({ taskId, id: null });
  const pinnedId = pinState.taskId === taskId ? pinState.id : null;
  const pin = useMemo<PinState>(() => ({
    pinnedId, onPin: (id) => setPinState({ taskId, id }), onUnpin: () => setPinState({ taskId, id: null }),
  }), [pinnedId, taskId]);
  const rememberedId = selection.taskId === taskId ? selection.id : null;
  const collapsed = useMemo(() => (collapsedState.taskId === taskId ? collapsedState.ids : new Set<string>()), [collapsedState, taskId]);
  const moved = useMemo(() => (movedState.taskId === taskId ? movedState.at : new Map<string, XY>()), [movedState, taskId]);
  const onMove = useCallback((id: string, at: XY): void => setMovedState((prev) =>
    ({ taskId, at: new Map(prev.taskId === taskId ? prev.at : []).set(id, at) })), [taskId]);
  const onResetLayout = useCallback((): void => setMovedState({ taskId, at: new Map() }), [taskId]);
  const selectedId = useMemo(
    () => (snap.data === null ? rememberedId : resolveSelection(snap.data.nodes, collapsed, rememberedId)),
    [snap.data, collapsed, rememberedId]);
  const onSelect = useCallback((id: string): void => setSelection({ taskId, id }), [taskId]);
  const onToggleCollapse = useCallback((id: string): void => setCollapsedState((prev) => {
    const ids = new Set(prev.taskId === taskId ? prev.ids : []);
    if (!ids.delete(id)) ids.add(id);
    return { taskId, ids };
  }), [taskId]);

  const setWidth = useCallback((w: number, persist: boolean): void => {
    const total = area.current?.clientWidth ?? 0;
    const next = total > 0 ? clampPanelWidth(w, total) : Math.max(MIN_PANEL_WIDTH, w);
    setPanelWidth(next);
    if (persist) saveWidth(next);
  }, []);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    e.currentTarget.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    if (!e.currentTarget.hasPointerCapture?.(e.pointerId)) return;
    const rect = area.current?.getBoundingClientRect();
    if (rect) setWidth(rect.right - e.clientX, false);
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>): void => {
    if (!e.currentTarget.hasPointerCapture?.(e.pointerId)) return;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    saveWidth(panelWidth);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'ArrowLeft') { e.preventDefault(); setWidth(panelWidth + KEY_STEP, true); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); setWidth(panelWidth - KEY_STEP, true); }
  };

  const task = snap.data;
  // An open plan review: its plan is drawn on the graph as pending cards while the table below the bar is edited.
  // Several can be open (sub-plans of delegating nodes): the earliest is shown, the next one when it is answered.
  const planRequest = useMemo(() => task?.requests.filter((r) => r.kind === 'plan_review')
    .reduce<HumanRequestView | undefined>((first, r) => (first === undefined || r.createdAt < first.createdAt ? r : first), undefined), [task]);
  // The node whose sub-plan it is; the master's own plan carries the master's id or none.
  const planOwner = useMemo(() => {
    const o = planRequest?.nodeId == null ? undefined : task?.nodes.find((n) => n.id === planRequest.nodeId && !n.superseded);
    return o !== undefined && o.parentId !== null ? o : null;
  }, [task, planRequest]);
  const planDetail = useMemo(() => (planRequest ? parsePlanDetail(planRequest.detail) : null), [planRequest]);
  const pending = useMemo(() => (task && planDetail ? pendingGraph(planDetail.plan, task.nodes, planOwner?.id ?? null) : null), [task, planDetail, planOwner]);
  if (task === null) {
    return (
      <>
        <TopBar title={S.appName} onBack={props.onBack} />
        {snap.error !== null
          ? <div className="notice notice-error" role="alert">{S.loadFailed}：{snap.error}</div>
          : <p className="muted">{S.loading}</p>}
      </>
    );
  }

  // Asks of the kernel itself (final merge, replan): no node to show them under, so they stay visible whatever is selected.
  const taskRequests = task.requests.filter((r) => r.nodeId === null && r.kind !== 'plan_review');
  // Only the service that runs the task can take an answer (F4): elsewhere the requests are shown but locked.
  const locked = !task.live;
  return (
    <div className="task-view">
      <TaskTopBar snapshot={task} api={api} onBack={props.onBack}>
        <button type="button" className="btn btn-quiet" aria-pressed={metricsOpen}
          onClick={() => setMetricsState({ taskId, open: !metricsOpen })}>{S.taskBar.metrics}</button>
        <button type="button" className="btn btn-quiet" aria-pressed={maximized} onClick={() => setMaximized((m) => !m)}>
          {maximized ? S.taskView.restore : S.taskView.maximize}
        </button>
      </TaskTopBar>
      {(planRequest || taskRequests.length > 0) && (
        <div className="task-requests">
          {planRequest && <PlanReview key={planRequest.id} api={api} request={planRequest} vendors={task?.task.vendors ?? null} ownerKey={planOwner === null ? null : planOwner.key ?? planOwner.title} disabled={locked} />}
          {taskRequests.length > 0 && (
            <section role="region" aria-label={S.requests.taskLevel} className="request-list">
              <h2 className="plan-title">{S.requests.taskLevel}</h2>
              {taskRequests.map((r) => <RequestCard key={r.id} api={api} request={r} disabled={locked} />)}
            </section>
          )}
        </div>
      )}
      {metricsOpen ? <main className="metrics-page"><MetricsView api={api} taskId={taskId} /></main> : (
      <div className="workspace" ref={area}>
        {!maximized && (
          <section className="graph-area" style={{ minWidth: MIN_GRAPH_WIDTH }}>
            <GraphPane nodes={task.nodes} edges={task.edges} selectedId={selectedId} onSelect={onSelect}
              collapsed={collapsed} onToggleCollapse={onToggleCollapse} moved={moved} onMove={onMove} onResetLayout={onResetLayout}
              {...(pending ? { pendingNodes: pending.nodes, pendingEdges: pending.edges } : {})} />
          </section>
        )}
        {!maximized && (
          <div role="separator" aria-orientation="vertical" aria-label={S.taskView.splitter} aria-valuenow={Math.round(panelWidth)}
            aria-valuemin={MIN_PANEL_WIDTH} tabIndex={0} className="splitter"
            onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onKeyDown={onKeyDown} />
        )}
        <aside className="panel-area" style={maximized ? { flex: 1 } : { width: panelWidth, minWidth: MIN_PANEL_WIDTH }}>
          {props.panel ? props.panel(task, selectedId, pin) : <p className="muted placeholder">{S.taskView.panelPlaceholder}</p>}
        </aside>
      </div>
      )}
    </div>
  );
}

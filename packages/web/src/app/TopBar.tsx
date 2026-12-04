import { useState, type ReactNode } from 'react';
import type { NodeView, TaskSnapshot } from '@trellis/api';
import type { Api } from '../api/client';
import { S } from '../strings';

/** The bar over every page; `children` is the slot for page-specific items (status, cost, actions). */
export function TopBar(props: {
  title: string; onBack?: () => void; backLabel?: string; onNewTask?: () => void; memoryHref?: string; rolesHref?: string; children?: ReactNode;
}) {
  const backLabel = props.backLabel ?? S.topBar.back;
  return (
    <header className="topbar">
      {props.onBack && (
        <button type="button" className="btn btn-quiet" onClick={props.onBack} aria-label={backLabel} title={backLabel}>
          ←
        </button>
      )}
      <h1 className="topbar-title">{props.title}</h1>
      <div className="topbar-slot">{props.children}</div>
      {props.memoryHref !== undefined && <a className="btn" href={props.memoryHref}>{S.topBar.memory}</a>}
      {props.rolesHref !== undefined && <a className="btn" href={props.rolesHref}>{S.topBar.roles}</a>}
      {props.onNewTask && (
        <button type="button" className="btn btn-primary" onClick={props.onNewTask}>{S.topBar.newTask}</button>
      )}
    </header>
  );
}

/**
 * Done and total nodes of a task as the bar counts them: the master (no parent), superseded versions and review nodes
 * (they check a node's work, they are not work of their own) are left out.
 */
export function countProgress(nodes: NodeView[]): { done: number; total: number } {
  const counted = nodes.filter((n) => n.parentId !== null && !n.superseded && n.kind !== 'review');
  return { done: counted.filter((n) => n.status === 'done').length, total: counted.length };
}

/** Cancel in two steps in the page itself: the first click asks, the second confirms, and there is a way back. */
function CancelTask(props: { api: Pick<Api, 'cancelTask'>; taskId: string }) {
  const [step, setStep] = useState<'idle' | 'asking' | 'busy'>('idle');
  const [error, setError] = useState<string | null>(null);
  const cancel = async (): Promise<void> => {
    setStep('busy');
    try {
      await props.api.cancelTask(props.taskId);
      setError(null);
    } catch (e) {
      setError(S.taskBar.cancelFailed(e instanceof Error ? e.message : String(e)));
    }
    setStep('idle');
  };
  return (
    <span className="cancel-task">
      {step === 'idle' && (
        <button type="button" className="btn btn-danger" onClick={() => { setError(null); setStep('asking'); }}>{S.taskBar.cancel}</button>
      )}
      {step === 'asking' && (
        <>
          <span>{S.taskBar.cancelAsk}</span>
          <button type="button" className="btn btn-danger" onClick={() => void cancel()}>{S.taskBar.cancelConfirm}</button>
          <button type="button" className="btn" onClick={() => setStep('idle')}>{S.taskBar.cancelBack}</button>
        </>
      )}
      {step === 'busy' && <span className="muted">{S.taskBar.cancelling}</span>}
      {error !== null && <span className="notice notice-error" role="alert">{error}</span>}
    </span>
  );
}

/** A task stored as running that this service does not run: its service is gone, or another Trellis runs it (F4). */
export const isInterrupted = (s: TaskSnapshot): boolean => s.task.status === 'running' && !s.live;

/**
 * The bar of a task page: title, status, progress (from the nodes), shared memory (the count, linking to the memory page),
 * spent over estimated cost, and the cancel control while the task runs here. The outcome is spelled out: why a task
 * failed or was canceled, and a done task that was not merged into its branch. `children` are further buttons.
 */
export function TaskTopBar(props: { snapshot: TaskSnapshot; api: Pick<Api, 'cancelTask'>; onBack: () => void; children?: ReactNode }) {
  const { snapshot, api } = props;
  const { task } = snapshot;
  const progress = countProgress(snapshot.nodes);
  const interrupted = isInterrupted(snapshot);
  const ended = task.status === 'failed' || task.status === 'canceled';
  return (
    <TopBar title={task.title} onBack={props.onBack}>
      {interrupted
        ? <span className="badge badge-interrupted" title={S.taskBar.interruptedHint}>{S.status.interrupted}</span>
        : <span className={`badge badge-${task.status}`}>{S.status[task.status]}</span>}
      <span className="muted">{S.taskBar.progress(progress.done, progress.total)}</span>
      <a className="muted" href={`#/memory?task=${encodeURIComponent(task.id)}`}>{S.taskBar.memory(task.memoryCount)}</a>
      <span className="muted">{S.taskBar.cost(task.costUsd, snapshot.estimateUsd)}</span>
      {interrupted && <span className="notice notice-warn topbar-notice">{S.taskBar.interruptedHint}</span>}
      {ended && task.error !== null && <span className="notice notice-error topbar-notice">{S.taskBar.error(task.error)}</span>}
      {task.status === 'done' && task.mergedToTarget === false && (
        <span className="notice notice-warn topbar-notice" role="status">{S.taskBar.notMerged(task.targetBranch)}{S.taskBar.notMergedHint}</span>
      )}
      {task.status === 'running' && !interrupted && <CancelTask api={api} taskId={task.id} />}
      {props.children}
    </TopBar>
  );
}

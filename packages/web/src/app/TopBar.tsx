import { useState, type ReactNode } from 'react';
import type { NodeView, TaskSnapshot } from '@trellis/api';
import type { Api } from '../api/client';
import { S } from '../strings';

/** The bar over every page; `children` is the slot for page-specific items (status, cost, actions). */
export function TopBar(props: { title: string; onBack?: () => void; onNewTask?: () => void; children?: ReactNode }) {
  return (
    <header className="topbar">
      {props.onBack && (
        <button type="button" className="btn btn-quiet" onClick={props.onBack} aria-label={S.topBar.back} title={S.topBar.back}>
          ←
        </button>
      )}
      <h1 className="topbar-title">{props.title}</h1>
      <div className="topbar-slot">{props.children}</div>
      {props.onNewTask && (
        <button type="button" className="btn btn-primary" onClick={props.onNewTask}>{S.topBar.newTask}</button>
      )}
    </header>
  );
}

/** Done and total nodes of a task as the bar counts them: the master (no parent) and superseded versions are left out. */
export function countProgress(nodes: NodeView[]): { done: number; total: number } {
  const counted = nodes.filter((n) => n.parentId !== null && !n.superseded);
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

/**
 * The bar of a task page: title, status, progress (from the nodes), shared memory (not built yet: always a dash),
 * spent over estimated cost, and the cancel control while the task runs. `children` are further buttons.
 */
export function TaskTopBar(props: { snapshot: TaskSnapshot; api: Pick<Api, 'cancelTask'>; onBack: () => void; children?: ReactNode }) {
  const { snapshot, api } = props;
  const { task } = snapshot;
  const progress = countProgress(snapshot.nodes);
  return (
    <TopBar title={task.title} onBack={props.onBack}>
      <span className={`badge badge-${task.status}`}>{S.status[task.status]}</span>
      <span className="muted">{S.taskBar.progress(progress.done, progress.total)}</span>
      <span className="muted">{S.taskBar.memory}</span>
      <span className="muted">{S.taskBar.cost(task.costUsd, snapshot.estimateUsd)}</span>
      {task.status === 'running' && <CancelTask api={api} taskId={task.id} />}
      {props.children}
    </TopBar>
  );
}

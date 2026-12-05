import { useState } from 'react';
import type { TaskListEntry } from '@trellis/api';
import type { Api } from '../api/client';
import { useLoad } from '../api/useLoad';
import { S } from '../strings';

/** Task rows change with task, node and metric changes; event and request traffic does not touch these numbers. */
const relevantKinds = new Set(['task', 'node', 'metric']);
const SHOW_ARCHIVED_KEY = 'trellis.showArchived';

function loadShowArchived(): boolean {
  try { return window.localStorage.getItem(SHOW_ARCHIVED_KEY) === '1'; } catch { return false; }
}
function saveShowArchived(show: boolean): void {
  try { window.localStorage.setItem(SHOW_ARCHIVED_KEY, show ? '1' : '0'); } catch { /* storage may be blocked */ }
}

/**
 * The tasks, newest first. Archived tasks are hidden unless "show archived" is ticked (remembered in this browser).
 * Every row can be archived or restored, except a task this service is running.
 */
export function TaskList(props: { api: Pick<Api, 'listTasks' | 'archiveTask'>; onOpen: (taskId: string) => void }) {
  const { api } = props;
  const list = useLoad<TaskListEntry[]>(() => api.listTasks(), (m) => m.type === 'change' && relevantKinds.has(m.kind), [api]);
  const [showArchived, setShowArchived] = useState(loadShowArchived);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  const setArchived = (taskId: string, archived: boolean): void => {
    setBusy((b) => new Set(b).add(taskId));
    setError(null);
    api.archiveTask(taskId, archived).then(
      // The service announces the change too; reloading here keeps the list right when the live connection is down.
      () => list.reload(),
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    ).finally(() => setBusy((b) => { const next = new Set(b); next.delete(taskId); return next; }));
  };
  const toggleShowArchived = (show: boolean): void => { setShowArchived(show); saveShowArchived(show); };

  if (list.error !== null && list.data === null) {
    return (
      <div className="notice notice-error" role="alert">
        {S.loadFailed}：{list.error} <button type="button" className="btn" onClick={list.reload}>{S.retry}</button>
      </div>
    );
  }
  if (list.data === null) return <p className="muted">{S.loading}</p>;
  if (list.data.length === 0) return <p className="muted">{S.taskList.empty}</p>;
  const archivedCount = list.data.filter((t) => t.archivedAt !== null).length;
  const shown = showArchived ? list.data : list.data.filter((t) => t.archivedAt === null);
  return (
    <>
      {archivedCount > 0 && (
        <label className="task-list-filter">
          <input type="checkbox" checked={showArchived} onChange={(e) => toggleShowArchived(e.target.checked)} />
          {S.taskList.showArchived(archivedCount)}
        </label>
      )}
      {error !== null && <div className="notice notice-error" role="alert">{S.taskList.archiveFailed}：{error}</div>}
      {shown.length === 0 ? <p className="muted">{S.taskList.allArchived}</p> : (
        <ul className="task-list" aria-label={S.taskList.title}>
          {shown.map((t) => {
            const archived = t.archivedAt !== null;
            // Still marked running, but no service here runs it: the run was cut off (or another trellis runs it).
            const status = t.status === 'running' && !t.live ? 'interrupted' : t.status;
            const locked = t.live && !archived;
            return (
              <li key={t.id} className={archived ? 'task-item is-archived' : 'task-item'}>
                <button type="button" className="card task-row" onClick={() => props.onOpen(t.id)} aria-label={S.taskList.open(t.title)}>
                  <span className="task-row-title">{t.title}</span>
                  <span className="task-row-badges">
                    <span className={`badge badge-${status}`}>{S.status[status]}</span>
                    {archived && <span className="badge">{S.taskList.archived}</span>}
                  </span>
                  <span className="muted">{S.taskList.progress(t.doneNodes, t.totalNodes)}</span>
                  <span className="muted">{S.taskList.cost(t.costUsd)}</span>
                </button>
                <button type="button" className="btn btn-quiet task-archive" disabled={locked || busy.has(t.id)}
                  title={locked ? S.taskList.archiveRunning : undefined}
                  aria-label={archived ? S.taskList.unarchiveLabel(t.title) : S.taskList.archiveLabel(t.title)}
                  onClick={() => setArchived(t.id, !archived)}>
                  {archived ? S.taskList.unarchive : S.taskList.archive}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

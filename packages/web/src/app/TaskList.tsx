import type { TaskSummary } from '@trellis/api';
import type { Api } from '../api/client';
import { useLoad } from '../api/useLoad';
import { S } from '../strings';

/** Task rows change with task, node and metric changes; event and request traffic does not touch these numbers. */
const relevantKinds = new Set(['task', 'node', 'metric']);

export function TaskList(props: { api: Pick<Api, 'listTasks'>; onOpen: (taskId: string) => void }) {
  const { api } = props;
  const list = useLoad<TaskSummary[]>(() => api.listTasks(), (m) => m.type === 'change' && relevantKinds.has(m.kind), [api]);

  if (list.error !== null && list.data === null) {
    return (
      <div className="notice notice-error" role="alert">
        {S.loadFailed}：{list.error} <button type="button" className="btn" onClick={list.reload}>{S.retry}</button>
      </div>
    );
  }
  if (list.data === null) return <p className="muted">{S.loading}</p>;
  if (list.data.length === 0) return <p className="muted">{S.taskList.empty}</p>;
  return (
    <ul className="task-list" aria-label={S.taskList.title}>
      {list.data.map((t) => (
        <li key={t.id}>
          <button type="button" className="card task-row" onClick={() => props.onOpen(t.id)} aria-label={S.taskList.open(t.title)}>
            <span className="task-row-title">{t.title}</span>
            <span className={`badge badge-${t.status}`}>{S.status[t.status]}</span>
            <span className="muted">{S.taskList.progress(t.doneNodes, t.totalNodes)}</span>
            <span className="muted">{S.taskList.cost(t.costUsd)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

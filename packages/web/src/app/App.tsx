import { useEffect, useMemo, useState } from 'react';
import { ChangeBusProvider, createChangeBus } from '../api/changeBus';
import { createApi, type Api } from '../api/client';
import { useChanges } from '../api/useChanges';
import { NodePanel } from '../panel/NodePanel';
import { RequestCard } from '../requests/RequestCard';
import { S } from '../strings';
import { NewTaskForm } from './NewTaskForm';
import { TaskList } from './TaskList';
import { TaskView } from './TaskView';
import { TopBar } from './TopBar';

type Route = { page: 'list' } | { page: 'new' } | { page: 'task'; id: string };

/** `#/new`, `#/task/<id>`; anything else is the list. The hash keeps a reload on the same page. */
export function parseHash(hash: string): Route {
  if (hash === '#/new') return { page: 'new' };
  const m = /^#\/task\/(.+)$/.exec(hash);
  if (m?.[1]) {
    try { return { page: 'task', id: decodeURIComponent(m[1]) }; } catch { /* malformed: fall through */ }
  }
  return { page: 'list' };
}
const go = (hash: string): void => { window.location.hash = hash; };

export function App(props: { api?: Api }) {
  const api = useMemo(() => props.api ?? createApi(), [props.api]);
  const bus = useMemo(createChangeBus, []);
  const { status } = useChanges((m) => bus.emit(m));
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  useEffect(() => {
    const onHash = (): void => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  return (
    <ChangeBusProvider bus={bus}>
      {status === 'reconnecting' && <div className="banner" role="status">{S.disconnected}</div>}
      <div className="app">
        {route.page === 'task' ? (
          <TaskView api={api} taskId={route.id} onBack={() => go('#/')}
            panel={(snapshot, selectedId, pin) => (
              <NodePanel api={api} snapshot={snapshot} selectedId={selectedId} pin={pin}
                renderRequest={(r) => (r.kind === 'plan_review'
                  ? <p className="muted">{S.requests.planReviewElsewhere}</p> // the plan has its own full-width editor in the task view
                  : <RequestCard api={api} request={r} />)} />
            )} />
        ) : (
          <>
            <TopBar title={S.appName} onBack={route.page === 'new' ? () => go('#/') : undefined}
              onNewTask={route.page === 'list' ? () => go('#/new') : undefined} />
            <main className="page">
              {route.page === 'new'
                ? <NewTaskForm api={api} onCreated={(id) => go(`#/task/${encodeURIComponent(id)}`)} onCancel={() => go('#/')} />
                : <>
                    <h2 className="page-title">{S.taskList.title}</h2>
                    <TaskList api={api} onOpen={(id) => go(`#/task/${encodeURIComponent(id)}`)} />
                  </>}
            </main>
          </>
        )}
      </div>
    </ChangeBusProvider>
  );
}

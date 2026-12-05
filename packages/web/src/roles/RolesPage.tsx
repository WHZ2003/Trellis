import { useState } from 'react';
import type { ReviewPairStats, RoleView, Route } from '@trellis/api';
import type { Api } from '../api/client';
import { TopBar } from '../app/TopBar';
import { S } from '../strings';
import { RoleForm } from './RoleForm';
import { useReviewStats, useRoles } from './useRoles';

const R = S.rolesPage;
type PageApi = Pick<Api, 'roles' | 'saveRole' | 'deleteRole' | 'setRoute' | 'deleteRoute' | 'reviewStats'>;

const routeText = (r: Route | undefined): string =>
  r === undefined ? R.noRoute : [S.vendor[r.vendor], r.model, r.effort].filter((x) => x !== null).join(' / ');
const percent = (rate: number | null): string => (rate === null ? '—' : `${Math.round(rate * 100)}%`);

function StatsRow(props: { p: ReviewPairStats }) {
  const { p } = props;
  return (
    <tr>
      <td>{p.author}</td><td>{p.reviewer}</td><td>{p.firstRounds}</td><td>{p.flagged}</td>
      <td>{percent(p.disagreementRate)}</td><td>{p.userTrue}</td><td>{p.userFalse}</td>
    </tr>
  );
}

/** The project's role library with its routes, an editor for one role, and the review disagreement rate per model pair. */
export function RolesPage(props: { api: PageApi; onBack(): void }) {
  const { api } = props;
  const roles = useRoles(api);
  const stats = useReviewStats(api);
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const list: RoleView[] = roles.data?.roles ?? [];
  const routes: Route[] = roles.data?.routes ?? [];
  const editedRole = editing === null || editing === 'new' ? null : list.find((r) => r.name === editing) ?? null;

  const remove = async (r: RoleView): Promise<void> => {
    try { await api.deleteRole(r.name); setError(null); if (editing === r.name) setEditing(null); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    roles.reload();
  };
  const done = (): void => { setEditing(null); roles.reload(); };

  return (
    <>
      <TopBar title={R.title} onBack={props.onBack} backLabel={R.back} />
      <main className="page roles-page">
        <h2 className="page-title">{R.listTitle}</h2>
        {roles.data === null
          ? (roles.error !== null
            ? <div className="notice notice-error" role="alert">{S.loadFailed}：{roles.error}</div>
            : <p className="muted">{R.loading}</p>)
          : (
            <table className="roles-table" aria-label={R.listTitle}>
              <thead><tr>{[R.col.name, R.col.title, R.col.route, R.col.review].map((h) => <th key={h} scope="col">{h}</th>)}<th scope="col" /></tr></thead>
              <tbody>
                {list.map((r) => (
                  <tr key={r.name}>
                    <td>{r.name}</td>
                    <td>{r.title}{r.builtin && <> <span className="badge">{R.builtin}</span></>}{r.customized && <> <span className="badge">{R.customized}</span></>}</td>
                    <td>{routeText(routes.find((x) => x.role === r.name))}</td>
                    <td>{r.master ? R.reviewNone : r.review.enabled ? R.reviewOn : R.reviewOff}</td>
                    <td>
                      <button type="button" className="btn" onClick={() => setEditing(r.name)}>{R.edit}</button>
                      {r.builtin
                        ? <button type="button" className="btn" onClick={() => void remove(r)}>{R.reset}</button>
                        : <button type="button" className="btn btn-danger" onClick={() => void remove(r)}>{R.remove}</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        {error !== null && <p className="notice notice-error" role="alert">{error}</p>}
        <div className="form-actions">
          <button type="button" className="btn" onClick={() => setEditing('new')}>{R.newRole}</button>
        </div>
        {roles.data !== null && (editing === 'new' || editedRole !== null) && (
          <RoleForm key={editing} api={api} role={editedRole} route={editedRole === null ? null : routes.find((x) => x.role === editedRole.name) ?? null}
            roleNames={list.filter((r) => !r.master).map((r) => r.name)} onDone={done} />
        )}

        <h2 className="page-title">{R.stats.title}</h2>
        {stats.data === null
          ? (stats.error !== null
            ? <div className="notice notice-error" role="alert">{S.loadFailed}：{stats.error}</div>
            : <p className="muted">{R.loading}</p>)
          : stats.data.pairs.length === 0
            ? <p className="muted">{R.stats.empty}</p>
            : (
              <table className="roles-table" aria-label={R.stats.title}>
                <thead><tr>{Object.values(R.stats.col).map((h) => <th key={h} scope="col">{h}</th>)}</tr></thead>
                <tbody>{stats.data.pairs.map((p) => <StatsRow key={`${p.author}\n${p.reviewer}`} p={p} />)}</tbody>
              </table>
            )}
      </main>
    </>
  );
}

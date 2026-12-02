import type { ReactNode } from 'react';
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

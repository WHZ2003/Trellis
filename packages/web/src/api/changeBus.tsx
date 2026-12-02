import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import type { ChangeMessage } from '@trellis/api';

type Listener = (m: ChangeMessage) => void;

/** Fans the one live connection's change messages out to every view that wants to refetch. */
export interface ChangeBus { subscribe(l: Listener): () => void; emit(m: ChangeMessage): void }

export function createChangeBus(): ChangeBus {
  const listeners = new Set<Listener>();
  return {
    subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    emit: (m) => { for (const l of [...listeners]) l(m); },
  };
}

const Ctx = createContext<ChangeBus>(createChangeBus());

export function ChangeBusProvider(props: { bus: ChangeBus; children: ReactNode }) {
  return <Ctx.Provider value={props.bus}>{props.children}</Ctx.Provider>;
}

/** Calls `handler` for every change message while the component is mounted. */
export function useOnChange(handler: Listener): void {
  const bus = useContext(Ctx);
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => bus.subscribe((m) => ref.current(m)), [bus]);
}

/** True when `m` concerns `taskId` (a refresh-all change, `taskId: '*'`, concerns every task). */
export const concerns = (m: ChangeMessage, taskId: string): boolean =>
  m.type === 'change' && (m.taskId === '*' || m.taskId === taskId);

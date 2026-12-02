export type StoreChangeKind = 'task' | 'node' | 'event' | 'request' | 'metric' | 'ledger';
export interface StoreChange { taskId: string; nodeId?: string; kind: StoreChangeKind }

const listeners = new Set<(c: StoreChange) => void>();

export function onStoreChange(listener: (c: StoreChange) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Never throws: a listener that throws is ignored and the remaining listeners still run. */
export function emitStoreChange(c: StoreChange): void {
  for (const l of [...listeners]) {
    try { l(c); } catch { /* a listener must not break the writer */ }
  }
}

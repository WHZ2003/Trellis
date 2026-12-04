import type { Db } from './db.js';

export type StoreChangeKind = 'task' | 'node' | 'event' | 'request' | 'metric' | 'ledger' | 'memory' | 'roles';
export interface StoreChange { taskId: string; nodeId?: string; kind: StoreChangeKind }

const listeners = new Set<(c: StoreChange) => void>();
/** Per-connection transaction depth and the changes queued while a transaction is open. */
const pending = new WeakMap<Db, { depth: number; queue: StoreChange[] }>();

export function onStoreChange(listener: (c: StoreChange) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function deliver(c: StoreChange): void {
  for (const l of [...listeners]) {
    try { l(c); } catch { /* a listener must not break the writer */ }
  }
}

/**
 * Notifies listeners; never throws. While `db` is inside `inTransaction` the change is queued and delivered
 * after the outermost transaction commits (and dropped if it rolls back).
 */
export function emitStoreChange(db: Db, c: StoreChange): void {
  const p = pending.get(db);
  if (p && p.depth > 0) p.queue.push(c);
  else deliver(c);
}

/** The only place that opens a transaction. Nested calls become savepoints; changes flush after the outermost commit. */
export function inTransaction<T>(db: Db, fn: () => T): T {
  let p = pending.get(db);
  if (!p) { p = { depth: 0, queue: [] }; pending.set(db, p); }
  const state = p;
  const mark = state.queue.length;
  state.depth += 1;
  let result: T;
  try {
    result = db.transaction(fn)();
  } catch (e) {
    state.depth -= 1;
    state.queue.length = mark;
    throw e;
  }
  state.depth -= 1;
  if (state.depth === 0) {
    const flush = state.queue.splice(0);
    for (const c of flush) deliver(c);
  }
  return result;
}

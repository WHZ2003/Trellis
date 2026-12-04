import type { Db } from '../store/db.js';
import { listEdges, listNodes } from '../store/repo.js';

export type WaitKind = 'depends_on' | 'ask' | 'review';
/** `from` waits on `to`; a fork is written as `fork:<askId>`. */
export interface WaitEdge { from: string; to: string; kind: WaitKind }

const NOT_STARTED = new Set(['pending', 'approved', 'queued']);

/**
 * The task's central wait graph: database `depends_on` waits (a node that has not started waiting on a node that is not
 * done) plus the transient waits of running asks and reviews. Every new wait is checked here before it is set up.
 */
export class WaitGraph {
  private readonly transient = new Set<WaitEdge>();

  constructor(private readonly db: Db, private readonly taskId: string) {}

  /** Register a transient wait; returns the function that withdraws it (safe to call twice). */
  add(e: WaitEdge): () => void {
    const entry = { ...e };
    this.transient.add(entry);
    return () => { this.transient.delete(entry); };
  }

  edges(): WaitEdge[] {
    const status = new Map(listNodes(this.db, this.taskId).map((n) => [n.id, n.status]));
    const out: WaitEdge[] = [];
    for (const e of listEdges(this.db, this.taskId)) {
      if (e.kind !== 'depends_on') continue;
      const from = status.get(e.from);
      const to = status.get(e.to);
      if (from !== undefined && NOT_STARTED.has(from) && to !== undefined && to !== 'done') {
        out.push({ from: e.from, to: e.to, kind: 'depends_on' });
      }
    }
    for (const t of this.transient) out.push({ ...t });
    return out;
  }

  /** The cycle (node ids, first equal to last) that adding `e` would close, or null. */
  cycleWith(e: WaitEdge): string[] | null {
    const next = new Map<string, string[]>();
    for (const w of this.edges()) next.set(w.from, [...(next.get(w.from) ?? []), w.to]);
    const seen = new Set<string>();
    // Depth-first from e.to looking for e.from; `path` is the walk so far.
    const walk = (node: string, path: string[]): string[] | null => {
      if (node === e.from) return path;
      if (seen.has(node)) return null;
      seen.add(node);
      for (const to of next.get(node) ?? []) {
        const found = walk(to, [...path, to]);
        if (found) return found;
      }
      return null;
    };
    const path = walk(e.to, [e.to]);
    return path ? [e.from, ...path] : null;
  }
}

import dagre from '@dagrejs/dagre';
import type { NodeView, TaskSnapshot } from '@trellis/api';

export const NODE_WIDTH = 120;
export const NODE_HEIGHT = 64;
const RANK_SEP = 48;
const NODE_SEP = 24;

export type GraphEdge = TaskSnapshot['edges'][number];
export interface LaidOutNode { id: string; x: number; y: number }
export interface LaidOutEdge { id: string; from: string; to: string; kind: GraphEdge['kind'] }

/**
 * Layered top-to-bottom layout of the visible nodes. Superseded versions are hidden, and so are all descendants (by
 * `parentId`) of collapsed nodes, with every edge touching a hidden node. Dispatch edges run parent to child; a
 * `depends_on` edge (from depends on to) is drawn the other way, dependency to dependent, so arrows read "feeds into".
 * x/y are the card's top-left corner.
 */
export function layoutGraph(nodes: NodeView[], edges: GraphEdge[], collapsed: ReadonlySet<string>): { nodes: LaidOutNode[]; edges: LaidOutEdge[] } {
  const live = nodes.filter((n) => !n.superseded);
  const byId = new Map(live.map((n) => [n.id, n]));
  const hiddenByCollapse = (n: NodeView): boolean => {
    const seen = new Set<string>();
    for (let p = n.parentId; p !== null && !seen.has(p); ) {
      if (collapsed.has(p)) return true;
      seen.add(p);
      p = byId.get(p)?.parentId ?? null;
    }
    return false;
  };
  const visible = live.filter((n) => !hiddenByCollapse(n));
  const ids = new Set(visible.map((n) => n.id));

  const out: LaidOutEdge[] = [];
  for (const e of edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) continue;
    const [from, to] = e.kind === 'depends_on' ? [e.to, e.from] : [e.from, e.to];
    out.push({ id: `${e.kind}:${from}->${to}`, from, to, kind: e.kind });
  }

  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: 'TB', ranksep: RANK_SEP, nodesep: NODE_SEP, marginx: 0, marginy: 0 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of visible) g.setNode(n.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  for (const e of out) g.setEdge(e.from, e.to);
  dagre.layout(g);

  return {
    nodes: visible.map((n) => {
      const p = g.node(n.id);
      return { id: n.id, x: p.x - NODE_WIDTH / 2, y: p.y - NODE_HEIGHT / 2 };
    }),
    edges: out,
  };
}

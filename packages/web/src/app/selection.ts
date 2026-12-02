import type { NodeView } from '@trellis/api';
import { layoutGraph } from '../graph/layout';

/**
 * The node the panel should show for the remembered selection. A selection that is still on the graph stays. One that is
 * not (superseded by a rerun, collapsed away, removed) follows the newest visible version of the same key, else clears.
 */
export function resolveSelection(nodes: NodeView[], collapsed: ReadonlySet<string>, selectedId: string | null): string | null {
  if (selectedId === null) return null;
  const visible = new Set(layoutGraph(nodes, [], collapsed).nodes.map((n) => n.id));
  if (visible.has(selectedId)) return selectedId;
  const key = nodes.find((n) => n.id === selectedId)?.key ?? null;
  if (key === null) return null;
  let best: NodeView | null = null;
  for (const n of nodes) {
    if (n.key === key && visible.has(n.id) && (best === null || n.version > best.version)) best = n;
  }
  return best?.id ?? null;
}

import { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  Background, Controls, MarkerType, ReactFlow, ReactFlowProvider, Handle, Position, useReactFlow, type Edge, type Node, type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { NodeView } from '@trellis/api';
import { S } from '../strings';
import { layoutGraph, NODE_HEIGHT, NODE_WIDTH, type GraphEdge } from './layout';
import { NodeCard } from './NodeCard';

export interface GraphPaneProps {
  nodes: NodeView[];
  edges: GraphEdge[];
  selectedId: string | null;
  onSelect(id: string): void;
  /** Nodes of a plan awaiting approval (status 'pending'): laid out with the rest and drawn as dashed cards. */
  pendingNodes?: NodeView[];
  /** Edges among pending nodes, or from real nodes to them. */
  pendingEdges?: GraphEdge[];
  /** Ids whose descendants are hidden; kept by the parent so it survives refreshes. */
  collapsed?: ReadonlySet<string>;
  onToggleCollapse?(id: string): void;
}

interface CardData extends Record<string, unknown> {
  node: NodeView; hasChildren: boolean; collapsed: boolean; selected: boolean;
  onSelect(id: string): void; onToggle(id: string): void;
}
type CardNode = Node<CardData, 'card'>;

function CardFlowNode({ data }: NodeProps<CardNode>) {
  return (
    <>
      <Handle type="target" position={Position.Top} isConnectable={false} />
      <NodeCard node={data.node} hasChildren={data.hasChildren} collapsed={data.collapsed} selected={data.selected}
        onSelect={data.onSelect} onToggle={data.onToggle} />
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
    </>
  );
}
const nodeTypes = { card: CardFlowNode };
const ARIA_LABELS = {
  'controls.ariaLabel': S.node.controls.group, 'controls.zoomIn.ariaLabel': S.node.controls.zoomIn,
  'controls.zoomOut.ariaLabel': S.node.controls.zoomOut, 'controls.fitView.ariaLabel': S.node.controls.fitView,
};
const NO_COLLAPSED: ReadonlySet<string> = new Set();
const noop = (): void => {};
/**
 * React Flow turns pointer events off on nodes that are neither selectable nor draggable, so a real mouse click would
 * fall through to the pane. Our cards take their own clicks (select, collapse), so they keep them; `node.style` is
 * applied after React Flow's own style.
 */
const CARD_STYLE = { pointerEvents: 'all' } as const;

/**
 * Fits the view again when the set of nodes on screen changes (a plan's pending cards appear, nodes are added or
 * collapsed away), but not on a refresh that keeps the same nodes: the user's pan and zoom stay. The first fit is
 * React Flow's own (`fitView` on mount).
 */
function RefitOnNewNodes({ idsKey }: { idsKey: string }) {
  const { fitView } = useReactFlow();
  const shown = useRef(idsKey);
  useEffect(() => {
    if (shown.current === idsKey) return;
    shown.current = idsKey;
    void fitView();
  }, [idsKey, fitView]);
  return null;
}

/**
 * The task graph: layered layout of the nodes with vendor-coloured cards. Fits the view on mount and whenever nodes
 * appear or disappear; refreshes that keep the same nodes keep pan and zoom.
 */
export function GraphPane(props: GraphPaneProps) {
  const { selectedId, collapsed = NO_COLLAPSED, onToggleCollapse = noop } = props;
  // Pending cards are drawn from a plan that does not exist yet: there is nothing behind them to select.
  const pendingIds = useMemo(() => new Set((props.pendingNodes ?? []).map((n) => n.id)), [props.pendingNodes]);
  const { onSelect: onSelectNode } = props;
  const onSelect = useCallback((id: string): void => { if (!pendingIds.has(id)) onSelectNode(id); }, [pendingIds, onSelectNode]);
  const { nodes, edges } = useMemo(() => {
    const all = props.pendingNodes ? [...props.nodes, ...props.pendingNodes] : props.nodes;
    const allEdges = props.pendingEdges ? [...props.edges, ...props.pendingEdges] : props.edges;
    const laid = layoutGraph(all, allEdges, collapsed);
    const byId = new Map(all.map((n) => [n.id, n]));
    const parents = new Set(all.filter((n) => !n.superseded).map((n) => n.parentId));
    const flowNodes: CardNode[] = laid.nodes.map((p) => ({
      id: p.id, type: 'card', position: { x: p.x, y: p.y }, width: NODE_WIDTH, height: NODE_HEIGHT, draggable: false, style: CARD_STYLE,
      data: {
        node: byId.get(p.id)!, hasChildren: parents.has(p.id), collapsed: collapsed.has(p.id), selected: p.id === selectedId,
        onSelect, onToggle: onToggleCollapse,
      },
    }));
    const flowEdges: Edge[] = laid.edges.map((e) => ({
      id: e.id, source: e.from, target: e.to, className: e.kind === 'depends_on' ? 'edge-depends' : e.kind === 'review' ? 'edge-review' : 'edge-dispatch',
      ...(e.kind === 'depends_on' ? { markerEnd: { type: MarkerType.ArrowClosed } } : {}),
    }));
    return { nodes: flowNodes, edges: flowEdges };
  }, [props.nodes, props.edges, props.pendingNodes, props.pendingEdges, collapsed, selectedId, onSelect, onToggleCollapse]);

  // Node ids never contain a newline (UUIDs, `plan:<key>`), so this join is unambiguous.
  const idsKey = useMemo(() => nodes.map((n) => n.id).sort().join('\n'), [nodes]);
  if (nodes.length === 0) return <p className="muted placeholder">{S.taskView.graphPlaceholder}</p>;
  return (
    <div className="graph-flow" role="region" aria-label={S.node.graphLabel}>
      <ReactFlowProvider>
        <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView minZoom={0.2} maxZoom={1.5}
          nodesDraggable={false} nodesConnectable={false} elementsSelectable={false} nodesFocusable={false} edgesFocusable={false}
          ariaLabelConfig={ARIA_LABELS} proOptions={{ hideAttribution: true }}>
          <Background />
          <Controls showInteractive={false} />
          <RefitOnNewNodes idsKey={idsKey} />
        </ReactFlow>
      </ReactFlowProvider>
    </div>
  );
}

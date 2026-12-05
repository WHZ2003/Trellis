import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background, ControlButton, Controls, MarkerType, ReactFlow, ReactFlowProvider, Handle, Position, useReactFlow,
  type Edge, type Node, type NodeChangeset, type NodeProps, type OnNodeDrag, type XYPosition,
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
  /**
   * Where the user dropped the nodes they dragged (flow coordinates of the card's top-left corner), by id; kept by the
   * parent so it survives refreshes. Every other node is where the layout puts it.
   */
  moved?: ReadonlyMap<string, XYPosition>;
  /** A dragged node was dropped at `position`. */
  onMove?(id: string, position: XYPosition): void;
  /** The re-layout control: forget the moved positions, so every node goes back to the layout. */
  onResetLayout?(): void;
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
const NO_POSITIONS: ReadonlyMap<string, XYPosition> = new Map();
const noop = (): void => {};
/** A press that moves the pointer less than this many px is a click (it selects the node), not a drag. */
const DRAG_THRESHOLD = 3;
/**
 * React Flow turns pointer events off on nodes that are neither selectable nor draggable, so a real mouse click would
 * fall through to the pane. Our cards take their own clicks (select, collapse) whatever React Flow decides, so they
 * keep them; `node.style` is applied after React Flow's own style.
 */
const CARD_STYLE = { pointerEvents: 'all' } as const;

/**
 * Fits the view again when `fitKey` changes: the set of nodes on screen changed (a plan's pending cards appear, nodes
 * are added or collapsed away) or the user asked for the layout back. A refresh that keeps the same nodes keeps the
 * user's pan and zoom. The first fit is React Flow's own (`fitView` on mount).
 */
function Refit({ fitKey }: { fitKey: string }) {
  const { fitView } = useReactFlow();
  const shown = useRef(fitKey);
  useEffect(() => {
    if (shown.current === fitKey) return;
    shown.current = fitKey;
    void fitView();
  }, [fitKey, fitView]);
  return null;
}

/** The re-layout control's icon: a small tree, a card above two others. */
function RelayoutIcon() {
  return (
    <svg viewBox="0 0 12 12" aria-hidden="true">
      <rect x="4.5" y="0" width="3" height="3" /><rect x="5.5" y="3" width="1" height="2.5" /><rect x="1.5" y="5.5" width="9" height="1" />
      <rect x="1.5" y="6.5" width="1" height="2.5" /><rect x="9.5" y="6.5" width="1" height="2.5" />
      <rect x="0.5" y="9" width="3" height="3" /><rect x="8.5" y="9" width="3" height="3" />
    </svg>
  );
}

/**
 * The task graph: layered layout of the nodes with vendor-coloured cards. Fits the view on mount and whenever nodes
 * appear or disappear; refreshes that keep the same nodes keep pan and zoom. Cards can be dragged: a dropped card stays
 * where it was dropped (the parent keeps that in `moved`) until the re-layout control puts every card back.
 */
export function GraphPane(props: GraphPaneProps) {
  const { selectedId, collapsed = NO_COLLAPSED, onToggleCollapse = noop, moved = NO_POSITIONS, onMove = noop, onResetLayout = noop } = props;
  // Pending cards are drawn from a plan that does not exist yet: there is nothing behind them to select.
  const pendingIds = useMemo(() => new Set((props.pendingNodes ?? []).map((n) => n.id)), [props.pendingNodes]);
  const { onSelect: onSelectNode } = props;
  const onSelect = useCallback((id: string): void => { if (!pendingIds.has(id)) onSelectNode(id); }, [pendingIds, onSelectNode]);
  // The layout is computed once per snapshot, not on every pointer move of a drag.
  const laid = useMemo(() => {
    const all = props.pendingNodes ? [...props.nodes, ...props.pendingNodes] : props.nodes;
    const allEdges = props.pendingEdges ? [...props.edges, ...props.pendingEdges] : props.edges;
    return { all, ...layoutGraph(all, allEdges, collapsed) };
  }, [props.nodes, props.edges, props.pendingNodes, props.pendingEdges, collapsed]);

  // Where the cards being dragged are now; handed to the parent (`onMove`) only when they are dropped. Moves are taken
  // only between drag start and drop: React Flow's edge auto-pan can report one more move after a card is dropped
  // (it awaits the pan), and that move would otherwise hide the dropped position for good.
  const [dragging, setDragging] = useState<ReadonlyMap<string, XYPosition>>(NO_POSITIONS);
  const inDrag = useRef(false);
  const onNodeDragStart = useCallback((): void => { inDrag.current = true; }, []);
  const onNodesChange = useCallback((changes: NodeChangeset<CardNode>): void => {
    if (!inDrag.current) return;
    const moves = changes.getByType('position').filter((c) => c.dragging === true && c.position !== undefined);
    if (moves.length === 0) return;
    setDragging((prev) => {
      const next = new Map(prev);
      for (const c of moves) next.set(c.id, c.position!);
      return next;
    });
  }, []);
  const onNodeDragStop = useCallback<OnNodeDrag<CardNode>>((_e, _node, dropped) => {
    inDrag.current = false;
    for (const n of dropped) onMove(n.id, n.position);
    setDragging(NO_POSITIONS);
  }, [onMove]);
  const [resets, setResets] = useState(0);
  const onRelayout = useCallback((): void => { onResetLayout(); setResets((r) => r + 1); }, [onResetLayout]);

  const { nodes, edges } = useMemo(() => {
    const byId = new Map(laid.all.map((n) => [n.id, n]));
    const parents = new Set(laid.all.filter((n) => !n.superseded).map((n) => n.parentId));
    const flowNodes: CardNode[] = laid.nodes.map((p) => ({
      id: p.id, type: 'card', position: dragging.get(p.id) ?? moved.get(p.id) ?? { x: p.x, y: p.y },
      width: NODE_WIDTH, height: NODE_HEIGHT, style: CARD_STYLE,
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
  }, [laid, dragging, moved, collapsed, selectedId, onSelect, onToggleCollapse]);

  // Node ids never contain a newline (UUIDs, `plan:<key>`), so this join is unambiguous.
  const idsKey = useMemo(() => laid.nodes.map((n) => n.id).sort().join('\n'), [laid]);
  if (nodes.length === 0) return <p className="muted placeholder">{S.taskView.graphPlaceholder}</p>;
  return (
    <div className="graph-flow" role="region" aria-label={S.node.graphLabel}>
      <ReactFlowProvider>
        <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView minZoom={0.2} maxZoom={1.5}
          onNodesChange={onNodesChange} onNodeDragStart={onNodeDragStart} onNodeDragStop={onNodeDragStop} nodeDragThreshold={DRAG_THRESHOLD}
          nodesConnectable={false} elementsSelectable={false} nodesFocusable={false} edgesFocusable={false}
          ariaLabelConfig={ARIA_LABELS} proOptions={{ hideAttribution: true }}>
          <Background />
          <Controls showInteractive={false}>
            <ControlButton onClick={onRelayout} disabled={moved.size === 0}
              title={S.node.controls.relayout} aria-label={S.node.controls.relayout}>
              <RelayoutIcon />
            </ControlButton>
          </Controls>
          <Refit fitKey={`${idsKey}\n#${resets}`} />
        </ReactFlow>
      </ReactFlowProvider>
    </div>
  );
}

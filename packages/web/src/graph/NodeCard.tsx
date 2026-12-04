import type { CSSProperties } from 'react';
import type { NodeView } from '@trellis/api';
import { S } from '../strings';

export interface NodeCardProps {
  node: NodeView;
  hasChildren: boolean;
  collapsed: boolean;
  selected: boolean;
  onSelect(id: string): void;
  onToggle(id: string): void;
}

/** One task node: vendor-coloured left border, status dot and label, badges. Pure markup; React Flow handles are added by the graph. */
export function NodeCard({ node, hasChildren, collapsed, selected, onSelect, onToggle }: NodeCardProps) {
  const label = S.node.status[node.status];
  const cls = ['node-card', `status-${node.status}`];
  if (selected) cls.push('is-selected');
  if (node.status === 'pending') cls.push('is-pending');
  if (node.status === 'needs_attention') cls.push('is-attention');
  if (node.kind === 'review') cls.push('is-review');
  const style = { '--vendor': `var(--vendor-${node.vendor})` } as CSSProperties;
  return (
    <div className={cls.join(' ')} style={style}>
      <button type="button" className="node-main" aria-pressed={selected} aria-label={S.node.aria(node.title, label)}
        onClick={() => onSelect(node.id)}>
        <span className="node-title">{node.title}</span>
        <span className="node-status"><span className="status-dot" aria-hidden="true" />{label}</span>
        <span className="node-badges">
          <span className="node-cost">{S.node.cost(node.costUsd)}</span>
          {node.version > 1 && <span className="node-badge">{S.node.version(node.version)}</span>}
          {node.stale && <span className="node-badge node-badge-warn">{S.node.stale}</span>}
          {node.kind === 'review' && <span className="node-badge">{S.node.review}</span>}
          {node.lost && <span className="node-badge node-badge-warn">{S.node.lost}</span>}
          {node.overlaps.length > 0 && <span className="node-badge node-badge-warn">{S.node.overlap(node.overlaps)}</span>}
          {node.hasOpenRequest && <span className="node-badge node-badge-warn">{S.node.openRequest}</span>}
        </span>
      </button>
      {hasChildren && (
        <button type="button" className="node-toggle" aria-label={collapsed ? S.node.expand : S.node.collapse}
          aria-expanded={!collapsed} onClick={() => onToggle(node.id)}>
          {collapsed ? '+' : '−'}
        </button>
      )}
    </div>
  );
}

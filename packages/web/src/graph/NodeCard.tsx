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

/** A badge on the card; too long for it, the text ends in an ellipsis and the tooltip has it whole. */
function Badge({ text, warn = false }: { text: string; warn?: boolean }) {
  return <span className={warn ? 'node-badge node-badge-warn' : 'node-badge'} title={text}>{text}</span>;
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
          {node.version > 1 && <Badge text={S.node.version(node.version)} />}
          {node.stale && <Badge text={S.node.stale} warn />}
          {node.kind === 'review' && <Badge text={S.node.review} />}
          {node.mayDelegate && <Badge text={S.node.mayDelegate} />}
          {node.lost && <Badge text={S.node.lost} warn />}
          {node.overlaps.length > 0 && <Badge text={S.node.overlap(node.overlaps)} warn />}
          {node.hasOpenRequest && <Badge text={S.node.openRequest} warn />}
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

import type { AgentAdapter, Vendor } from '../core/types.js';
import { claudeAdapter } from './claude/index.js';
import { codexAdapter } from './codex/index.js';

export function getAdapter(vendor: Vendor): AgentAdapter {
  switch (vendor) {
    case 'claude': return claudeAdapter;
    case 'codex': return codexAdapter;
    default: throw new Error(`Unknown vendor: ${String(vendor)}`);
  }
}

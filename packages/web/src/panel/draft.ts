import type { NodeView, RerunEdits } from '@trellis/api';

/** What the node header's pickers hold. It is applied by a rerun (or "keep results"), not live. */
export interface Draft { role: string; vendor: NodeView['vendor']; model: string | null; effort: string | null }

export const draftOf = (n: NodeView): Draft => ({ role: n.role, vendor: n.vendor, model: n.model, effort: n.effort });

/** The fields of the draft that differ from the node; `null` means the default. Fields that did not change are absent. */
export interface DraftChanges { role?: string; vendor?: 'claude' | 'codex'; model?: string | null; effort?: string | null }

export function draftChanges(n: NodeView, d: Draft): DraftChanges {
  const out: DraftChanges = {};
  if (d.role.trim() !== '' && d.role !== n.role) out.role = d.role.trim();
  if (d.vendor !== n.vendor && d.vendor !== 'fake') out.vendor = d.vendor;
  // A CLI switch always sends model and effort as the pickers show them: left out, the kernel would fill in the new CLI's task defaults.
  if (out.vendor !== undefined || d.model !== n.model) out.model = d.model;
  if (out.vendor !== undefined || d.effort !== n.effort) out.effort = d.effort;
  return out;
}

export const hasChanges = (c: DraftChanges): boolean => Object.keys(c).length > 0;
export const rerunEdits = (c: DraftChanges): RerunEdits => ({ ...c });

import type { NodeRecord } from '../core/types.js';
import type { GateResult } from '../gate/doneGate.js';

export const SUMMARY_MAX_CHARS = 6000;
export const FILES_MAX = 50;

export interface ChildReport {
  nodeId: string; key: string; title: string; status: 'done' | 'failed' | 'canceled';
  summary: string; changedFiles: string[]; gate: GateResult | null; error?: string;
}

/** Builds the bounded report the parent receives about a finished child. */
export function buildChildReport(input: {
  node: NodeRecord; finalText?: string; changedFiles: string[]; gate: GateResult | null; error?: string;
  status: ChildReport['status'];
}): ChildReport {
  const text = (input.finalText ?? '').trim();
  let summary = text === '' ? '(no summary was produced)' : text;
  if (summary.length > SUMMARY_MAX_CHARS) summary = `${summary.slice(0, SUMMARY_MAX_CHARS)}\n[truncated]`;
  const files = input.changedFiles.length > FILES_MAX
    ? [...input.changedFiles.slice(0, FILES_MAX), `… and ${input.changedFiles.length - FILES_MAX} more`]
    : [...input.changedFiles];
  const report: ChildReport = {
    nodeId: input.node.id, key: input.node.key ?? input.node.id, title: input.node.title, status: input.status,
    summary, changedFiles: files, gate: input.gate,
  };
  if (input.error !== undefined) report.error = input.error;
  return report;
}

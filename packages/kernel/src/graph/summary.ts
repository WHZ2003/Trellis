import type { NodeRecord } from '../core/types.js';
import type { GateResult } from '../gate/doneGate.js';

export const SUMMARY_MAX_CHARS = 6000;
export const FILES_MAX = 50;

/** `skippedArtefacts`: build artefacts (their roots) the kernel did not commit; present only when there are some. */
export interface ChildReport {
  nodeId: string; key: string; title: string; status: 'done' | 'failed' | 'canceled';
  summary: string; changedFiles: string[]; gate: GateResult | null; error?: string; skippedArtefacts?: string[];
}

/** At most FILES_MAX entries, then one "… and N more" entry. */
export function cappedList(list: string[]): string[] {
  return list.length > FILES_MAX ? [...list.slice(0, FILES_MAX), `… and ${list.length - FILES_MAX} more`] : [...list];
}

/** Builds the bounded report the parent receives about a finished child. */
export function buildChildReport(input: {
  node: NodeRecord; finalText?: string; changedFiles: string[]; gate: GateResult | null; error?: string;
  status: ChildReport['status']; skippedArtefacts?: string[];
}): ChildReport {
  const text = (input.finalText ?? '').trim();
  let summary = text === '' ? '(no summary was produced)' : text;
  if (summary.length > SUMMARY_MAX_CHARS) summary = `${summary.slice(0, SUMMARY_MAX_CHARS)}\n[truncated]`;
  const report: ChildReport = {
    nodeId: input.node.id, key: input.node.key ?? input.node.id, title: input.node.title, status: input.status,
    summary, changedFiles: cappedList(input.changedFiles), gate: input.gate,
  };
  if (input.error !== undefined) report.error = input.error;
  if (input.skippedArtefacts?.length) report.skippedArtefacts = cappedList(input.skippedArtefacts);
  return report;
}

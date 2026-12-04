import type { NodeRecord } from '../core/types.js';
import type { GateResult } from '../gate/doneGate.js';

export const SUMMARY_MAX_CHARS = 6000;
export const FILES_MAX = 50;

/**
 * `skippedArtefacts`: build artefacts (their roots) the kernel did not commit; present only when there are some.
 * `review`: one line on the cross-vendor review of the work (§10), e.g. "Review: passed (another vendor, 2 rounds)";
 * absent when the work was not reviewed on purpose (review off, a read-only node). `checkFailed`: the evidence of the
 * check that failed last when the fix attempts ran out, when the gate does not show it (§7.3): the permission and
 * ownership check's (a review's is in `review`).
 */
export interface ChildReport {
  nodeId: string; key: string; title: string; status: 'done' | 'failed' | 'canceled';
  summary: string; changedFiles: string[]; gate: GateResult | null; error?: string; skippedArtefacts?: string[];
  review?: string; checkFailed?: string;
}

/**
 * How a node's review went, as the node runner reports it (`NodeReview`); `flag`: its problems were still there when the
 * fix attempts ran out (`note`: the reviewer's last evidence).
 */
export interface ReviewOutcomeLine { outcome: 'pass' | 'flag' | 'error' | 'skipped'; rounds: number; note?: string }

/** The report lines of a node that failed because its fix attempts ran out: the review line or the failed check's evidence. */
export function failureLines(f: { check: 'commands' | 'policy' | 'review'; evidence: string; reviewRounds?: number } | undefined,
  sameVendor: boolean): { review?: string; checkFailed?: string } {
  if (!f || f.check === 'commands') return {}; // the gate's own evidence is in the report already
  if (f.check === 'review') {
    const review = reviewLine({ outcome: 'flag', rounds: f.reviewRounds ?? 0, note: f.evidence }, sameVendor);
    return review === undefined ? {} : { review };
  }
  return { checkFailed: f.evidence };
}

const rounds = (n: number): string => `${n} round${n === 1 ? '' : 's'}`;

/**
 * The report's review line: who reviewed (`sameVendor`: the reviewer's vendor is the author's) and how it ended; undefined
 * when the work was not reviewed on purpose. A flag is the review whose problems were not fixed in time, with the
 * reviewer's evidence.
 */
export function reviewLine(r: ReviewOutcomeLine | undefined, sameVendor: boolean): string | undefined {
  if (!r) return undefined;
  const who = sameVendor ? 'same vendor' : 'another vendor';
  switch (r.outcome) {
    case 'skipped': return undefined;
    case 'pass': return `Review: passed (${who}, ${rounds(r.rounds)})`;
    case 'error': return `Review: not completed (${r.note ?? 'unknown error'}); the work was not reviewed`;
    case 'flag': return `Review: problems found (${who}, ${rounds(r.rounds)}) were not fixed within the fix attempts. The reviewer's last findings:\n${r.note ?? ''}`;
  }
}

/** At most FILES_MAX entries, then one "… and N more" entry. */
export function cappedList(list: string[]): string[] {
  return list.length > FILES_MAX ? [...list.slice(0, FILES_MAX), `… and ${list.length - FILES_MAX} more`] : [...list];
}

/** Builds the bounded report the parent receives about a finished child. */
export function buildChildReport(input: {
  node: NodeRecord; finalText?: string; changedFiles: string[]; gate: GateResult | null; error?: string;
  status: ChildReport['status']; skippedArtefacts?: string[]; review?: string; checkFailed?: string;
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
  if (input.review !== undefined) report.review = input.review;
  if (input.checkFailed !== undefined) report.checkFailed = input.checkFailed;
  return report;
}

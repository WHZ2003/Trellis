export type { ReviewFinding } from '../core/types.js';
import type { ReviewFinding } from '../core/types.js';

/** `flag`: at least one red flag the kernel confirmed; `pass`: none; `error`: the reviewer gave no verdict. */
export type ReviewOutcome = 'pass' | 'flag' | 'error';

/** One review round of one version of a node (D12): who wrote the work, who reviewed it, and what the kernel verified. */
export interface ReviewRecord {
  id: string; taskId: string; reviewedNodeId: string; reviewNodeId: string; round: number;
  authorVendor: string; authorModel: string | null; reviewerVendor: string; reviewerModel: string | null; commit: string;
  outcome: ReviewOutcome; findings: ReviewFinding[]; addedFiles: string[]; error: string | null; createdAt: string;
}

/**
 * Review figures of one (author, reviewer) model pair; `author` and `reviewer` read `<vendor>:<model>` (`default` when
 * no model was set), e.g. "claude:claude-opus-5-5". `firstRounds`: first-round reviews that gave a verdict; `flagged`: of
 * those, the ones with a confirmed red flag; `disagreementRate` = flagged / firstRounds (null without first rounds);
 * `reds`: confirmed red flags in all rounds; `userTrue` / `userFalse`: the user's marks on them.
 */
export interface ReviewPairStats {
  author: string; reviewer: string; firstRounds: number; flagged: number;
  disagreementRate: number | null; reds: number; userTrue: number; userFalse: number;
}

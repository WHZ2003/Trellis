import crypto from 'node:crypto';
import type { Db } from '../store/db.js';
import { emitStoreChange } from '../store/changes.js';
import type { ReviewFinding, ReviewOutcome, ReviewPairStats, ReviewRecord } from './types.js';

/** A user verdict that cannot be set: no such review or finding, or the finding is not a confirmed red flag. */
export class ReviewVerdictError extends Error {}

interface Row {
  id: string; task_id: string; reviewed_node: string; review_node: string; round: number; author_vendor: string; author_model: string | null;
  reviewer_vendor: string; reviewer_model: string | null; commit_sha: string; outcome: ReviewOutcome; findings_json: string;
  added_files_json: string; error: string | null; created_at: string;
}

const toReview = (r: Row): ReviewRecord => ({
  id: r.id, taskId: r.task_id, reviewedNodeId: r.reviewed_node, reviewNodeId: r.review_node, round: r.round,
  authorVendor: r.author_vendor, authorModel: r.author_model, reviewerVendor: r.reviewer_vendor, reviewerModel: r.reviewer_model,
  commit: r.commit_sha, outcome: r.outcome, findings: JSON.parse(r.findings_json) as ReviewFinding[],
  addedFiles: JSON.parse(r.added_files_json) as string[], error: r.error, createdAt: r.created_at,
});

/** One review round by its id. */
export const getReview = (db: Db, id: string): ReviewRecord | undefined => {
  const r = db.prepare('SELECT * FROM reviews WHERE id = ?').get(id) as Row | undefined;
  return r ? toReview(r) : undefined;
};

const changed = (db: Db, r: ReviewRecord): void => emitStoreChange(db, { taskId: r.taskId, nodeId: r.reviewedNodeId, kind: 'node' });

export function insertReview(db: Db, r: Omit<ReviewRecord, 'id' | 'createdAt'>): ReviewRecord {
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO reviews (id, task_id, reviewed_node, review_node, round, author_vendor, author_model, reviewer_vendor,
      reviewer_model, commit_sha, outcome, findings_json, added_files_json, error, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, r.taskId, r.reviewedNodeId, r.reviewNodeId, r.round, r.authorVendor, r.authorModel, r.reviewerVendor, r.reviewerModel,
      r.commit, r.outcome, JSON.stringify(r.findings), JSON.stringify(r.addedFiles), r.error, new Date().toISOString());
  const rec = getReview(db, id)!;
  changed(db, rec);
  return rec;
}

/** Review rows of a task and/or of one reviewed node, oldest first. */
export function listReviews(db: Db, f: { taskId?: string; reviewedNodeId?: string }): ReviewRecord[] {
  const where: string[] = [];
  const args: string[] = [];
  if (f.taskId !== undefined) { where.push('task_id = ?'); args.push(f.taskId); }
  if (f.reviewedNodeId !== undefined) { where.push('reviewed_node = ?'); args.push(f.reviewedNodeId); }
  const sql = `SELECT * FROM reviews${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, rowid`;
  return (db.prepare(sql).all(...args) as Row[]).map(toReview);
}

/** True when the last review of the node was done on the vendor that wrote its work (a single-vendor task). */
export function reviewedBySameVendor(db: Db, reviewedNodeId: string): boolean {
  const r = db.prepare('SELECT author_vendor, reviewer_vendor FROM reviews WHERE reviewed_node = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(reviewedNodeId) as { author_vendor: string; reviewer_vendor: string } | undefined;
  return r !== undefined && r.author_vendor === r.reviewer_vendor;
}

/** The user marks a confirmed red flag (finding `index` of review `reviewId`) as true or a false alarm, or clears the mark. */
export function setFindingVerdict(db: Db, reviewId: string, index: number, v: 'true' | 'false' | null): ReviewRecord {
  const rec = getReview(db, reviewId);
  if (!rec) throw new ReviewVerdictError(`there is no review ${reviewId}`);
  const f = Number.isInteger(index) && index >= 0 ? rec.findings[index] : undefined;
  if (!f) throw new ReviewVerdictError(`review ${reviewId} has no finding ${index}`);
  if (f.severity !== 'red' || f.confirmed !== true) throw new ReviewVerdictError('only a confirmed red flag can be marked true or false');
  const findings = rec.findings.map((x, i) => (i === index ? { ...x, userVerdict: v } : x));
  db.prepare('UPDATE reviews SET findings_json = ? WHERE id = ?').run(JSON.stringify(findings), reviewId);
  const out = getReview(db, reviewId)!;
  changed(db, out);
  return out;
}

const modelOf = (vendor: string, model: string | null): string => `${vendor}:${model ?? 'default'}`;

/**
 * Review figures per (author, reviewer) model pair, sorted by author then reviewer. A first round that ended in an error
 * reviewed nothing, so it is not counted as a first round.
 */
export function reviewStats(db: Db, f: { taskId?: string }): ReviewPairStats[] {
  const pairs = new Map<string, ReviewPairStats>();
  for (const r of listReviews(db, f.taskId === undefined ? {} : { taskId: f.taskId })) {
    const author = modelOf(r.authorVendor, r.authorModel);
    const reviewer = modelOf(r.reviewerVendor, r.reviewerModel);
    const key = JSON.stringify([author, reviewer]);
    let p = pairs.get(key);
    if (!p) {
      p = { author, reviewer, firstRounds: 0, flagged: 0, disagreementRate: null, reds: 0, userTrue: 0, userFalse: 0 };
      pairs.set(key, p);
    }
    if (r.round === 1 && r.outcome !== 'error') {
      p.firstRounds++;
      if (r.outcome === 'flag') p.flagged++;
    }
    for (const x of r.findings) {
      if (x.severity !== 'red' || x.confirmed !== true) continue;
      p.reds++;
      if (x.userVerdict === 'true') p.userTrue++;
      else if (x.userVerdict === 'false') p.userFalse++;
    }
  }
  const out = [...pairs.values()].map((p) => ({ ...p, disagreementRate: p.firstRounds === 0 ? null : p.flagged / p.firstRounds }));
  return out.sort((a, b) => (a.author === b.author ? cmp(a.reviewer, b.reviewer) : cmp(a.author, b.author)));
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

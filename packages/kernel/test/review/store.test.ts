import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { ReviewFinding } from '../../src/core/types.js';
import { insertReview, listReviews, reviewStats, setFindingVerdict } from '../../src/review/store.js';
import type { ReviewOutcome, ReviewRecord } from '../../src/review/types.js';
import { openDb, type Db } from '../../src/store/db.js';
import { createNode, createTask, getNode } from '../../src/store/repo.js';

let tmp: string;
let db: Db;
let taskId: string;
beforeEach(() => {
  tmp = path.join(os.tmpdir(), `review store ${crypto.randomUUID()}`);
  fs.mkdirSync(tmp, { recursive: true });
  db = openDb(path.join(tmp, 'trellis.db'));
  taskId = createTask(db, { title: 'T', description: 'd', repoPath: 'D:/repo', mode: 'graph' }).id;
});
afterEach(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const red = (o: Partial<ReviewFinding> = {}): ReviewFinding => ({ title: 'Bug', detail: 'd', severity: 'red', command: 'npm test', confirmed: true, output: 'FAIL', ...o });
const comment = (o: Partial<ReviewFinding> = {}): ReviewFinding => ({ title: 'Nit', detail: 'd', severity: 'comment', ...o });
function row(o: Partial<Omit<ReviewRecord, 'id' | 'createdAt'>> & { outcome: ReviewOutcome }): ReviewRecord {
  return insertReview(db, {
    taskId, reviewedNodeId: 'w1', reviewNodeId: 'r1', round: 1, authorVendor: 'claude', authorModel: 'claude-opus-5-5',
    reviewerVendor: 'codex', reviewerModel: null, commit: 'abc', findings: [], addedFiles: [], error: null, ...o,
  });
}

describe('review store', () => {
  test('nodes have a kind: work by default, review when created as one', () => {
    const w = createNode(db, { taskId, parentId: null, role: 'general-engineer', vendor: 'claude', model: null, brief: 'b', cwd: tmp });
    const r = createNode(db, { taskId, parentId: w.id, role: 'reviewer', vendor: 'codex', model: null, brief: 'b', cwd: tmp, kind: 'review' });
    expect(getNode(db, w.id)!.kind).toBe('work');
    expect(getNode(db, r.id)!.kind).toBe('review');
  });

  test('a review row round-trips and lists by task and by reviewed node, oldest first', () => {
    const a = row({ outcome: 'flag', findings: [red(), comment({ downgraded: 'no command' })], addedFiles: ['test/a.test.ts'] });
    const b = row({ outcome: 'error', round: 2, error: 'no verdict', reviewedNodeId: 'w2' });
    expect(a).toMatchObject({ taskId, reviewedNodeId: 'w1', reviewNodeId: 'r1', round: 1, authorVendor: 'claude', authorModel: 'claude-opus-5-5',
      reviewerVendor: 'codex', reviewerModel: null, commit: 'abc', outcome: 'flag', addedFiles: ['test/a.test.ts'], error: null });
    expect(a.id).toMatch(/[0-9a-f-]{36}/);
    expect(a.findings).toEqual([red(), comment({ downgraded: 'no command' })]);
    expect(listReviews(db, { taskId }).map((r) => r.id)).toEqual([a.id, b.id]);
    expect(listReviews(db, { reviewedNodeId: 'w2' }).map((r) => r.id)).toEqual([b.id]);
    expect(listReviews(db, { taskId: 'other' })).toEqual([]);
    expect(listReviews(db, { taskId, reviewedNodeId: 'w1' })[0]).toEqual(a);
  });

  test('a user verdict can be set and cleared only on a confirmed red flag', () => {
    const r = row({ outcome: 'flag', findings: [red(), comment(), red({ confirmed: undefined, severity: 'comment', downgraded: 'passed' })] });
    expect(setFindingVerdict(db, r.id, 0, 'false').findings[0]!.userVerdict).toBe('false');
    expect(listReviews(db, { taskId })[0]!.findings[0]!.userVerdict).toBe('false');
    expect(setFindingVerdict(db, r.id, 0, null).findings[0]!.userVerdict).toBeNull();
    expect(() => setFindingVerdict(db, r.id, 1, 'true')).toThrow(/confirmed red/);
    expect(() => setFindingVerdict(db, r.id, 2, 'true')).toThrow(/confirmed red/);
    expect(() => setFindingVerdict(db, r.id, 9, 'true')).toThrow(/no finding/);
    expect(() => setFindingVerdict(db, 'nope', 0, 'true')).toThrow(/no review/);
  });

  test('review rows record the pair; reviewStats counts first rounds, flags and user verdicts per pair', () => {
    const f1 = row({ outcome: 'flag', findings: [red(), red(), comment()] });
    row({ outcome: 'pass', round: 2 });
    row({ outcome: 'pass', reviewedNodeId: 'w2' });
    row({ outcome: 'error', reviewedNodeId: 'w3', error: 'no verdict' }); // an error reviewed nothing: not a first round
    const f2 = row({ outcome: 'flag', reviewedNodeId: 'w4', round: 2, findings: [red()] }); // a flag in a later round
    row({ outcome: 'pass', reviewedNodeId: 'w5', authorVendor: 'codex', authorModel: 'gpt-5.5', reviewerVendor: 'claude', reviewerModel: 'claude-opus-5-5' });
    setFindingVerdict(db, f1.id, 0, 'true');
    setFindingVerdict(db, f1.id, 1, 'false');
    setFindingVerdict(db, f2.id, 0, 'true');
    expect(reviewStats(db, { taskId })).toEqual([
      { author: 'claude:claude-opus-5-5', reviewer: 'codex:default', firstRounds: 2, flagged: 1, disagreementRate: 0.5, reds: 3, userTrue: 2, userFalse: 1 },
      { author: 'codex:gpt-5.5', reviewer: 'claude:claude-opus-5-5', firstRounds: 1, flagged: 0, disagreementRate: 0, reds: 0, userTrue: 0, userFalse: 0 },
    ]);
    expect(reviewStats(db, { taskId: 'other' })).toEqual([]);
    expect(reviewStats(db, {})).toHaveLength(2);
  });

  test('a pair with only error or later rounds has no disagreement rate', () => {
    row({ outcome: 'error', error: 'x' });
    expect(reviewStats(db, { taskId })).toEqual([
      { author: 'claude:claude-opus-5-5', reviewer: 'codex:default', firstRounds: 0, flagged: 0, disagreementRate: null, reds: 0, userTrue: 0, userFalse: 0 },
    ]);
  });
});

import crypto from 'node:crypto';
import type { Db } from '../store/db.js';

export interface AskRecord {
  id: string; taskId: string; fromNode: string; toNode: string | null; question: string;
  answer: string | null; status: 'open' | 'answered' | 'refused' | 'failed'; reason: string | null; match: string | null;
  decisionId: string | null; costUsd: number | null; createdAt: string; answeredAt: string | null;
}

interface Row {
  id: string; task_id: string; from_node: string; to_node: string | null; question: string; answer: string | null; status: AskRecord['status'];
  reason: string | null; match: string | null; decision_id: string | null; cost_usd: number | null; created_at: string; answered_at: string | null;
}
const toAsk = (r: Row): AskRecord => ({
  id: r.id, taskId: r.task_id, fromNode: r.from_node, toNode: r.to_node, question: r.question, answer: r.answer, status: r.status,
  reason: r.reason, match: r.match, decisionId: r.decision_id, costUsd: r.cost_usd, createdAt: r.created_at, answeredAt: r.answered_at,
});

const get = (db: Db, id: string): AskRecord => toAsk(db.prepare('SELECT * FROM channel_asks WHERE id = ?').get(id) as Row);

export function insertAsk(db: Db, a: Pick<AskRecord, 'taskId' | 'fromNode' | 'question'>): AskRecord {
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO channel_asks (id, task_id, from_node, question, status, created_at) VALUES (?, ?, ?, ?, 'open', ?)`)
    .run(id, a.taskId, a.fromNode, a.question, new Date().toISOString());
  return get(db, id);
}

const COLUMNS: Record<string, string> = {
  toNode: 'to_node', answer: 'answer', status: 'status', reason: 'reason', match: 'match', decisionId: 'decision_id',
  costUsd: 'cost_usd', answeredAt: 'answered_at',
};

export function finishAsk(db: Db, id: string, p: Partial<Omit<AskRecord, 'id' | 'taskId' | 'fromNode' | 'question' | 'createdAt'>>): AskRecord {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [k, col] of Object.entries(COLUMNS)) {
    const v = (p as Record<string, unknown>)[k];
    if (v === undefined) continue;
    sets.push(`${col} = ?`);
    values.push(v);
  }
  if (sets.length > 0) db.prepare(`UPDATE channel_asks SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  return get(db, id);
}

/** The task's asks, oldest first. */
export function listAsks(db: Db, taskId: string): AskRecord[] {
  return (db.prepare('SELECT * FROM channel_asks WHERE task_id = ? ORDER BY created_at, rowid').all(taskId) as Row[]).map(toAsk);
}

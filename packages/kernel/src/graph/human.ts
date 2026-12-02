import type { Db } from '../store/db.js';
import { recordMetric } from '../store/repo.js';
import { HEADLESS_ANSWER } from './prompts.js';

export type ApprovalKind = 'plan' | 'node_add' | 'rerun' | 'replan' | 'final_merge';

/** Where approvals and node questions go: a person (Plan 3 UI) or the headless stand-in. */
export interface HumanChannel {
  readonly headless: boolean;
  ask(nodeId: string, question: string, signal: AbortSignal): Promise<string>;
  approve(kind: ApprovalKind, detail: string): Promise<boolean>;
}

/** No human present: every question gets the fixed answer and every approval is granted. */
export function headlessHuman(): HumanChannel {
  return {
    headless: true,
    ask: async () => HEADLESS_ANSWER,
    approve: async () => true,
  };
}

/** Asks for an approval; a headless channel's automatic yes is recorded as an `auto_approval` metric. */
export async function requestApproval(
  db: Db, taskId: string, human: HumanChannel, kind: ApprovalKind, detail: string,
): Promise<boolean> {
  const approved = await human.approve(kind, detail);
  if (human.headless) recordMetric(db, { taskId, kind: 'auto_approval', detail: { kind } });
  return approved;
}

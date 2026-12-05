import type { McpEndpoint, NodeRecord, Vendor } from '../core/types.js';
import type { TurnExecutor } from '../graph/nodeRunner.js';
import type { WaitGraph } from '../graph/waits.js';
import { effortProblem } from '../models/catalog.js';
import { getRole, listRoutes, noticeDroppedEffort, roleOrDefault } from '../roles/store.js';
import { ORCHESTRATOR_ROLE, REVIEWER_ROLE, type Role } from '../roles/types.js';
import type { ModelCatalog } from '../server/apiTypes.js';
import type { Db } from '../store/db.js';
import type { ReviewHost } from './runner.js';

/** What the task's vendors, models and efforts decide for who reviews. */
export interface TaskVendors {
  vendors: readonly Vendor[]; masterVendor: Vendor; models: Partial<Record<Vendor, string>>; efforts: Partial<Record<Vendor, string>>;
  /** What an inherited effort is judged by: one the reviewer's model does not support is dropped (Ruling 6). */
  catalog: ModelCatalog;
}

/**
 * Whether `node`'s done gate ends with a review (§10): the run reviews, the node writes code (it is not read-only, nor a
 * review node itself) and its role asks for review (a deleted role reviews like general-engineer).
 */
export function reviewOn(db: Db, runReviews: boolean, node: NodeRecord): boolean {
  return runReviews && !node.readOnly && node.kind !== 'review' && roleOrDefault(db, node.role).role.review.enabled;
}

/**
 * Who reviews `w` (§10, D11). The vendor: for `other`, the first of the task's vendors that is not w's, else w's own (a
 * second session); a named vendor the task does not use falls back the same way, noticed once per role. The model and
 * the effort each: the review role's route when it points to that vendor, else the task's default for the vendor, else
 * null; an effort the model does not support is dropped to null, noticed once per role or vendor (`told` keeps what
 * was said, shared with the run's tool handlers). `writablePaths` are w's role's, for the reviewer's prompt.
 */
export function pickReviewer(db: Db, w: NodeRecord, task: TaskVendors, told: Set<string>, notice: (t: string) => void):
  { vendor: Vendor; model: string | null; effort: string | null; role: Role; writablePaths: string[] } {
  const { role: own } = roleOrDefault(db, w.role);
  const wanted = own.review.vendor;
  const fallback = (): Vendor => task.vendors.find((v) => v !== w.vendor) ?? (w.vendor === 'fake' ? task.masterVendor : w.vendor);
  let vendor: Vendor;
  if (wanted === 'other') vendor = fallback();
  else if (task.vendors.includes(wanted)) vendor = wanted;
  else {
    vendor = fallback();
    if (!told.has(own.name)) {
      told.add(own.name);
      notice(`the review vendor of role "${own.name}" is ${wanted}, which this task does not use; its nodes are reviewed on ${vendor} instead`);
    }
  }
  // The review role always exists unless a custom one was deleted meanwhile: then the built-in reviewer reviews.
  const role = (own.review.role === ORCHESTRATOR_ROLE ? undefined : getRole(db, own.review.role)) ?? getRole(db, REVIEWER_ROLE)!;
  const found = listRoutes(db).find((r) => r.role === role.name);
  const route = found?.vendor === vendor ? found : undefined;
  const model = route?.model ?? task.models[vendor] ?? null;
  let effort = route?.effort ?? task.efforts[vendor] ?? null;
  if (effort !== null && effortProblem(task.catalog, vendor, model, effort) !== null) {
    noticeDroppedEffort(told, notice, { effort, from: route?.effort != null ? 'route' : 'task', role: role.name, vendor, model,
      node: `${w.key ?? w.id.slice(0, 8)}-review` });
    effort = null;
  }
  return { vendor, model, effort, role, writablePaths: own.writablePaths };
}

/**
 * What the review runner uses of the run. Review turns go through the run's turn scopes, so a review node's permission
 * prompts end with its turn; its endpoint has the reviewer's tools; it gets the memory core block (from its system
 * prompt file, or in front of a Codex reviewer's first prompt), the memory observer and, for Codex, the approvals path.
 */
export function makeReviewHost(p: { db: Db; taskId: string; exec: TurnExecutor; waits: WaitGraph;
  limits: ReviewHost['limits']; register(id: string): McpEndpoint; unregister(id: string): void; release(id: string): Promise<void>;
  beat(id: string): void; turnExtras: ReviewHost['turnExtras']; pick(w: NodeRecord): ReturnType<typeof pickReviewer>;
  notice(t: string): void }): ReviewHost {
  return {
    db: p.db, taskId: p.taskId, exec: p.exec, waits: p.waits, limits: p.limits,
    register: (id) => {
      p.beat(id); // it declares no owns: only its status lease
      return p.register(id);
    },
    unregister: (id) => { p.unregister(id); },
    release: (id) => p.release(id),
    turnExtras: (r) => p.turnExtras(r),
    reviewerFor: (w) => p.pick(w),
    notice: (t) => p.notice(t),
  };
}

// Types only: the web app imports this file with `import type`, so nothing here may exist at run time.
import type { NodeKind, NodeStatus, Owns, Vendor } from '../core/types.js';
import type { ApprovalKind } from '../graph/human.js';
import type { StoreChangeKind } from '../store/changes.js';
import type { StoredEvent } from '../core/types.js';
import type { MemoryCard, MemoryEntry, MemoryProposal, MemoryRead, Trust } from '../memory/types.js';

export type { AgentEvent, NodeStatus, StoredEvent, Vendor } from '../core/types.js';
export type { ControlReply, RerunEdits, RetuneEdits } from '../graph/control.js';
export type { ApprovalKind } from '../graph/human.js';
export type { GraphMetricsJson } from '../graph/metrics.js';
export type { PlanNodeSpec, PlanSpec } from '../graph/plan.js';
export type { HumanResponse } from '../human/uiChannel.js';
export type { StoreChangeKind } from '../store/changes.js';

export type {
  MemoryEntry, MemoryCard, MemoryProposal, MemoryRead, CardDraft, Trust, EntryType, EntryStatus, Scope,
} from '../memory/types.js';
export type { Role, RoleView, Route, RoleAutonomy, RoleReview } from '../roles/types.js';
export type { EntryAction, ProposalAction, EntryEdit } from '../memory/lifecycle.js';
export type { ReviewRecord, ReviewFinding, ReviewPairStats } from '../review/types.js';

/** What one node read, wrote and was asked to remember. */
export interface NodeMemoryView { reads: (MemoryRead & { title: string; trust: Trust })[]; written: MemoryEntry[]; cards: MemoryCard[] }
/** A proposal with the current content of the entries it concerns. */
export interface ProposalView extends MemoryProposal { entries: MemoryEntry[] }

/**
 * What the page sends to start a task (the same rules as the command line's graph mode). `review`: the cross-vendor
 * review of the nodes that write code (§10); on unless false (the command line's `--no-review`). `maxDepth`: how many
 * levels of nodes the plan may have, 1 to 3 (the command line's `--max-depth`); 1 when left out. `models` and `efforts`:
 * the task's default model and reasoning effort per vendor (each vendor must be in `vendors`), checked against the
 * catalog (`GET /api/models`); left out, the CLI's own default.
 */
export interface NewTaskRequest {
  title?: string; text: string; vendors: Vendor[];
  /** The master's vendor; left out: the 主控 card's route vendor when the task uses it, else claude. */
  masterVendor?: Vendor;
  /** The master's own model and effort (checked against the catalog); they set the master only, not the task's defaults. */
  masterModel?: string; masterEffort?: string;
  models?: Partial<Record<Vendor, string>>; efforts?: Partial<Record<Vendor, string>>;
  autonomy?: 'edits' | 'full'; maxParallel?: number; gateFixMax?: number;
  review?: boolean; maxDepth?: number;
}

/** One model a CLI offers; `value` is what goes to the CLI, `efforts` the reasoning efforts it supports. */
export interface ModelOption { value: string; label: string; efforts: string[]; defaultEffort: string | null }
export interface VendorModels {
  models: ModelOption[];
  /** The efforts available when no model is chosen (the "default" model). */
  efforts: string[];
  source: 'builtin' | 'cli' | 'fallback';
}
export type ModelCatalog = Record<Vendor, VendorModels>;

export type TaskStatusName = 'running' | 'done' | 'failed' | 'canceled';

export interface TaskSummary {
  id: string; title: string; status: TaskStatusName; createdAt: string; finishedAt: string | null;
  costUsd: number | null; doneNodes: number; totalNodes: number;
  /** When the user archived it (the task list hides it by default); null when it is not archived. */
  archivedAt: string | null;
}

/** A row of the task list. */
export interface TaskListEntry extends TaskSummary {
  /** This service is running the task. A task still marked running that no service runs here is interrupted. */
  live: boolean;
}

/** `kind`: `review` for a node that reviews the work of its parent (§10), drawn with a `review` edge from that parent. */
export interface NodeView {
  id: string; key: string | null; title: string; parentId: string | null; depth: number; role: string; kind: NodeKind;
  vendor: Vendor | 'fake'; model: string | null; effort: string | null; status: NodeStatus; version: number;
  /** A newer version of this node exists. */
  superseded: boolean;
  /** A node it depends on got a new version after this node finished. */
  stale: boolean;
  readOnly: boolean; dependsOn: string[]; gateAttempts: number;
  /** The plan marked it to split its part into a sub-plan of its own (§7.8). */
  mayDelegate: boolean;
  costUsd: number | null; durationMs: number | null; hasOpenRequest: boolean;
  /** What the node owns. */
  owns: Owns;
  /** Keys of the other nodes whose live ownership overlaps this node's. */
  overlaps: string[];
  /** The node is working but its status lease ran out: the kernel stopped hearing from it. */
  lost: boolean;
}

export interface HumanRequestView {
  id: string; nodeId: string | null; kind: 'question' | 'approval' | 'plan_review';
  approvalKind: ApprovalKind | null; detail: unknown; status: 'open' | 'answered' | 'expired'; createdAt: string;
}

export interface TaskSnapshot {
  task: TaskSummary & { repoPath: string; targetBranch: string | null; error: string | null; mergedToTarget: boolean | null;
    /** Active memory entries visible to this task (project entries and its own graph entries). */
    memoryCount: number;
    /** The CLIs the task was started with; null for tasks recorded before this was kept. */
    vendors: Vendor[] | null };
  nodes: NodeView[];
  edges: { from: string; to: string; kind: 'dispatch' | 'depends_on' | 'review' }[];
  /** The open requests only. */
  requests: HumanRequestView[];
  estimateUsd: number | null;
  /**
   * This service runs the task now. A task stored as running that is not live was left by a service that is gone
   * (or is run by another Trellis process): nothing here can act on it.
   */
  live: boolean;
}

/** `after` pages forward (`nextAfter`); `before` or neither pages backward from the tail (`prevBefore`, the oldest seq returned, null when nothing is older). */
export interface EventsPage { events: StoredEvent[]; nextAfter: number | null; prevBefore?: number | null }
export interface DiffView { text: string; truncated: boolean }
export interface SessionInfo { serverId: string; repoPath: string; running: string[] }

export type ChangeMessage =
  | { type: 'change'; taskId: string; nodeId?: string; kind: StoreChangeKind }
  | { type: 'hello'; serverId: string }
  | { type: 'ping' };

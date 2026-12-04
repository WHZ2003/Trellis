import { isTerminal } from '../core/stateMachine.js';
import type { McpEndpoint, NodeRecord } from '../core/types.js';
import type { ToolHost } from '../mcp/toolServer.js';
import { lineage } from '../registry/store.js';
import type { Db } from '../store/db.js';
import { getNode, listNodes, transitionNode } from '../store/repo.js';
import { Coordinator, type CoordinatorHost, type ParentEnding } from './coordinator.js';
import type { HumanFlow } from './humanFlow.js';
import type { ChildMerges } from './merge.js';
import type { FirstStep, NodeRunResult } from './nodeRunner.js';
import type { Parents } from './parents.js';
import type { StepIn } from './stepIn.js';
import { buildChildReport, type ChildReport } from './summary.js';

const label = (n: NodeRecord): string => n.key ?? n.id.slice(0, 8);
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What the delegating nodes' lifecycle uses of the run (the orchestrator). Everything here runs inside its loop. */
export interface LeadsHost {
  readonly db: Db;
  readonly taskId: string;
  readonly parents: Parents;
  /** Every parent's coordinator, the master's too, by node id. */
  readonly coordinators: Map<string, Coordinator>;
  /** Each child's own abort, by node id: a delegating node's covers its turns and its gate. */
  readonly runAcs: Map<string, AbortController>;
  /** Each parent's tools, by node id. */
  readonly endpoints: Map<string, McpEndpoint>;
  readonly tools: Pick<ToolHost, 'register' | 'unregister'>;
  readonly merges: Pick<ChildMerges, 'withdraw' | 'dropParent'>;
  readonly steps: Pick<StepIn, 'cancel' | 'parentEnded'>;
  readonly flow: Pick<HumanFlow, 'withdraw'> | null;
  coordinatorHost(): CoordinatorHost;
  /** Takes the node's ownership leases. */
  claim(node: NodeRecord): void;
  /** A run of the node to its done gate under `ac`; it settles as a `node` event. */
  startRun(node: NodeRecord, first: FirstStep, ac: AbortController,
    own: { mcp: McpEndpoint; noSubagents: boolean; giveUp?: () => string | null }): void;
  report(child: NodeRecord, report: ChildReport): void;
  release(nodeId: string): Promise<void>;
  /** A run or a turn of the node is in flight: its event has not been handled yet. */
  inFlight(nodeId: string): boolean;
  /** Resolves once the runs and turns of these nodes in flight now have settled. */
  settled(nodeIds: string[]): Promise<void>;
  notice(text: string): void;
}

/** What the nodes below a delegating node that ended hear as their error: that it failed. */
export const leadFailed = (n: NodeRecord): string => `node ${label(n)} failed`;

/**
 * The lifecycle of the nodes that delegate (§7.8): one starts (or goes on once reopened) as a parent of its own, ends
 * through its done gate or as failed (D6), and when it has ended, what is still open below it is canceled. The user's
 * revert or rerun ends a whole subtree (D9).
 */
export class Leads {
  /** Delegating nodes started (or reopened) whose first turn starts at the next wake-up, with its prompt. */
  private readonly firstTurns = new Map<string, string>();

  constructor(private readonly h: LeadsHost) {}

  /** The node leads a sub-plan whose first turn has not started yet: it holds a parallel slot already (D7). */
  firstTurnPending(nodeId: string): boolean { return this.firstTurns.has(nodeId); }

  /** The prompt of the node's first turn as a parent, once: undefined when it has none waiting. */
  takeFirstTurn(nodeId: string): string | undefined {
    const first = this.firstTurns.get(nodeId);
    this.firstTurns.delete(nodeId);
    return first;
  }

  /** D6: a delegating node's gate reports the summary of its last node_finish. */
  withSummary(nodeId: string, r: NodeRunResult): NodeRunResult {
    const summary = this.h.parents.get(nodeId)?.finish?.summary;
    return summary !== undefined && (r.status === 'passed' || r.status === 'failed') ? { ...r, finalText: summary } : r;
  }

  /**
   * A node that may delegate (§7.8) starts, or goes on once reopened, as a parent of its own: its run state, a fresh
   * coordinator (it need not plan), the delegate tools, its leases and its own abort. Its first turn, with `prompt`,
   * starts at the next wake-up. A reopened node that already has sub-nodes has its plan: it extends it with node_add.
   */
  lead(node: NodeRecord, prompt: string): void {
    const { h } = this;
    const state = h.parents.add(node.id, false);
    state.planAccepted = listNodes(h.db, h.taskId).some((n) => n.parentId === node.id && n.kind !== 'review');
    h.coordinators.set(node.id, new Coordinator(h.coordinatorHost(), state, { label: `node ${label(node)}`, mustPlan: false }));
    h.endpoints.set(node.id, h.tools.register(node.id, 'delegate'));
    h.runAcs.set(node.id, new AbortController());
    h.claim(node);
    this.firstTurns.set(node.id, prompt);
  }

  /**
   * A delegating node's ending (D6). Finished as done: its done gate runs, without review (its sub-nodes were reviewed
   * each); a node_finish as failed in a fix turn stops it. Finished as failed, or failed by the kernel: it fails, its
   * parent gets the report, and its part ends.
   */
  async ended(nodeId: string, ending: ParentEnding): Promise<void> {
    const { h } = this;
    const state = h.parents.get(nodeId)!;
    if (ending.kind === 'finish' && ending.outcome === 'done') {
      state.gate = true;
      h.startRun(getNode(h.db, nodeId)!, { gateOnly: true, finalText: ending.summary }, h.runAcs.get(nodeId)!, {
        mcp: h.endpoints.get(nodeId)!, noSubagents: false,
        giveUp: () => (state.finish?.outcome === 'failed' ? `finished as failed: ${state.finish.summary}` : null),
      });
      return;
    }
    const error = ending.kind === 'finish' ? `finished as failed: ${ending.summary}` : ending.error;
    const failed = transitionNode(h.db, nodeId, 'failed', { error });
    h.report(failed, buildChildReport({
      node: failed, ...(ending.kind === 'finish' ? { finalText: ending.summary } : {}), changedFiles: [], gate: null, error, status: 'failed',
    }));
    void h.release(nodeId);
    await this.endLead(nodeId, leadFailed(failed));
  }

  /**
   * A delegating node has ended (failed, done or failed at its merge, or canceled by the user): it leads no sub-plan any
   * more, and what is still open below it is canceled with `error` (D6, D9): their runs and turns stop, they end
   * `canceled`, their requests go and their sessions are released (now, or once their run or turn is over), the
   * coordinators of those that lead go too, and the merges waiting in their worktrees and its own are abandoned. Its part
   * is over: nothing below it reports any more. Returns the nodes it canceled.
   */
  async endLead(nodeId: string, error: string): Promise<NodeRecord[]> {
    const { h } = this;
    const ended = [nodeId];
    this.dropLead(nodeId);
    const canceled = this.openBelow(nodeId);
    for (const d of canceled) {
      h.runAcs.get(d.id)?.abort();
      h.merges.withdraw(d.id);
      h.steps.cancel(d, error);
      if (!h.inFlight(d.id)) void h.release(d.id); // else once its run or turn is over
      if (h.coordinators.has(d.id)) {
        this.dropLead(d.id);
        ended.push(d.id);
      }
    }
    // Only now that nothing below them is open: canceling a node notes it for its parent, which must not keep that note.
    for (const id of ended) h.steps.parentEnded(id);
    for (const id of ended) await h.merges.dropParent(id).catch((e: unknown) => h.notice(`Trellis ${errText(e)}`));
    return canceled;
  }

  /**
   * D9: the user reverts or reruns `nodeId` (ended `canceled` by then). If it leads a sub-plan, that ends with its open
   * descendants canceled with `error` (see `endLead`). Resolves once every run and turn in its subtree has settled and
   * every session in it is closed: their worktrees may go then. Returns the descendants it canceled.
   */
  async endSubtree(nodeId: string, error: string): Promise<NodeRecord[]> {
    const { h } = this;
    const canceled = h.coordinators.has(nodeId) ? await this.endLead(nodeId, error) : [];
    const subtree = [nodeId, ...lineage(h.db, nodeId).descendants];
    await h.settled(subtree);
    await Promise.all(subtree.map((id) => h.release(id)));
    return canceled;
  }

  /** The node leads no sub-plan any more: its coordinator, run state, tools and requests go; a turn of it stops. */
  private dropLead(id: string): void {
    const { h } = this;
    h.coordinators.delete(id);
    h.parents.remove(id);
    this.firstTurns.delete(id);
    h.endpoints.delete(id);
    h.tools.unregister(id);
    h.runAcs.get(id)?.abort();
    h.runAcs.delete(id);
    h.flow?.withdraw(id);
  }

  /** The work nodes below `nodeId` that are not over, each listed before its own children. */
  private openBelow(nodeId: string): NodeRecord[] {
    const below = lineage(this.h.db, nodeId).descendants;
    return listNodes(this.h.db, this.h.taskId).filter((n) => below.has(n.id) && n.kind !== 'review' && !isTerminal(n.status));
  }
}

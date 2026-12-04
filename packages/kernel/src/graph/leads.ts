import { isTerminal } from '../core/stateMachine.js';
import type { McpEndpoint, NodeRecord } from '../core/types.js';
import type { ToolHost } from '../mcp/toolServer.js';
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
  notice(text: string): void;
}

/**
 * The lifecycle of the nodes that delegate (§7.8): one starts (or goes on once reopened) as a parent of its own, ends
 * through its done gate or as failed (D6), and when it has ended, what is still open below it is canceled.
 */
export class Leads {
  /** Delegating nodes started (or reopened) whose first turn starts at the next wake-up, with its prompt. */
  private readonly firstTurns = new Map<string, string>();

  constructor(private readonly h: LeadsHost) {}

  /** The prompt of the node's first turn as a parent, once: null when it has none waiting. */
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
   * A node that may delegate (§7.8) starts, or goes on once reopened, as a parent of its own: its run state, a
   * coordinator (it need not plan), the delegate tools, its leases and its own abort. Its first turn, with `prompt`,
   * starts at the next wake-up.
   */
  lead(node: NodeRecord, prompt: string): void {
    const { h } = this;
    const state = h.parents.add(node.id, false);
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
    await this.endLead(nodeId);
  }

  /**
   * A delegating node has ended (failed, or done or failed at its merge): it leads no sub-plan any more, and what is still
   * open below it is canceled (D6): their runs and turns stop, they end `canceled`, their requests go and their sessions
   * are released, and the merges waiting in their worktrees and its own are abandoned. Its part is over: nothing below it
   * reports any more.
   */
  async endLead(nodeId: string): Promise<void> {
    const { h } = this;
    const node = getNode(h.db, nodeId)!;
    const error = `node ${label(node)} ${node.status}`;
    const ended = [nodeId];
    this.dropLead(nodeId);
    for (const d of this.openBelow(nodeId)) {
      h.runAcs.get(d.id)?.abort();
      h.merges.withdraw(d.id);
      h.steps.cancel(d, error);
      if (!h.inFlight(d.id)) void h.release(d.id); // else once its run or turn is over
      if (h.coordinators.has(d.id)) {
        this.dropLead(d.id);
        ended.push(d.id);
      }
    }
    for (const id of ended) await h.merges.dropParent(id).catch((e: unknown) => h.notice(`Trellis ${errText(e)}`));
  }

  /** The node leads no sub-plan any more: its coordinator, run state, tools, requests and unheard mail go; a turn of it stops. */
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
    h.steps.parentEnded(id);
  }

  /** The work nodes below `nodeId` that are not over, each listed before its own children. */
  private openBelow(nodeId: string): NodeRecord[] {
    const nodes = listNodes(this.h.db, this.h.taskId).filter((n) => n.kind !== 'review');
    const below: NodeRecord[] = [];
    for (let level = new Set([nodeId]); level.size > 0;) {
      const next = nodes.filter((n) => n.parentId !== null && level.has(n.parentId));
      below.push(...next);
      level = new Set(next.map((n) => n.id));
    }
    return below.filter((n) => !isTerminal(n.status));
  }
}

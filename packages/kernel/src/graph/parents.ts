export interface FinishRequest { outcome: 'done' | 'failed'; summary: string }

/**
 * Run state of one parent node (the master, and later a node that delegates). Handlers record decisions here and
 * change the database (new nodes, reopened or waiting nodes); the loop starts runs only after the parent's turn ends.
 */
export interface ParentState {
  readonly nodeId: string;
  readonly root: boolean;
  planAccepted: boolean;
  finish: FinishRequest | null;
  /** Children created during this parent's turn in flight; they may start only after that turn ends. */
  fresh: Set<string>;
  /** Failed children reopened during this parent's turn in flight (node id → the parent's message). */
  reopens: Map<string, string>;
  /** Number of this parent's turn in flight (or the last one). */
  round: number;
  /** The latest `looping` the parent reported since the last stall check. */
  looping: boolean;
  /** A node that may delegate entered its own finish gate. */
  gate: boolean;
}

/** One `ParentState` per parent node. */
export class Parents {
  private readonly states = new Map<string, ParentState>();

  add(nodeId: string, root: boolean): ParentState {
    const state: ParentState = {
      nodeId, root, planAccepted: false, finish: null, fresh: new Set(), reopens: new Map(), round: 0, looping: false, gate: false,
    };
    this.states.set(nodeId, state);
    return state;
  }

  get(nodeId: string): ParentState | undefined { return this.states.get(nodeId); }

  root(): ParentState {
    for (const s of this.states.values()) if (s.root) return s;
    throw new Error('no root parent');
  }

  all(): ParentState[] { return [...this.states.values()]; }

  remove(nodeId: string): void { this.states.delete(nodeId); }

  /** Whether any parent holds the node among its fresh children. */
  isFresh(nodeId: string): boolean {
    for (const s of this.states.values()) if (s.fresh.has(nodeId)) return true;
    return false;
  }
}

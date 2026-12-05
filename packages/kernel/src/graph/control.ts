import type { Vendor } from '../core/types.js';

export type ControlReply = { ok: boolean; text: string };

/**
 * What the user changes when running a node again; what is left out stays as it was. `model` and `effort` may be `null`:
 * back to the default (D2). Left out, the effort is the new vendor's task default when the vendor changes, else the old one.
 */
export interface RerunEdits {
  vendor?: Vendor; model?: string | null; effort?: string | null; role?: string; brief?: string; doneCommands?: string[]; note?: string;
}
/** What the user switches on a node that keeps its work and conversation; `null`: the default. At least one is given. */
export interface RetuneEdits { model?: string | null; effort?: string | null }

/**
 * The user's step-in controls for a running graph task (§7.5). Each call becomes an event of the orchestrator's loop
 * and resolves with the reply once the loop has applied or refused it; no call rejects.
 */
export interface GraphControl {
  pause(nodeId: string): Promise<ControlReply>;
  resume(nodeId: string): Promise<ControlReply>;
  message(nodeId: string, text: string): Promise<ControlReply>;
  rerun(nodeId: string, edits: RerunEdits): Promise<ControlReply>;
  /** Switches the node's model or effort from its next turn on, keeping its work and conversation (D10). */
  retune(nodeId: string, edits: RetuneEdits): Promise<ControlReply>;
  revert(nodeId: string): Promise<ControlReply>;
  /** Stops the whole task, like Ctrl+C. */
  cancel(): void;
}

/** A control as the loop receives it, its arguments already checked. */
export type ControlAction =
  | { kind: 'pause' | 'resume' | 'revert'; nodeId: string }
  | { kind: 'message'; nodeId: string; text: string }
  | { kind: 'rerun'; nodeId: string; edits: RerunEdits }
  | { kind: 'retune'; nodeId: string; edits: RetuneEdits };

export const refuse = (text: string): ControlReply => ({ ok: false, text });

const EDIT_FIELDS = new Set(['vendor', 'model', 'effort', 'role', 'brief', 'doneCommands', 'note']);
const filled = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';

/** Why a `model` or `effort` in `e` cannot be used (a non-empty text, or null for the default), or null. */
function settingsProblem(e: Record<string, unknown>): string | null {
  for (const f of ['model', 'effort'] as const) {
    if (e[f] !== undefined && e[f] !== null && !filled(e[f])) return `${f} must be a non-empty text or null`;
  }
  return null;
}

/** Why a retune's `edits` cannot be used, or null. */
function retuneProblem(edits: unknown): string | null {
  if (typeof edits !== 'object' || edits === null || Array.isArray(edits)) return 'edits must be an object';
  const e = edits as Record<string, unknown>;
  const unknown = Object.keys(e).filter((k) => k !== 'model' && k !== 'effort');
  if (unknown.length > 0) return `unknown edit field(s): ${unknown.join(', ')}`;
  if (e.model === undefined && e.effort === undefined) return 'give a model or an effort (or both)';
  return settingsProblem(e);
}

/** Why `edits` cannot be used, or null. The plan rule for check commands needs the node; the loop applies it. */
function editsProblem(edits: unknown, vendors: readonly Vendor[]): string | null {
  if (typeof edits !== 'object' || edits === null || Array.isArray(edits)) return 'edits must be an object';
  const e = edits as Record<string, unknown>;
  const unknown = Object.keys(e).filter((k) => !EDIT_FIELDS.has(k));
  if (unknown.length > 0) return `unknown edit field(s): ${unknown.join(', ')}`;
  if (e.vendor !== undefined && !vendors.includes(e.vendor as Vendor)) {
    return `vendor "${String(e.vendor)}" is not available; use one of: ${vendors.join(', ')}`;
  }
  for (const f of ['role', 'brief'] as const) {
    if (e[f] !== undefined && !filled(e[f])) return `${f} must be a non-empty text`;
  }
  const settings = settingsProblem(e);
  if (settings) return settings;
  if (e.note !== undefined && typeof e.note !== 'string') return 'note must be a text';
  if (e.doneCommands !== undefined && !(Array.isArray(e.doneCommands) && e.doneCommands.every((c) => typeof c === 'string'))) {
    return 'doneCommands must be an array of command strings';
  }
  return null;
}

/** A control on its way to the loop, with its reply (the first call counts; later ones are ignored). */
export interface Submitted { action: ControlAction; reply: (r: ControlReply) => void }

/**
 * Takes the user's controls while a run's loop runs: each goes to `enqueue` (a loop event) with its reply, and an ok
 * reply is reported to `applied`. Once closed, the controls still pending and every later one are refused.
 */
export class ControlIntake {
  private accepting = false;
  private readonly pending = new Set<(r: ControlReply) => void>();

  constructor(private readonly enqueue: (s: Submitted) => void, private readonly applied: (a: ControlAction) => void) {}

  /** Starts taking controls; returns the control object for the caller. */
  open(cancel: () => void, vendors: readonly Vendor[]): GraphControl {
    this.accepting = true;
    return createGraphControl((action) => {
      if (!this.accepting) return Promise.resolve(refuse('the task is not running'));
      return new Promise((resolve) => {
        const reply = (r: ControlReply): void => {
          if (!this.pending.delete(reply)) return; // replied already
          try {
            if (r.ok) this.applied(action);
          } finally {
            resolve(r);
          }
        };
        this.pending.add(reply);
        this.enqueue({ action, reply });
      });
    }, cancel, vendors);
  }

  close(why: string): void {
    this.accepting = false;
    for (const reply of [...this.pending]) reply(refuse(why));
  }
}

/**
 * The control object handed to the caller: it checks the arguments and passes each action to `submit` (the
 * orchestrator's loop), which applies it. `vendors` are the run's vendors.
 */
export function createGraphControl(
  submit: (a: ControlAction) => Promise<ControlReply>, cancel: () => void, vendors: readonly Vendor[],
): GraphControl {
  const send = async (a: ControlAction): Promise<ControlReply> => {
    if (!filled(a.nodeId)) return refuse('nodeId must be a non-empty text');
    try {
      return await submit(a);
    } catch (e) {
      return refuse(`internal error: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  return {
    pause: (nodeId) => send({ kind: 'pause', nodeId }),
    resume: (nodeId) => send({ kind: 'resume', nodeId }),
    revert: (nodeId) => send({ kind: 'revert', nodeId }),
    message: async (nodeId, text) => (filled(text) ? send({ kind: 'message', nodeId, text }) : refuse('the message is empty')),
    rerun: async (nodeId, edits) => {
      const problem = editsProblem(edits, vendors);
      return problem ? refuse(problem) : send({ kind: 'rerun', nodeId, edits });
    },
    retune: async (nodeId, edits) => {
      const problem = retuneProblem(edits);
      return problem ? refuse(problem) : send({ kind: 'retune', nodeId, edits });
    },
    cancel,
  };
}

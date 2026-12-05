import { VENDORS, isVendor, type SessionsMode } from '../cli/args.js';
import type { Vendor } from '../core/types.js';
import type { GraphControl } from '../graph/control.js';
import { createCliExecutor, type TurnExecutor } from '../graph/nodeRunner.js';
import { runGraphTask, type GraphRunResult } from '../graph/orchestrator.js';
import { DEFAULT_LIMITS, type GraphLimits } from '../graph/scheduler.js';
import { createSessionExecutor } from '../graph/sessionExecutor.js';
import { createUiHumanChannel, type HumanResponse } from '../human/uiChannel.js';
import type { CardService } from '../memory/cards.js';
import type { Drafter } from '../memory/types.js';
import { startToolServer, type StartTools } from '../mcp/toolServer.js';
import { catalogFor, defaultsProblem, type CatalogSource } from '../models/catalog.js';
import { defaultMasterVendor, masterChoiceProblem } from '../roles/master.js';
import { listRoutes } from '../roles/store.js';
import type { Db } from '../store/db.js';
import { appendEvent, getHumanRequest, RequestClosedError } from '../store/repo.js';
import type { ModelCatalog, NewTaskRequest } from './apiTypes.js';
import type { TaskRunnerApi } from './runnerApi.js';

/** The page sent something the service cannot use: the HTTP layer answers 400 with the message. */
export class BadRequestError extends Error {
  constructor(message: string) { super(message); this.name = 'BadRequestError'; }
}
/** The request is fine but the service's state refuses it: 409. */
export class ConflictError extends Error {
  constructor(message: string) { super(message); this.name = 'ConflictError'; }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const FIELDS = new Set(['title', 'text', 'masterVendor', 'masterModel', 'masterEffort', 'vendors', 'models', 'efforts', 'autonomy', 'maxParallel', 'gateFixMax', 'review', 'maxDepth']);
const vendorList = VENDORS.join(', ');

function intField(v: unknown, name: string, min: number, max: number, dflt: number): number {
  if (v === undefined) return dflt;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new BadRequestError(`${name} must be an integer from ${min} to ${max}`);
  }
  return v;
}

/** A per-vendor text map of a new-task body (`models`, `efforts`): each vendor known and in the task, each value a non-empty text. */
function perVendor(raw: unknown, field: 'models' | 'efforts', vendors: Vendor[]): Partial<Record<Vendor, string>> {
  const out: Partial<Record<Vendor, string>> = {};
  if (raw === undefined) return out;
  const what = field === 'models' ? 'model' : 'effort';
  if (!isObject(raw)) throw new BadRequestError(`${field} must be an object`);
  for (const [k, v] of Object.entries(raw)) {
    if (!isVendor(k)) throw new BadRequestError(`${field}: unknown vendor "${k}"; use ${vendorList}`);
    if (typeof v !== 'string' || v.trim() === '') throw new BadRequestError(`${k} ${what} must be a non-empty text`);
    if (!vendors.includes(k)) throw new BadRequestError(`a ${k} ${what} needs ${k} in vendors`);
    out[k] = v;
  }
  return out;
}

/**
 * A new-task body checked by the command line's graph-mode rules, with the defaults filled in. Its models and efforts
 * are checked against the catalog separately (`defaultsProblem`), by `start` before the task starts.
 */
export type ParsedNewTask = Required<Omit<NewTaskRequest, 'masterModel' | 'masterEffort'>> & Pick<NewTaskRequest, 'masterModel' | 'masterEffort'>;

/** A new-task body's optional non-empty text field. */
function optText(body: Record<string, unknown>, name: string): string | undefined {
  const v = body[name];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.trim() === '') throw new BadRequestError(`${name} must be a non-empty text`);
  return v;
}

export function parseNewTask(body: unknown, defaultMaster: (vendors: readonly Vendor[]) => Vendor = () => 'claude'): ParsedNewTask {
  if (!isObject(body)) throw new BadRequestError('the body must be a JSON object');
  const unknown = Object.keys(body).filter((k) => !FIELDS.has(k));
  if (unknown.length > 0) throw new BadRequestError(`unknown field(s): ${unknown.join(', ')}`);
  const text = body.text;
  if (typeof text !== 'string' || text.trim() === '') throw new BadRequestError('text must be a non-empty text');
  if (body.title !== undefined && (typeof body.title !== 'string' || body.title.trim() === '')) {
    throw new BadRequestError('title must be a non-empty text');
  }
  const title = typeof body.title === 'string' ? body.title.trim() : ((text.split(/\r?\n/, 1)[0] ?? '').trim().slice(0, 120) || 'Task');
  const rawMaster = body.masterVendor;
  if (rawMaster !== undefined && (typeof rawMaster !== 'string' || !isVendor(rawMaster))) throw new BadRequestError(`master must be one of ${vendorList}`);
  const masterModel = optText(body, 'masterModel');
  const masterEffort = optText(body, 'masterEffort');
  let vendors: Vendor[] = [...VENDORS];
  if (body.vendors !== undefined) {
    const list = body.vendors;
    if (!Array.isArray(list) || list.length === 0 || !list.every((v) => typeof v === 'string' && isVendor(v))) {
      throw new BadRequestError(`vendors must be a list of ${vendorList}`);
    }
    vendors = [...new Set(list as Vendor[])];
  }
  const master: Vendor = (rawMaster as Vendor | undefined) ?? defaultMaster(vendors);
  if (!vendors.includes(master)) throw new BadRequestError(`vendors must include the master vendor (${master})`);
  const models = perVendor(body.models, 'models', vendors);
  const efforts = perVendor(body.efforts, 'efforts', vendors);
  const autonomy = body.autonomy ?? 'edits';
  if (autonomy !== 'edits' && autonomy !== 'full') throw new BadRequestError('autonomy must be one of edits, full');
  const review = body.review ?? true;
  if (typeof review !== 'boolean') throw new BadRequestError('review must be true or false');
  return {
    title, text, masterVendor: master, ...(masterModel !== undefined ? { masterModel } : {}), ...(masterEffort !== undefined ? { masterEffort } : {}),
    vendors, models, efforts, autonomy,
    maxParallel: intField(body.maxParallel, 'maxParallel', 1, 8, 2),
    gateFixMax: intField(body.gateFixMax, 'gateFixMax', 0, 5, 2), review,
    maxDepth: intField(body.maxDepth, 'maxDepth', 1, 3, DEFAULT_LIMITS.maxDepth),
  };
}

export interface TaskRunnerDeps {
  db: Db; repoPath: string; dataDir: string; exec?: TurnExecutor; startTools?: StartTools; limits?: Partial<GraphLimits>;
  /** The models and efforts a new task's are checked against; the process's one catalog (the service's `GET /api/models` too). */
  catalog: CatalogSource;
  /** Per-turn and whole-task timeouts; the command line's defaults when left out. */
  turnTimeoutMs?: number; taskTimeoutMs?: number;
  /** Also hears each kernel notice (it is stored on the task's master node in any case), e.g. to print it. */
  onNotice?: (text: string) => void;
  /** How the nodes' CLIs run when `exec` is left out: persistent sessions (the default, D1) or one process per turn. */
  sessions?: SessionsMode;
  /** Drafts memory cards from the user's messages (a question's answer here) and is handed to the curator of each task. */
  cards?: CardService; drafter?: Drafter;
}

interface Active {
  ac: AbortController; taskId: string | null; control: GraphControl | null; done: Promise<void>;
  result: Promise<GraphRunResult> | null;
}

/**
 * Runs graph tasks for the web service, one at a time, with the web human channel. Every task and request goes
 * through the one Db it is given. The kernel's notices (the final merge that did not happen, worktrees left behind,
 * a message that could not be delivered) are stored as `notice` events of the task's master node, so the page shows
 * them in the master's conversation.
 */
export function createTaskRunner(deps: TaskRunnerDeps): TaskRunnerApi & {
  /** Resolves with the final result of the task `taskId` once it has ended; undefined when it is not running here. */
  finished(taskId: string): Promise<GraphRunResult> | undefined;
  closeAll(): Promise<void>;
} {
  const { db } = deps;
  const human = createUiHumanChannel(db);
  // Each task closes its nodes' sessions when it ends (closeAll waits for that), so none outlives the service.
  const exec = deps.exec ?? (deps.sessions === 'per-turn' ? createCliExecutor({ db }) : createSessionExecutor({ db }));
  let active: Active | null = null;
  let closed = false;

  const onNotice = (text: string, at: { masterNodeId: string }): void => {
    try {
      if (at.masterNodeId !== '') appendEvent(db, at.masterNodeId, { kind: 'notice', level: 'warning', message: text });
    } finally {
      deps.onNotice?.(text);
    }
  };

  /**
   * The task's models and efforts against the catalog (Codex's list is fetched only for a task that uses Codex, D3), then
   * the run. The state is checked again after the fetch, with nothing awaited before the run is marked active.
   */
  async function startChecked(v: ParsedNewTask): Promise<{ taskId: string }> {
    const catalog = await catalogFor(deps.catalog, v.vendors);
    const problem = defaultsProblem(catalog, v.models, v.efforts, (vendor, what) => `${vendor} ${what}`)
      ?? masterChoiceProblem(catalog, listRoutes(db), {
        masterVendor: v.masterVendor, vendors: v.vendors, models: v.models, efforts: v.efforts,
        ...(v.masterModel !== undefined ? { masterModel: v.masterModel } : {}), ...(v.masterEffort !== undefined ? { masterEffort: v.masterEffort } : {}),
      });
    if (problem) throw new BadRequestError(problem);
    if (closed) throw new ConflictError('the service is shutting down');
    if (active) throw new ConflictError('a task is already running');
    return launch(v, catalog);
  }

  function launch(v: ParsedNewTask, catalog: ModelCatalog): Promise<{ taskId: string }> {
    const ac = new AbortController();
    const me: Active = { ac, taskId: null, control: null, done: Promise.resolve(), result: null };
    active = me;
    return new Promise<{ taskId: string }>((resolve, reject) => {
      const run = runGraphTask({
        db, repoPath: deps.repoPath, dataDir: deps.dataDir, taskTitle: v.title, taskText: v.text,
        masterVendor: v.masterVendor, vendors: v.vendors, models: v.models, efforts: v.efforts, catalog,
        ...(v.masterModel !== undefined ? { masterModel: v.masterModel } : {}), ...(v.masterEffort !== undefined ? { masterEffort: v.masterEffort } : {}),
        autonomy: v.autonomy, review: v.review, exec, startTools: deps.startTools ?? startToolServer, human,
        limits: { ...DEFAULT_LIMITS, ...deps.limits, maxParallel: v.maxParallel, gateFixMax: v.gateFixMax, maxDepth: v.maxDepth },
        turnTimeoutMs: deps.turnTimeoutMs ?? 120 * 60_000, taskTimeoutMs: deps.taskTimeoutMs ?? 480 * 60_000,
        signal: ac.signal, onNotice, ...(deps.drafter ? { drafter: deps.drafter } : {}),
        onControl: (control, taskId) => { me.control = control; me.taskId = taskId; resolve({ taskId }); },
      });
      me.result = run;
      me.done = run.then((result) => {
        // A run that ended before it had a task (the repository is not ready) never reported a control.
        if (me.taskId === null) reject(new BadRequestError(result.error ?? 'the task could not start'));
      }, (e: unknown) => {
        if (me.taskId === null) reject(e instanceof Error ? e : new Error(String(e)));
      }).finally(() => { if (active === me) active = null; });
    });
  }

  return {
    start(req) {
      if (closed) return Promise.reject(new ConflictError('the service is shutting down'));
      let v: ParsedNewTask;
      try { v = parseNewTask(req, (vs) => defaultMasterVendor(db, vs)); } catch (e) { return Promise.reject(e instanceof Error ? e : new Error(String(e))); }
      if (active) return Promise.reject(new ConflictError('a task is already running'));
      return startChecked(v);
    },
    cancel(taskId) {
      if (!active || active.taskId !== taskId) return false;
      active.ac.abort();
      return true;
    },
    finished: (taskId) => (active && active.taskId === taskId ? active.result ?? undefined : undefined),
    control: (taskId) => (active && active.taskId === taskId ? active.control : null),
    /**
     * Only the task this runner runs can take a reply: a request of any other task (left by an earlier process, or
     * open in another Trellis process on the same data) is refused and left exactly as it is.
     */
    respond(requestId: string, response: HumanResponse) {
      const rec = getHumanRequest(db, requestId);
      if (!rec) throw new Error(`Request not found: ${requestId}`);
      if (rec.status !== 'open') throw new RequestClosedError(requestId, rec.status);
      if (!active || active.taskId !== rec.taskId) throw new ConflictError('the task of this request is not run by this service');
      human.respond(requestId, response);
      // An answer to a question is the user talking to a node: it may hold a correction.
      if (rec.kind === 'question' && rec.nodeId && 'answer' in response && typeof response.answer === 'string') {
        deps.cards?.userMessage({ taskId: rec.taskId, nodeId: rec.nodeId, text: response.answer });
      }
    },
    running: () => (active && active.taskId !== null ? [active.taskId] : []),
    async closeAll() {
      closed = true;
      const a = active;
      if (!a) return;
      a.ac.abort();
      await a.done;
    },
  };
}

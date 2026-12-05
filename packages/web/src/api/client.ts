import type {
  CardDraft, ControlReply, DiffView, EntryAction, EventsPage, GraphMetricsJson, HumanResponse, MemoryCard, MemoryEntry,
  MemoryProposal, MemoryRead, ModelCatalog, NewTaskRequest, ReviewRecord, Role, RoleView, Route, ReviewPairStats, Vendor, NodeMemoryView, ProposalAction, ProposalView, RerunEdits, TaskListEntry, TaskSnapshot,
} from '@trellis/api';

/** A non-2xx reply; `message` is the service's `error` text when it sent one. */
export class ApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

/** A step-in action answered with 202: the node acts on it when its current step ends. */
export interface QueuedReply { ok: true; queued: true; text: string }
export type NodeActionBody =
  | { action: 'pause' | 'resume' | 'revert' }
  | { action: 'message'; text: string }
  | { action: 'rerun'; edits: RerunEdits }
  | { action: 'retune'; model?: string | null; effort?: string | null };

/** Filters of the memory list; every one is optional. */
export interface MemoryFilter { type?: string; status?: string; trust?: string; scope?: string; task?: string; q?: string; limit?: number; offset?: number }

export type Api = ReturnType<typeof createApi>;

/**
 * `api` with every call watched for a 401: the service no longer knows this page's session (it was restarted with a
 * new token), so `onUnauthorized` runs; the call still fails as before.
 */
export function watchUnauthorized<T extends object>(api: T, onUnauthorized: () => void): T {
  const watched: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(api)) {
    watched[name] = typeof value !== 'function' ? value : async (...args: unknown[]): Promise<unknown> => {
      try {
        return await (value as (...a: unknown[]) => Promise<unknown>)(...args);
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) onUnauthorized();
        throw e;
      }
    };
  }
  return watched as T;
}

/**
 * One method per route. The page authenticates by the session cookie the start link set, so no call carries a
 * token; same-origin fetches send the cookie by themselves.
 */
export function createApi(fetchImpl: typeof fetch = (input, init) => fetch(input, init)) {
  async function call<T>(path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET', body?: unknown): Promise<T> {
    const init: RequestInit = { method, credentials: 'same-origin' };
    if (body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    const res = await fetchImpl(path, init);
    if (!res.ok) {
      let message = res.statusText || `HTTP ${res.status}`;
      try {
        const parsed: unknown = await res.json();
        const err = typeof parsed === 'object' && parsed !== null ? (parsed as { error?: unknown }).error : undefined;
        if (typeof err === 'string' && err !== '') message = err;
      } catch { /* not JSON: keep the status text */ }
      throw new ApiError(res.status, message);
    }
    return (await res.json()) as T;
  }
  const seg = encodeURIComponent;
  return {
    listTasks: () => call<TaskListEntry[]>('/api/tasks'),
    getTask: (taskId: string) => call<TaskSnapshot>(`/api/tasks/${seg(taskId)}`),
    /** `after` pages forward; `before` (or neither) pages backward from the tail. They cannot be combined. */
    getEvents: (nodeId: string, after?: number, limit?: number, before?: number) => {
      const q = new URLSearchParams();
      if (after !== undefined) q.set('after', String(after));
      if (before !== undefined) q.set('before', String(before));
      if (limit !== undefined) q.set('limit', String(limit));
      const qs = q.toString();
      return call<EventsPage>(`/api/nodes/${seg(nodeId)}/events${qs === '' ? '' : `?${qs}`}`);
    },
    getDiff: (nodeId: string) => call<DiffView>(`/api/nodes/${seg(nodeId)}/diff`),
    getMetrics: (taskId: string) => call<GraphMetricsJson>(`/api/tasks/${seg(taskId)}/metrics`),
    createTask: (req: NewTaskRequest) => call<{ taskId: string }>('/api/tasks', 'POST', req),
    cancelTask: (taskId: string) => call<{ ok: boolean }>(`/api/tasks/${seg(taskId)}/cancel`, 'POST'),
    /** Archives an ended task (the list hides it by default) or restores it. */
    archiveTask: (taskId: string, archived: boolean) => call<{ ok: boolean }>(`/api/tasks/${seg(taskId)}/archive`, 'POST', { archived }),
    respond: (requestId: string, response: HumanResponse) =>
      call<{ ok: boolean; queued?: boolean; text?: string }>(`/api/requests/${seg(requestId)}`, 'POST', response),
    getModels: () => call<ModelCatalog>('/api/models'),
    nodeAction: (nodeId: string, body: NodeActionBody) =>
      call<ControlReply | QueuedReply>(`/api/nodes/${seg(nodeId)}/actions`, 'POST', body),
    getNodeMemory: (nodeId: string) => call<NodeMemoryView>(`/api/nodes/${seg(nodeId)}/memory`),
    /** Asks for a correction card from a user message (`anchorSeq`: the prompt event it came from). */
    rememberMessage: (nodeId: string, text: string, anchorSeq: number | null) =>
      call<MemoryCard>(`/api/nodes/${seg(nodeId)}/memory-cards`, 'POST', anchorSeq === null ? { text } : { text, anchorSeq }),
    saveCard: (cardId: string, draft: CardDraft) => call<MemoryEntry>(`/api/memory/cards/${seg(cardId)}/save`, 'POST', draft),
    ignoreCard: (cardId: string) => call<MemoryCard>(`/api/memory/cards/${seg(cardId)}/ignore`, 'POST'),
    listMemory: (filter: MemoryFilter = {}) => {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(filter)) if (v !== undefined && v !== '') q.set(k, String(v));
      const qs = q.toString();
      return call<{ entries: MemoryEntry[]; total: number }>(`/api/memory/entries${qs === '' ? '' : `?${qs}`}`);
    },
    getMemoryEntry: (entryId: string) =>
      call<{ entry: MemoryEntry; versions: MemoryEntry[]; reads: MemoryRead[] }>(`/api/memory/entries/${seg(entryId)}`),
    memoryEntryAction: (entryId: string, action: EntryAction) =>
      call<MemoryEntry>(`/api/memory/entries/${seg(entryId)}/actions`, 'POST', action),
    listProposals: (status?: string) =>
      call<ProposalView[]>(`/api/memory/proposals${status === undefined ? '' : `?status=${seg(status)}`}`),
    roles: () => call<{ roles: RoleView[]; routes: Route[] }>('/api/roles'),
    saveRole: (name: string, body: Omit<Role, 'name'>) => call<RoleView>(`/api/roles/${seg(name)}`, 'PUT', body),
    deleteRole: (name: string) => call<{ result: 'deleted' | 'reset' }>(`/api/roles/${seg(name)}`, 'DELETE'),
    setRoute: (role: string, body: { vendor: Vendor; model: string | null; effort: string | null }) => call<Route>(`/api/routes/${seg(role)}`, 'PUT', body),
    deleteRoute: async (role: string): Promise<void> => { await call<unknown>(`/api/routes/${seg(role)}`, 'DELETE'); },
    reviewStats: () => call<{ pairs: ReviewPairStats[] }>('/api/reviews/stats'),
    setFindingVerdict: (reviewId: string, index: number, verdict: 'true' | 'false' | null) =>
      call<ReviewRecord>(`/api/reviews/${seg(reviewId)}/findings/${index}`, 'PUT', { verdict }),
    resolveProposal: (proposalId: string, action: ProposalAction) =>
      call<MemoryProposal>(`/api/memory/proposals/${seg(proposalId)}`, 'POST', action),
  };
}

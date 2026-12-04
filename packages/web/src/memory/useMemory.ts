import type { ChangeMessage, NodeMemoryView } from '@trellis/api';
import type { Api, MemoryFilter } from '../api/client';
import { useLoad } from '../api/useLoad';

/**
 * The memory view of one node. Reloads on a 'memory' change that is project-level (empty task id), belongs to
 * `taskId` or names this node, and on a refresh-all change.
 */
export function useNodeMemory(api: Pick<Api, 'getNodeMemory'>, nodeId: string, taskId: string):
  { data: NodeMemoryView | null; error: string | null; reload(): void } {
  const relevant = (m: ChangeMessage): boolean => {
    if (m.type !== 'change') return false;
    if (m.taskId === '*') return true;
    if (m.kind !== 'memory') return false;
    return m.taskId === '' || m.nodeId === nodeId || m.taskId === taskId;
  };
  const { data, error, reload } = useLoad<NodeMemoryView>(async () => api.getNodeMemory(nodeId), relevant, [api, nodeId, taskId]);
  return { data, error, reload };
}

const DEFAULT_STATUS = 'active,needs_recheck';

/** The memory page reloads on every memory change (any task) and on a refresh-all change. */
export const memoryRelevant = (m: ChangeMessage): boolean => m.type === 'change' && (m.taskId === '*' || m.kind === 'memory');

/** The lists of the memory page: the filtered entries, the two lists that wait on the user, and the open proposals. */
export function useMemoryPage(api: Pick<Api, 'listMemory' | 'listProposals'>, filter: MemoryFilter) {
  const scope = filter.task === undefined ? {} : { task: filter.task };
  const main = useLoad(() => api.listMemory(filter), memoryRelevant,
    [api, filter.task, filter.type, filter.status, filter.trust, filter.scope, filter.q]);
  const recheck = useLoad(() => api.listMemory({ status: 'needs_recheck', ...scope }), memoryRelevant, [api, filter.task]);
  const quarantined = useLoad(() => api.listMemory({ status: 'quarantined', ...scope }), memoryRelevant, [api, filter.task]);
  const proposals = useLoad(() => api.listProposals('open'), memoryRelevant, [api]);
  const provisional = useLoad(() => api.listMemory({ type: 'decision', trust: 'provisional', status: DEFAULT_STATUS, ...scope }), memoryRelevant, [api, filter.task]);
  const reloadAll = (): void => { main.reload(); recheck.reload(); quarantined.reload(); proposals.reload(); provisional.reload(); };
  return { main, recheck, quarantined, proposals, provisional, reloadAll };
}

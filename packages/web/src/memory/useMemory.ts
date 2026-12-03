import type { ChangeMessage, NodeMemoryView } from '@trellis/api';
import type { Api } from '../api/client';
import { useLoad } from '../api/useLoad';

/**
 * The memory view of one node. Reloads on a 'memory' change that is project-level (empty task id), belongs to
 * `taskId` (when given) or names this node, and on a refresh-all change.
 */
export function useNodeMemory(api: Pick<Api, 'getNodeMemory'>, nodeId: string, taskId?: string):
  { data: NodeMemoryView | null; error: string | null; reload(): void } {
  const relevant = (m: ChangeMessage): boolean => {
    if (m.type !== 'change') return false;
    if (m.taskId === '*') return true;
    if (m.kind !== 'memory') return false;
    return m.taskId === '' || m.nodeId === nodeId || taskId === undefined || m.taskId === taskId;
  };
  const { data, error, reload } = useLoad<NodeMemoryView>(async () => api.getNodeMemory(nodeId), relevant, [api, nodeId]);
  return { data, error, reload };
}

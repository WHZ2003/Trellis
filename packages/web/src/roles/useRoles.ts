import type { ChangeMessage } from '@trellis/api';
import type { Api } from '../api/client';
import { useLoad } from '../api/useLoad';

/** The role library and routing table reload on a roles change (any task id) and on a refresh-all change. */
export const rolesRelevant = (m: ChangeMessage): boolean => m.type === 'change' && (m.taskId === '*' || m.kind === 'roles');

/** The roles and routes of the project. */
export function useRoles(api: Pick<Api, 'roles'>) {
  // async: an api without `roles` is a failed load, not a crash
  return useLoad(async () => api.roles(), rolesRelevant, [api]);
}

/** The review disagreement table; it also follows metric changes, since a finished review adds a row. */
export function useReviewStats(api: Pick<Api, 'reviewStats'>) {
  return useLoad(async () => api.reviewStats(), (m) => rolesRelevant(m) || (m.type === 'change' && m.kind === 'metric'), [api]);
}

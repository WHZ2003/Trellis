import type { Vendor } from '../core/types.js';

export type RoleAutonomy = 'edits' | 'full';
export interface RoleReview { enabled: boolean; vendor: 'other' | Vendor; role: string }
export interface Role {
  name: string; title: string; description: string; writablePaths: string[];
  maxAutonomy: RoleAutonomy; doneCommands: string[]; review: RoleReview;
}
/** A role as listed: `builtin` for the ones that always exist, `customized` when a built-in has been edited, `master` for the master's own card. */
export interface RoleView extends Role { builtin: boolean; customized: boolean; master: boolean }
/** A role's vendor, model and reasoning effort; a null model or effort is not set (the task's default applies). */
export interface Route { role: string; vendor: Vendor; model: string | null; effort: string | null }

export const ROLE_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
export const DEFAULT_ROLE = 'general-engineer';
export const REVIEWER_ROLE = 'reviewer';
export const ORCHESTRATOR_ROLE = 'orchestrator';

export const BUILTIN_ROLES: readonly Role[] = [
  {
    name: DEFAULT_ROLE,
    title: '通用工程师',
    description: 'Implements the assigned work in its own worktree: writes the code and its tests, runs the checks, and reports what changed and how it was verified.',
    writablePaths: [], maxAutonomy: 'full', doneCommands: [],
    review: { enabled: true, vendor: 'other', role: REVIEWER_ROLE },
  },
  {
    name: REVIEWER_ROLE,
    title: '审查者',
    description: "Reviews another node's finished work against its goal. Looks for real defects (wrong behaviour, missing cases, broken interfaces), proves each serious one with a failing check, and leaves everything else as comments.",
    writablePaths: [], maxAutonomy: 'edits', doneCommands: [],
    review: { enabled: false, vendor: 'other', role: REVIEWER_ROLE },
  },
  {
    name: ORCHESTRATOR_ROLE,
    title: '主控',
    description: "Plan the smallest graph that does the job: split only where parts can be built and checked independently, keep each feature's interface and logic in one node, and say in each node's goal what done looks like.",
    writablePaths: [], maxAutonomy: 'full', doneCommands: [],
    review: { enabled: false, vendor: 'other', role: REVIEWER_ROLE },
  },
];

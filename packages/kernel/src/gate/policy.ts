import { isBuildArtefact } from '../git/git.js';
import { pathMatches } from '../registry/globs.js';

export interface PolicyInput {
  files: string[]; writablePaths: string[]; ownPaths: string[];
  foreign: { key: string; pattern: string }[]; caseInsensitive: boolean; roleName: string;
}
export interface PolicyViolation { file: string; rule: 'not_writable' | 'owned_by'; owner?: string; pattern?: string }

const MAX_LINES = 50;

/** Repo-relative, forward-slash form of a changed file (Windows separators and a leading `./` are dropped). */
const repoPath = (f: string): string => f.replace(/\\/g, '/').replace(/^(\.\/)+/, '');

/** Changed files that a role may not write, or that another node holds a live path lease on. */
export function checkPolicy(i: PolicyInput): PolicyViolation[] {
  const out: PolicyViolation[] = [];
  const ci = i.caseInsensitive;
  for (const raw of i.files) {
    const file = repoPath(raw);
    if (file.length === 0 || isBuildArtefact(file)) continue;
    const owner = i.foreign.find((f) => pathMatches(f.pattern, file, ci));
    if (owner && !i.ownPaths.some((p) => pathMatches(p, file, ci))) {
      out.push({ file, rule: 'owned_by', owner: owner.key, pattern: owner.pattern });
    }
    if (i.writablePaths.length > 0 && !i.writablePaths.some((p) => pathMatches(p, file, ci))) {
      out.push({ file, rule: 'not_writable' });
    }
  }
  return out;
}

export function renderPolicyEvidence(v: PolicyViolation[], roleName: string, writablePaths: string[]): string {
  const line = (x: PolicyViolation): string => x.rule === 'owned_by'
    ? `- ${x.file}: owned by node "${x.owner}" (${x.pattern}). Undo your change to it, or ask its owner with channel_ask.`
    : `- ${x.file}: your role "${roleName}" may only change files matching ${writablePaths.join(', ')}. Undo your change to it.`;
  const lines = v.slice(0, MAX_LINES).map(line);
  if (v.length > MAX_LINES) lines.push(`… and ${v.length - MAX_LINES} more`);
  return ["The kernel's ownership and permission check failed:", ...lines].join('\n');
}

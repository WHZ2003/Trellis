import { globToRegExp, normalizeGlob } from '../memory/match.js';
import type { Owns } from './types.js';

export const INTERFACE_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
const MAX_ITEMS = 20;
const WILD = /[*?[{]/;

/** Sentences for the planner; empty when `owns` is valid (or absent). */
export function ownsErrors(label: string, owns: unknown): string[] {
  if (owns === undefined || owns === null) return [];
  if (typeof owns !== 'object' || Array.isArray(owns)) return [`${label}: owns must be an object like { paths: [...], interfaces: [...] }.`];
  const o = owns as Record<string, unknown>;
  const errs: string[] = [];
  for (const [field, what] of [['paths', 'path glob'], ['interfaces', 'interface tag']] as const) {
    const v = o[field];
    if (v === undefined) continue;
    if (!Array.isArray(v)) { errs.push(`${label}: owns.${field} must be an array of strings.`); continue; }
    if (v.length > MAX_ITEMS) errs.push(`${label}: owns.${field} has ${v.length} items; at most ${MAX_ITEMS} are allowed.`);
    for (const item of v) {
      if (typeof item !== 'string') { errs.push(`${label}: owns.${field} entries must be strings.`); continue; }
      if (field === 'paths' ? normalizeGlob(item) === null : !INTERFACE_RE.test(item)) {
        errs.push(field === 'paths'
          ? `${label}: owns path "${item}" is not a repo-relative glob (no absolute paths, drive letters or ".." segments).`
          : `${label}: owns interface "${item}" is not a valid ${what} (letters, digits and . _ : / -, at most 64 characters, starting with a letter or digit).`);
      }
    }
  }
  return errs;
}

/** Normalized, de-duplicated ownership. Call only after `ownsErrors` returned nothing. */
export function cleanOwns(owns: unknown): Owns {
  const o = (owns && typeof owns === 'object' ? owns : {}) as Record<string, unknown>;
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const paths = [...new Set(list(o.paths).map((p) => normalizeGlob(p)).filter((p): p is string => p !== null))];
  return { paths, interfaces: [...new Set(list(o.interfaces))] };
}

function prep(g: string, ci: boolean): string | null {
  const n = normalizeGlob(g);
  return n === null ? null : ci ? n.toLowerCase() : n;
}
function regexFor(glob: string, ci: boolean): RegExp {
  return new RegExp(globToRegExp(glob).source, ci ? 'i' : '');
}

/** Does `glob` match the repo path `file`? Both are normalized to forward slashes first. */
export function pathMatches(glob: string, file: string, caseInsensitive: boolean): boolean {
  const g = normalizeGlob(glob);
  const f = normalizeGlob(file);
  if (g === null || f === null) return false;
  return regexFor(g, caseInsensitive).test(f);
}

const EXT_ONLY = /^\*\.([^*?[\]{}.\/]+)$/;

/**
 * Conservative overlap of two path globs: when unsure it says they overlap. A plain path (no wildcard) is one file: it
 * overlaps the other side exactly when that side matches it.
 */
export function globsOverlap(a: string, b: string, caseInsensitive: boolean): boolean {
  const x = prep(a, caseInsensitive);
  const y = prep(b, caseInsensitive);
  if (x === null || y === null) return false;
  if (x === y || x === '**' || y === '**') return true;
  const lit = (g: string): boolean => !WILD.test(g);
  if (lit(x)) return regexFor(y, caseInsensitive).test(x);
  if (lit(y)) return regexFor(x, caseInsensitive).test(y);
  const split = (g: string): { prefix: string[]; rest: string[] } => {
    const segs = g.split('/');
    const i = segs.findIndex((s) => WILD.test(s));
    return i < 0 ? { prefix: segs, rest: [] } : { prefix: segs.slice(0, i), rest: segs.slice(i) };
  };
  const sa = split(x);
  const sb = split(y);
  const isPrefix = (p: string[], q: string[]): boolean => p.length <= q.length && p.every((s, i) => s === q[i]);
  if (!isPrefix(sa.prefix, sb.prefix) && !isPrefix(sb.prefix, sa.prefix)) return false;
  if (sa.rest.length === 1 && sb.rest.length === 1) {
    const ea = EXT_ONLY.exec(sa.rest[0]!)?.[1];
    const eb = EXT_ONLY.exec(sb.rest[0]!)?.[1];
    if (ea !== undefined && eb !== undefined && ea !== eb) return false;
  }
  return true;
}

import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentEvent } from '../core/types.js';
import type { CodeRef, MatchKind, Triggers } from './types.js';

const WIN = process.platform === 'win32';
const MAX_REF_BYTES = 2 * 1024 * 1024;
const IDENT_CHAR = '[A-Za-z0-9_$]';

/**
 * Normalizes a path to a forward-slash path relative to the first root that contains it. A relative path resolves
 * against roots[0] (the node's cwd). Returns null for paths outside every root, for `..` escapes and for a root itself.
 */
export function toRepoPath(p: string, roots: string[]): string | null {
  if (typeof p !== 'string' || p.trim() === '' || roots.length === 0) return null;
  let input = p;
  if (!WIN && !path.isAbsolute(input)) input = input.replace(/\\/g, '/');
  const abs = path.resolve(roots[0]!, input);
  for (const root of roots) {
    const rel = path.relative(path.resolve(root), abs);
    if (rel === '') return null;
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
    return rel.split(path.sep).join('/');
  }
  return null;
}

/** Key for comparing repo paths: lower-cased on Windows. */
export function pathKey(rel: string): string {
  return WIN ? rel.toLowerCase() : rel;
}

/**
 * A glob as a forward-slash path relative to the repository: backslashes become slashes and leading `./` goes.
 * Null for an empty glob, an absolute path (`/x`, `C:/x`) or one with a `..` segment.
 */
export function normalizeGlob(g: string): string | null {
  if (typeof g !== 'string') return null;
  let s = g.trim().replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  if (s === '' || s.startsWith('/') || /^[A-Za-z]:/.test(s)) return null;
  if (s.split('/').includes('..')) return null;
  return s;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&');
}

/**
 * Converts a glob to an anchored RegExp. `**` spans directories, `*` and `?` stay within one, `{a,b}` alternates.
 * Case-insensitive on Windows.
 */
export function globToRegExp(glob: string): RegExp {
  let g = glob.replace(/\\/g, '/');
  if (g.startsWith('./')) g = g.slice(2);
  let out = '';
  let depth = 0;
  for (let i = 0; i < g.length; i++) {
    const ch = g[i]!;
    if (ch === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') { out += '(?:.*/)?'; i += 2; } else { out += '.*'; i += 1; }
      } else out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else if (ch === '{') { out += '(?:'; depth++; }
    else if (ch === '}' && depth > 0) { out += ')'; depth--; }
    else if (ch === ',' && depth > 0) out += '|';
    else out += escapeRe(ch);
  }
  while (depth-- > 0) out += ')';
  return new RegExp(`^${out}$`, WIN ? 'i' : '');
}

export interface Touch { paths: string[]; text: string }

const PATH_EXT = /\.\w{1,8}$/;
function pathLike(tok: string): boolean {
  return tok.includes('/') || tok.includes('\\') || PATH_EXT.test(tok);
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function uniq<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

function pathsFromCommand(command: string, roots: string[]): string[] {
  const out: string[] = [];
  for (const raw of command.split(/\s+/)) {
    const tok = raw.replace(/^["'`(]+/, '').replace(/["'`);,]+$/, '');
    if (!tok || !pathLike(tok)) continue;
    const rel = toRepoPath(tok, roots);
    if (rel) out.push(rel);
  }
  return out;
}

/**
 * Extracts what a tool call touches: repo-relative paths and searchable text. Handles Claude tools (Read, Edit, Write,
 * MultiEdit, NotebookEdit, Grep, Glob, Bash, PowerShell) and Codex tools (shell, apply_patch). Unknown tool or
 * malformed input gives null; never throws.
 */
export function touchFromTool(tool: string, input: unknown, roots: string[]): Touch | null {
  if (typeof input !== 'object' || input === null) return null;
  const i = input as Record<string, unknown>;
  try {
    switch (tool) {
      case 'Read': case 'Edit': case 'Write': case 'MultiEdit': case 'NotebookEdit': {
        const f = str(tool === 'NotebookEdit' ? i.notebook_path : i.file_path);
        if (!f) return null;
        const rel = toRepoPath(f, roots);
        return { paths: rel ? [rel] : [], text: '' };
      }
      case 'Grep': case 'Glob': {
        const parts = [str(i.pattern), tool === 'Grep' ? str(i.glob) : null].filter((x): x is string => x !== null);
        const p = str(i.path);
        const rel = p ? toRepoPath(p, roots) : null;
        if (parts.length === 0 && !p) return null;
        return { paths: rel ? [rel] : [], text: parts.join(' ') };
      }
      case 'Bash': case 'PowerShell': case 'shell': {
        const cmd = Array.isArray(i.command) ? i.command.filter((x) => typeof x === 'string').join(' ') : str(i.command);
        if (!cmd) return null;
        return { paths: uniq(pathsFromCommand(cmd, roots)), text: cmd };
      }
      case 'apply_patch': {
        if (!Array.isArray(i.paths)) return null;
        const paths = i.paths.map((x) => (typeof x === 'string' ? toRepoPath(x, roots) : null)).filter((x): x is string => x !== null);
        return { paths: uniq(paths), text: '' };
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/** tool_call events go through touchFromTool; file_change events touch their own path; everything else is null. */
export function touchFromEvent(e: AgentEvent, roots: string[]): Touch | null {
  if (e.kind === 'tool_call') return touchFromTool(e.name, e.input, roots);
  if (e.kind === 'file_change') {
    const rel = toRepoPath(e.path, roots);
    return rel ? { paths: [rel], text: '' } : null;
  }
  return null;
}

/** Path-like fragments (with a slash or an extension) in brief text; the text itself is kept for symbol/keyword matching. */
export function touchFromText(text: string, roots: string[]): Touch {
  const paths: string[] = [];
  for (const m of text.matchAll(/[A-Za-z0-9_@.$\-/\\]+/g)) {
    const tok = m[0].replace(/\.+$/, '');
    if (!tok || !pathLike(tok)) continue;
    const rel = toRepoPath(tok, roots);
    if (rel) paths.push(rel);
  }
  return { paths: uniq(paths), text };
}

/** Whether `sym` occurs in the text as a whole identifier (not inside a longer one). */
export function wholeWord(haystack: string, sym: string): boolean {
  if (!sym) return false;
  return new RegExp(`(?<!${IDENT_CHAR})${escapeRe(sym)}(?!${IDENT_CHAR})`).test(haystack);
}

const GLOB_CHARS = /[*?{}[\]]/;

/**
 * The paths under a trigger meant as a directory: one ending in `/` (`src/auth/`, `src/*\/`), or a plain path with no
 * glob characters and no file extension (`src/auth`). Null for any other trigger.
 */
function underDirectory(glob: string): RegExp | null {
  let g = glob.replace(/\\/g, '/');
  if (g.startsWith('./')) g = g.slice(2);
  if (g.endsWith('/')) return g === '/' ? null : globToRegExp(`${g}**`);
  if (g === '' || GLOB_CHARS.test(g) || PATH_EXT.test(g.slice(g.lastIndexOf('/') + 1))) return null;
  return globToRegExp(`${g}/**`);
}

/**
 * Path globs hitting any touched path give 'path'; a symbol occurring as a whole word in the text or a path gives
 * 'symbol'; a case-insensitive keyword in the text gives 'keyword'. A glob without a slash also matches basenames, and a
 * directory-style trigger (see underDirectory) matches that directory and every path under it.
 */
export function matchTriggers(t: Triggers, touch: Touch): MatchKind | null {
  for (const glob of t.paths) {
    const re = globToRegExp(glob);
    const bare = !glob.includes('/');
    const dir = underDirectory(glob);
    for (const p of touch.paths) {
      if (re.test(p)) return 'path';
      if (bare && re.test(p.slice(p.lastIndexOf('/') + 1))) return 'path';
      if (dir && (dir.test(p) || dir.test(`${p}/`))) return 'path';
    }
  }
  const hay = [touch.text, ...touch.paths].join('\n');
  for (const s of t.symbols) if (wholeWord(hay, s)) return 'symbol';
  const lower = touch.text.toLowerCase();
  for (const k of t.keywords) if (k && lower.includes(k.toLowerCase())) return 'keyword';
  return null;
}

/** Backtick spans, dotted identifiers (a.b.c) and identifiers followed by `(`; deduplicated in first-seen order. */
export function codeTokens(text: string): string[] {
  const found: { at: number; tok: string }[] = [];
  for (const m of text.matchAll(/`([^`]+)`/g)) {
    const tok = m[1]!.trim();
    if (tok) found.push({ at: m.index!, tok });
  }
  const dotted = /(?<![\w$])[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+/g;
  const call = /(?<![\w$.])[A-Za-z_$][\w$]*(?=\()/g;
  for (const re of [dotted, call]) for (const m of text.matchAll(re)) found.push({ at: m.index!, tok: m[0] });
  found.sort((a, b) => a.at - b.at);
  return uniq(found.map((f) => f.tok));
}

function normalizeText(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Identity of a correction's wrong statement: sorted code tokens joined by '|', or the normalized text if none. */
export function correctionKey(wrong: string): string {
  const toks = codeTokens(wrong);
  return toks.length > 0 ? [...toks].sort().join('|') : normalizeText(wrong);
}

/**
 * Precomputes a correction's token lists once; the returned function tests text the way conflictsWithCorrection does
 * (mentions the wrong statement but not the right one).
 */
export function correctionMatcher(c: { wrong: string; right: string }): (text: string) => boolean {
  const wt = codeTokens(c.wrong);
  const rt = codeTokens(c.right);
  const compile = (own: string[], other: string[], full: string): ((text: string) => boolean) => {
    const only = own.filter((x) => !other.includes(x));
    if (only.length > 0) {
      const res = only.map((tok) => new RegExp(`(?<!${IDENT_CHAR})${escapeRe(tok)}(?!${IDENT_CHAR})`));
      return (text) => res.some((re) => re.test(text));
    }
    if (own.length > 0) return () => false;
    const f = normalizeText(full);
    return (text) => f !== '' && normalizeText(text).includes(f);
  };
  const mentionsWrong = compile(wt, rt, c.wrong);
  const mentionsRight = compile(rt, wt, c.right);
  return (text) => mentionsWrong(text) && !mentionsRight(text);
}

/** True when text mentions the wrong statement of a correction but not the right one. */
export function conflictsWithCorrection(text: string, c: { wrong: string; right: string }): boolean {
  return correctionMatcher(c)(text);
}

function lastSegment(symbol: string): string {
  const i = symbol.lastIndexOf('.');
  return i >= 0 ? symbol.slice(i + 1) : symbol;
}

/**
 * Hash of the line that defines the symbol's last dotted segment (first line where it appears as a whole word followed
 * by `(`, `=`, `:` or `<`), with whitespace normalized. Null when there is no such line.
 */
export function signatureHash(fileText: string, symbol: string): string | null {
  const seg = lastSegment(symbol);
  if (!seg) return null;
  const re = new RegExp(`(?<!${IDENT_CHAR})${escapeRe(seg)}(?!${IDENT_CHAR})\\s*[(=:<]`);
  for (const line of fileText.split(/\r?\n/)) {
    if (re.test(line)) {
      const norm = line.trim().replace(/\s+/g, ' ');
      return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 16);
    }
  }
  return null;
}

function refHolds(text: string, ref: CodeRef): boolean {
  if (!wholeWord(text, lastSegment(ref.symbol))) return false;
  if (ref.sigHash) return signatureHash(text, ref.symbol) === ref.sigHash;
  return true;
}

/** The first 2 MiB of a regular file under root as UTF-8; null when it is missing, unreadable or not a regular file. */
async function readRefText(root: string, file: string): Promise<string | null> {
  try {
    const fh = await fs.open(path.resolve(root, file), 'r');
    try {
      const st = await fh.stat();
      if (!st.isFile()) return null;
      const buf = Buffer.allocUnsafe(Math.min(st.size, MAX_REF_BYTES));
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/** readRefText for callers that cannot await (same result). */
function readRefTextSync(root: string, file: string): string | null {
  try {
    const fd = fsSync.openSync(path.resolve(root, file), 'r');
    try {
      const st = fsSync.fstatSync(fd);
      if (!st.isFile()) return null;
      const buf = Buffer.allocUnsafe(Math.min(st.size, MAX_REF_BYTES));
      const n = fsSync.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString('utf8');
    } finally {
      fsSync.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Whether the referenced regular file exists, still contains the symbol, and (if recorded) still has the same signature line. */
export async function checkCodeRef(root: string, ref: CodeRef): Promise<boolean> {
  const text = await readRefText(root, ref.file);
  return text !== null && refHolds(text, ref);
}

/** checkCodeRef for callers that cannot await (same result). */
export function checkCodeRefSync(root: string, ref: CodeRef): boolean {
  const text = readRefTextSync(root, ref.file);
  return text !== null && refHolds(text, ref);
}

/**
 * The code refs pinned again to the files under root (the user restored or edited the entry): a ref whose file holds the
 * symbol's signature line gets that line's hash; a ref that never had a hash stays as it is while the symbol still occurs;
 * every other ref (file gone, symbol or signature line gone) is dropped.
 */
export function repinCodeRefs(root: string, refs: CodeRef[]): CodeRef[] {
  const texts = new Map<string, string | null>();
  const out: CodeRef[] = [];
  for (const r of refs) {
    if (!texts.has(r.file)) texts.set(r.file, readRefTextSync(root, r.file));
    const text = texts.get(r.file);
    if (text === null || text === undefined) continue;
    const sigHash = signatureHash(text, r.symbol);
    if (sigHash !== null) out.push({ file: r.file, symbol: r.symbol, sigHash });
    else if (!r.sigHash && wholeWord(text, lastSegment(r.symbol))) out.push({ file: r.file, symbol: r.symbol });
  }
  return out;
}

const SECRET_PATTERNS = [
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/,
  /API_KEY\s*=\s*\S+/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

/** Heuristic: text that looks like it contains an API key, token or private key. Ordinary prose does not match. */
export function looksSecret(text: string): boolean {
  return SECRET_PATTERNS.some((re) => re.test(text));
}

/** The text with every part that looksSecret would flag replaced by `[redacted]`; text without secrets comes back unchanged. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`), '[redacted]');
  return out;
}

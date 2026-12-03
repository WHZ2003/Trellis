import type { MemoryEntry } from './types.js';

export const CORE_MAX_TOKENS = 2000;
export const INJECT_MAX_CHARS = 4000;
export const INJECT_MAX_ENTRIES = 5;
export const BRIEF_MEMORY_MAX_CHARS = 6000;

/** Rough token count: every non-ASCII character counts 1, ASCII counts 1 per 4 characters (rounded up). */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) < 128) ascii++;
    else other++;
  }
  return other + Math.ceil(ascii / 4);
}

/** The trust label every rendered entry carries, so a reader can tell user-confirmed entries from agent notes. */
export function trustLabel(e: MemoryEntry): string {
  if (e.trust === 'user_verified') return '(verified by the user)';
  if (e.trust === 'provisional') return '(provisional, not verified by the user)';
  return `(written by node ${e.source.nodeKey ?? 'unknown'}, not verified by the user)`;
}

function appliesTo(e: MemoryEntry): string {
  const parts: string[] = [];
  if (e.triggers.paths.length > 0) parts.push(`paths ${e.triggers.paths.join(', ')}`);
  if (e.triggers.symbols.length > 0) parts.push(`symbols ${e.triggers.symbols.join(', ')}`);
  return parts.join('; ');
}

/** Plain-text rendering of one entry: id, trust label, then the content for its type. */
export function renderEntry(e: MemoryEntry): string {
  const head = `[${e.id}] ${trustLabel(e)}`;
  const lines: string[] = [];
  if (e.type === 'correction' && e.correction) {
    lines.push(`${head} ${e.title}`, `Not: ${e.correction.wrong}`, `Instead: ${e.correction.right}`);
    const ap = appliesTo(e);
    if (ap) lines.push(`Applies to: ${ap}`);
  } else if (e.type === 'decision' && e.decision) {
    lines.push(`${head} ${e.title}`, `Topic: ${e.decision.topic}`, `Owner: ${e.decision.owner}`,
      `Interface: ${e.decision.signature}`, `Why: ${e.decision.rationale}`);
  } else {
    lines.push(`${head} ${e.title}`);
    if (e.body) lines.push(e.body);
  }
  return lines.join('\n');
}

const idNum = (id: string): number => Number(id.slice(1)) || 0;

const CORE_RULES = [
  'Shared memory rules (from the Trellis kernel):',
  '- Entries marked "verified by the user" are corrections the user confirmed. They override what you read in code, docs or your own memory.',
  '- Entries written by nodes are not verified by the user. Treat them as notes from colleagues.',
  '- Before relying on something listed in the correction index, read it with memory_get. Search with memory_search when unsure.',
  '- Record facts and interface decisions other nodes need with memory_write. Never write that the user said or confirmed something.',
].join('\n');

function indexLine(e: MemoryEntry): string {
  const paths = e.triggers.paths.slice(0, 3);
  return `- ${e.id}: ${e.title} [paths: ${paths.length > 0 ? paths.join(', ') : 'none'}]`;
}

/**
 * The always-present memory block: fixed rules, pinned entries, then a one-line index of corrections ordered by id.
 * Deterministic. Over CORE_MAX_TOKENS the oldest index lines are dropped and the last line says how many.
 */
export function renderCore(pinned: MemoryEntry[], corrections: MemoryEntry[]): string {
  const pins = [...pinned].sort((a, b) => idNum(a.id) - idNum(b.id) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const sorted = [...corrections].sort((a, b) => idNum(a.id) - idNum(b.id));
  const blocks = [CORE_RULES];
  if (pins.length > 0) blocks.push(['Pinned memory:', pins.map(renderEntry).join('\n\n')].join('\n'));
  if (sorted.length === 0) return blocks.join('\n\n');
  const head = blocks.join('\n\n') + '\n\nCorrection index:\n';
  const lines = sorted.map(indexLine);
  const full = head + lines.join('\n');
  if (estimateTokens(full) <= CORE_MAX_TOKENS) return full;
  const moreLine = (n: number): string => `- … and ${n} more (use memory_search)`;
  let used = estimateTokens(head) + estimateTokens(moreLine(lines.length)) + 1;
  let keep = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const cost = estimateTokens(lines[i]!) + 1;
    if (used + cost > CORE_MAX_TOKENS) break;
    used += cost;
    keep++;
  }
  const kept = lines.slice(lines.length - keep);
  return head + [...kept, moreLine(lines.length - keep)].join('\n');
}

/** An intro line followed by entries, never longer than INJECT_MAX_CHARS. '' when there are no entries. */
export function renderInjection(entries: MemoryEntry[], intro: string): string {
  if (entries.length === 0) return '';
  const max = INJECT_MAX_CHARS;
  let out = intro;
  for (let i = 0; i < entries.length; i++) {
    const text = renderEntry(entries[i]!);
    const next = `${out}\n\n${text}`;
    if (next.length <= max) { out = next; continue; }
    if (i === 0) {
      const room = max - out.length - 2;
      if (room <= 1) return out.slice(0, max);
      return `${out}\n\n${text.slice(0, room - 1)}…`;
    }
    break;
  }
  return out.length > max ? out.slice(0, max) : out;
}

/**
 * Body of the "Relevant memory" section of a first prompt: corrections, then decisions, in the order given (earlier means
 * higher priority). Later entries are dropped to fit BRIEF_MEMORY_MAX_CHARS, with a closing line saying how many.
 */
export function renderBriefMemory(corrections: MemoryEntry[], decisions: MemoryEntry[]): string {
  const total = corrections.length + decisions.length;
  if (total === 0) return 'None.';
  const parts = [
    { title: 'Corrections', items: corrections.map(renderEntry) },
    { title: 'Decisions', items: decisions.map(renderEntry) },
  ].filter((p) => p.items.length > 0);
  const compose = (counts: number[], omitted: number): string => {
    const blocks = parts.map((p, i) => ({ p, n: counts[i]! })).filter((x) => x.n > 0)
      .map((x) => `${x.p.title}:\n${x.p.items.slice(0, x.n).join('\n\n')}`);
    if (omitted > 0) blocks.push(`… and ${omitted} more not shown (use memory_search).`);
    return blocks.join('\n\n');
  };
  const whole = compose(parts.map((p) => p.items.length), 0);
  if (whole.length <= BRIEF_MEMORY_MAX_CHARS) return whole;
  const reserve = 80;
  const counts = parts.map(() => 0);
  let used = 0;
  let shown = 0;
  outer: for (let pi = 0; pi < parts.length; pi++) {
    for (const item of parts[pi]!.items) {
      const cost = item.length + 2 + (counts[pi] === 0 ? parts[pi]!.title.length + 3 : 0);
      if (used + cost > BRIEF_MEMORY_MAX_CHARS - reserve) break outer;
      used += cost;
      counts[pi]!++;
      shown++;
    }
  }
  return compose(counts, total - shown);
}

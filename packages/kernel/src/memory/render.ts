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

const QUOTE = '    | ';

/**
 * One labelled free-text field. In entries not verified by the user every line is prefixed, so agent text can never
 * start a line at column 0 and imitate a kernel-written header; runs of blank lines collapse into one.
 */
function field(label: string, text: string, verified: boolean): string {
  if (verified) return `${label}: ${text}`;
  const out: string[] = [];
  let blank = false;
  text.split(/\r?\n/).forEach((l, i) => {
    const prefix = i === 0 ? `${QUOTE}${label}: ` : QUOTE;
    if (l.trim() === '' && i > 0) {
      if (!blank) out.push(QUOTE.trimEnd());
      blank = true;
      return;
    }
    blank = false;
    out.push(`${prefix}${l}`);
  });
  return out.join('\n');
}

/**
 * Plain-text rendering of one entry. The first line (id, type, trust label) is written by the kernel only; the fields
 * below it are data, and for entries not verified by the user every line of them is quoted with a prefix.
 */
export function renderEntry(e: MemoryEntry): string {
  const verified = e.trust === 'user_verified';
  const lines: string[] = [`[${e.id}] ${e.type} ${trustLabel(e)}`, field('Title', e.title, verified)];
  if (e.type === 'correction' && e.correction) {
    lines.push(field('Not', e.correction.wrong, verified), field('Instead', e.correction.right, verified));
    const ap = appliesTo(e);
    if (ap) lines.push(field('Applies to', ap, verified));
  } else if (e.type === 'decision' && e.decision) {
    lines.push(field('Topic', e.decision.topic, verified), field('Owner', e.decision.owner, verified),
      field('Interface', e.decision.signature, verified), field('Why', e.decision.rationale, verified));
  } else if (e.body) {
    lines.push(field('Body', e.body, verified));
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
 * The always-present memory block: fixed rules, pinned entries (in id order, while they fit), then a one-line index of
 * corrections ordered by id. Deterministic and always within CORE_MAX_TOKENS: pinned entries that do not fit become one
 * "more pinned" line, and the oldest index lines are dropped with a closing "more" line.
 */
export function renderCore(pinned: MemoryEntry[], corrections: MemoryEntry[]): string {
  const byId = (a: MemoryEntry, b: MemoryEntry): number => idNum(a.id) - idNum(b.id) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const pins = [...pinned].sort(byId).map(renderEntry);
  const lines = [...corrections].sort(byId).map(indexLine);
  const cost = (t: string): number => estimateTokens(t) + 1;
  const pinMore = (n: number): string => `- … and ${n} more pinned entries (use memory_get)`;
  const idxMore = (n: number): string => `- … and ${n} more (use memory_search)`;
  let used = cost(CORE_RULES);
  const sections = [CORE_RULES];

  if (pins.length > 0) {
    const total = pins.reduce((n, p) => n + cost(p), cost('Pinned memory:'));
    let kept = pins.length;
    if (used + total > CORE_MAX_TOKENS) {
      kept = 0;
      let u = used + cost('Pinned memory:') + cost(pinMore(pins.length));
      for (const p of pins) {
        if (u + cost(p) > CORE_MAX_TOKENS) break;
        u += cost(p);
        kept++;
      }
    }
    const shown = pins.slice(0, kept);
    if (kept < pins.length) shown.push(pinMore(pins.length - kept));
    if (shown.length > 0 && (kept > 0 || used + cost('Pinned memory:') + cost(shown[0]!) <= CORE_MAX_TOKENS)) {
      const block = ['Pinned memory:', shown.join('\n\n')].join('\n');
      sections.push(block);
      used += cost(block) + 1;
    }
  }

  if (lines.length > 0) {
    const heading = 'Correction index:';
    const room = CORE_MAX_TOKENS - used - cost(heading);
    let keep = 0;
    let u = cost(idxMore(lines.length));
    for (let i = lines.length - 1; i >= 0; i--) {
      if (u + cost(lines[i]!) > room) break;
      u += cost(lines[i]!);
      keep++;
    }
    const kept = lines.slice(lines.length - keep);
    if (keep < lines.length) kept.push(idxMore(lines.length - keep));
    if (keep > 0 || u <= room) sections.push([heading, ...kept].join('\n'));
  }
  return sections.join('\n\n');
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

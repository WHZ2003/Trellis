import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AgentEvent, NodeRecord } from '../core/types.js';
import { HOOK_TOOLS } from '../adapters/claude/command.js';
import type { InterjectResult } from '../adapters/session.js';
import { tag } from '../graph/prompts.js';
import type { ToolReply } from '../mcp/toolServer.js';
import type { Db } from '../store/db.js';
import { appendEvent, getNode, listNodes, recordMetric } from '../store/repo.js';
import { CURATOR_BUDGET_MS, proposeMerges } from './curator.js';
import { endTaskMemory, markStale, quarantineNodes, recheckProjectEntries } from './lifecycle.js';
import {
  codeTokens, correctionMatcher, looksSecret, signatureHash, toRepoPath, touchFromEvent, touchFromText, touchFromTool, type Touch,
} from './match.js';
import {
  INJECT_MAX_CHARS, INJECT_MAX_ENTRIES, renderBriefMemory, renderCore, renderEntry, renderInjection, trustLabel,
} from './render.js';
import { conflictText, selectCore, selectForBrief, selectForTouch, seenKey, stillInjectable, type MemoryScope } from './select.js';
import {
  createProposal, getEntry, insertEntry, insertVersion, listEntries, promoteEntry, recordRead, MemoryTrustError, type NewEntry,
} from './store.js';
import type { CodeRef, Drafter, EntryType, MatchKind, MemoryEntry, ReadVia, Triggers } from './types.js';

export interface MemoryToolHandlers {
  search(nodeId: string, a: { query: string; type?: EntryType; limit?: number }): Promise<ToolReply>;
  get(nodeId: string, a: { id: string }): Promise<ToolReply>;
  write(nodeId: string, a: MemoryWriteArgs): Promise<ToolReply>;
}
export interface MemoryWriteArgs {
  type: 'fact' | 'note' | 'decision'; title: string; body: string;
  paths?: string[]; symbols?: string[]; keywords?: string[];
  codeRefs?: { file: string; symbol: string }[];
  topic?: string; signature?: string; rationale?: string;
  /** Writes a new version of one of the writer's own entries (decisions: only the owner may). */
  supersedes?: string;
  /** Proposes that someone else's entry be invalidated; the user decides. */
  invalidates?: { id: string; reason: string };
}
export interface MemoryRun {
  readonly coreText: string;
  /** `<dataDir>/memory/<taskId>/core.md`, holding coreText; null when it could not be written (a notice says so). */
  readonly coreFile: string | null;
  /**
   * The [from: kernel] memory section that follows a node's first prompt; records the reads and one memory_injected
   * event and makes the selected entries the node's seen set. '' when nothing was selected.
   */
  startSection(node: NodeRecord, spec: { text: string; relatedKeys: string[] }): Promise<string>;
  /** Reply body for a Claude hook (PreToolUse, SessionStart after a compaction); {} when there is nothing to say. Never throws. */
  hook(nodeId: string, body: unknown): Promise<Record<string, unknown>>;
  /** A node's events from the executor: a Codex touch is steered into the turn or kept pending. Never throws. */
  observe(nodeId: string, e: AgentEvent): void;
  /** Memory text waiting to ride on a tool reply (taking it clears it); null when there is none. */
  takePending(nodeId: string): string | null;
  /** Resolves when all queued observe work has finished (a test seam). */
  idle(): Promise<void>;
  readonly tools: MemoryToolHandlers & {
    /** `decision_confirm`: the owner's parent turns a provisional decision into an agent decision, with evidence. */
    confirm(nodeId: string, a: { id: string; evidence: string; codeRefs?: { file: string; symbol: string }[] }): Promise<ToolReply>;
  };
  /**
   * Stores the answer of a forked session as a provisional decision of `ownerNodeId` (scope graph), after the same
   * limit, secret and conflict checks as memory_write. `heldBy` is the user correction it conflicts with (the entry is
   * stored as needs_recheck for the user to decide).
   */
  writeProvisional(ownerNodeId: string, d: { topic: string; signature: string; body: string; rationale: string }):
    { entry: MemoryEntry; heldBy?: string } | { error: string };
  /**
   * A child merged as done: re-checks code refs of the changed files and promotes the child's provisional decisions
   * whose signature function is defined in a changed file (read from the parent's worktree).
   */
  childMerged(nodeId: string, changedFiles: string[], doneCommands?: string[]): void;
  quarantine(nodeIds: string[]): void;
  /**
   * The task has ended: archives its graph entries (and, when interactive, opens the promote proposal), then, only for an
   * interactive ending that was not canceled or stopped and with a drafter, runs the curator within CURATOR_BUDGET_MS,
   * stopping when the run's signal aborts. Runs once; never throws.
   */
  end(o: { interactive: boolean; canceled: boolean }): Promise<void>;
}

export interface MemoryRunDeps {
  db: Db; taskId: string; repoPath: string; dataDir: string;
  steer?: (nodeId: string, text: string) => InterjectResult;
  notice: (text: string) => void; drafter?: Drafter;
  /** The run's abort signal (the user's cancel, Ctrl+C, the service shutting down): it stops the end-of-task curator. */
  signal?: AbortSignal;
}

const LIMITS = { title: 200, body: 8000, items: 20, item: 300, topic: 200, signature: 1000, rationale: 8000, reason: 2000 };
const SEARCH_DEFAULT = 10;
const SEARCH_MAX = 50;
const MAX_REF_BYTES = 2 * 1024 * 1024;
const PAGE = 1000;
const HOOK_TOOL_SET = new Set(HOOK_TOOLS.split(', '));
const STEER_INTRO = '[from: kernel] Shared memory for what you are working on:';
const HOOK_INTRO = '[from: kernel] Shared memory for what you are about to use:';

const fail = (text: string): ToolReply => ({ ok: false, text });
const keyOf = (n: NodeRecord): string => n.key ?? n.id.slice(0, 8);
const oneLine = (s: string, max = 120): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const visible = (e: MemoryEntry, taskId: string): boolean => e.scope === 'project' || e.taskId === taskId;

/** The entries of `entries` whose rendering fits renderInjection's limits, in order (the first always counts). */
function fitting(entries: MemoryEntry[], intro: string): MemoryEntry[] {
  const out: MemoryEntry[] = [];
  let len = intro.length;
  for (const e of entries.slice(0, INJECT_MAX_ENTRIES)) {
    len += 2 + renderEntry(e).length;
    if (out.length > 0 && len > INJECT_MAX_CHARS) break;
    out.push(e);
  }
  return out;
}

function listAllVisible(db: Db, taskId: string, f: { types?: EntryType[]; statuses?: MemoryEntry['status'][]; trusts?: MemoryEntry['trust'][] }): MemoryEntry[] {
  const out: MemoryEntry[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = listEntries(db, { ...f, visibleTo: taskId, limit: PAGE, offset });
    out.push(...page);
    if (page.length < PAGE) return out;
  }
}

/** Checks a list of short strings; returns the cleaned list or an error naming the field. */
function strings(name: string, v: unknown): { ok: true; value: string[] } | { ok: false; error: string } {
  if (v === undefined) return { ok: true, value: [] };
  if (!Array.isArray(v)) return { ok: false, error: `${name} must be a list of strings` };
  if (v.length > LIMITS.items) return { ok: false, error: `${name} has more than ${LIMITS.items} items` };
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== 'string') return { ok: false, error: `${name} must be a list of strings` };
    if (x.length > LIMITS.item) return { ok: false, error: `${name} has an item longer than ${LIMITS.item} characters` };
    if (x.trim() !== '') out.push(x.trim());
  }
  return { ok: true, value: out };
}

async function sigHashOf(cwd: string, rel: string, symbol: string): Promise<string | undefined> {
  try {
    const fh = await fsp.open(path.resolve(cwd, rel), 'r');
    try {
      const buf = Buffer.alloc(MAX_REF_BYTES);
      const { bytesRead } = await fh.read(buf, 0, MAX_REF_BYTES, 0);
      return signatureHash(buf.subarray(0, bytesRead).toString('utf8'), symbol) ?? undefined;
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
}

const MAX_CONFIRM_EVIDENCE = 2000;

/** The first identifier of a signature that is followed (after optional spaces) by `(`, `=`, `:` or `<`. */
function signatureSymbol(signature: string): string | null {
  return /(?<![\w$])([A-Za-z_$][\w$]*)\s*[(=:<]/.exec(signature)?.[1] ?? null;
}

function readTextSync(file: string): string | null {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(MAX_REF_BYTES);
      return buf.subarray(0, fs.readSync(fd, buf, 0, MAX_REF_BYTES, 0)).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** The shared length checks of a decision's topic, signature and rationale; an error text or null. */
function decisionProblem(topic: string, signature: string, rationale: string): string | null {
  if (topic === '' || signature === '') return 'a decision needs a topic and a signature';
  if (topic.length > LIMITS.topic) return `topic must be at most ${LIMITS.topic} characters`;
  if (signature.length > LIMITS.signature) return `signature must be at most ${LIMITS.signature} characters`;
  if (rationale.length > LIMITS.rationale) return `rationale must be at most ${LIMITS.rationale} characters`;
  return null;
}

/** Starts the shared-memory service of one run. Writes the core block file at once; every other call is lazy. */
export function startMemoryRun(deps: MemoryRunDeps): MemoryRun {
  const { db, taskId, repoPath } = deps;
  const scope: MemoryScope = { db, taskId, repoPath };
  const seen = new Map<string, Set<string>>();
  /** Entries waiting to ride on a tool reply, by id (re-read and re-checked when taken). */
  const pending = new Map<string, string[]>();
  const chains = new Map<string, Promise<void>>();
  let queued = 0;
  // Claude hook health, per run: hook-eligible tool calls seen, nodes whose hook the kernel received, nodes already told.
  const toolCalls = new Map<string, number>();
  const hookCalls = new Set<string>();
  const noticed = new Set<string>();
  let ended = false;

  const seenOf = (nodeId: string): Set<string> => {
    let s = seen.get(nodeId);
    if (!s) { s = new Set(); seen.set(nodeId, s); }
    return s;
  };

  // Project entries are checked against the repository before the core block is rendered, so it lists only those that hold.
  try {
    const { stale, restored } = recheckProjectEntries(db, repoPath);
    const parts: string[] = [];
    if (stale.length > 0) {
      parts.push(`${stale.join(', ')} ${stale.length === 1 ? 'no longer matches the code and is' : 'no longer match the code and are'} marked for recheck`);
    }
    if (restored.length > 0) {
      parts.push(`${restored.join(', ')} ${restored.length === 1 ? 'matches the code again and is' : 'match the code again and are'} active`);
    }
    if (parts.length > 0) deps.notice(`Trellis rechecked long-term shared memory against the repository: ${parts.join('; ')}.`);
  } catch (e) {
    deps.notice(`Trellis could not recheck long-term shared memory against the repository: ${e instanceof Error ? e.message : String(e)}`);
  }
  const coreText = renderCore(...(() => { const c = selectCore(scope); return [c.pinned, c.corrections] as const; })());
  let coreFile: string | null = path.join(deps.dataDir, 'memory', taskId, 'core.md');
  try {
    fs.mkdirSync(path.dirname(coreFile), { recursive: true });
    fs.writeFileSync(coreFile, coreText, 'utf8');
  } catch (e) {
    coreFile = null; // no turn may point at a file that is not there
    deps.notice(`could not write the shared-memory core file: ${e instanceof Error ? e.message : String(e)}`);
  }

  /** Marks entries seen and records their reads, hit metrics and one memory_injected event. */
  function delivered(node: NodeRecord, via: Exclude<ReadVia, 'search' | 'get'>, items: { entry: MemoryEntry; match: MatchKind | null }[]): void {
    if (items.length === 0) return;
    const s = seenOf(node.id);
    for (const { entry, match } of items) {
      s.add(seenKey(entry));
      recordRead(db, { taskId, nodeId: node.id, entryId: entry.id, version: entry.version, via, match });
      recordMetric(db, { taskId, nodeId: node.id, kind: 'memory_hit', detail: { entryId: entry.id, version: entry.version, via, match } });
    }
    appendEvent(db, node.id, {
      kind: 'memory_injected', via,
      entries: items.map(({ entry }) => ({ id: entry.id, version: entry.version, title: entry.title, trust: entry.trust })),
    });
  }

  const roots = (n: NodeRecord): string[] => [n.cwd, repoPath];

  async function observeWork(nodeId: string, e: AgentEvent): Promise<void> {
    const node = getNode(db, nodeId);
    if (node?.vendor === 'claude') {
      if (e.kind === 'tool_call' && HOOK_TOOL_SET.has(e.name)) toolCalls.set(nodeId, (toolCalls.get(nodeId) ?? 0) + 1);
      if (e.kind === 'turn_completed' && (toolCalls.get(nodeId) ?? 0) > 0 && !hookCalls.has(nodeId) && !noticed.has(nodeId)) {
        noticed.add(nodeId);
        deps.notice(`Trellis memory hooks did not run for node ${keyOf(node)}; corrections reach it only through its brief and the memory tools. `
          + 'Check that hooks are not disabled in your Claude settings (disableAllHooks or allowManagedHooksOnly).');
      }
    }
    if (!node || node.vendor !== 'codex') return;
    const touch = touchFromEvent(e, roots(node));
    if (!touch) return;
    const waitingKeys = new Set<string>();
    for (const id of pending.get(nodeId) ?? []) { const w = getEntry(db, id); if (w) waitingKeys.add(seenKey(w)); }
    const picked = await selectForTouch(scope, node.cwd, touch, new Set([...seenOf(nodeId), ...waitingKeys]));
    // Everything below is synchronous: re-check against the live state, which may have changed during the await.
    const live = seenOf(nodeId);
    const waiting = new Set(pending.get(nodeId) ?? []);
    const fresh = picked.filter((p) => !live.has(seenKey(p.entry)) && !waiting.has(p.entry.id));
    if (fresh.length === 0) return;
    const shown = fitting(fresh.map((p) => p.entry), STEER_INTRO);
    const text = renderInjection(shown, STEER_INTRO);
    if (deps.steer?.(nodeId, text) === 'sent') {
      delivered(node, 'steer', fresh.filter((p) => shown.includes(p.entry)));
    } else {
      pending.set(nodeId, [...(pending.get(nodeId) ?? []), ...fresh.map((p) => p.entry.id)]);
    }
  }

  function takePending(nodeId: string): string | null {
    try {
      const ids = pending.get(nodeId);
      if (!ids || ids.length === 0) return null;
      pending.delete(nodeId);
      const node = getNode(db, nodeId);
      if (!node) return null;
      const live = seenOf(nodeId);
      const entries: MemoryEntry[] = [];
      for (const id of [...new Set(ids)]) {
        const e = stillInjectable(scope, node.cwd, id);
        if (e && !live.has(seenKey(e))) entries.push(e);
      }
      const shown = fitting(entries, STEER_INTRO);
      if (shown.length === 0) return null;
      delivered(node, 'tool_reply', shown.map((entry) => ({ entry, match: null })));
      return renderInjection(shown, STEER_INTRO);
    } catch {
      return null;
    }
  }

  async function hook(nodeId: string, body: unknown): Promise<Record<string, unknown>> {
    hookCalls.add(nodeId);
    try {
      if (typeof body !== 'object' || body === null) return {};
      const b = body as Record<string, unknown>;
      const node = getNode(db, nodeId);
      if (!node) return {};
      if (b.hook_event_name === 'PreToolUse') {
        if (typeof b.tool_name !== 'string') return {};
        const touch = touchFromTool(b.tool_name, b.tool_input, roots(node));
        if (!touch) return {};
        const picked = await selectForTouch(scope, node.cwd, touch, seenOf(nodeId));
        // Synchronous from here: another hook for this node may have delivered some of these during the await.
        const live = seenOf(nodeId);
        const fresh = picked.filter((p) => !live.has(seenKey(p.entry)));
        const shown = fitting(fresh.map((p) => p.entry), HOOK_INTRO);
        if (shown.length === 0) return {};
        const text = renderInjection(shown, HOOK_INTRO);
        delivered(node, 'hook', fresh.filter((p) => shown.includes(p.entry)));
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } };
      }
      if (b.hook_event_name === 'SessionStart' && b.source === 'compact') {
        const had = [...seenOf(nodeId)];
        seen.set(nodeId, new Set());
        const entries: MemoryEntry[] = [];
        for (const k of had) {
          const e = stillInjectable(scope, node.cwd, k.slice(0, k.lastIndexOf('@')));
          if (e) entries.push(e);
        }
        entries.sort((a, c) => Number(a.trust !== 'user_verified') - Number(c.trust !== 'user_verified'));
        const shown = fitting(entries, HOOK_INTRO);
        if (shown.length === 0) return {};
        const text = renderInjection(shown, HOOK_INTRO);
        delivered(node, 'compact', shown.map((entry) => ({ entry, match: null })));
        return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } };
      }
      return {};
    } catch {
      return {};
    }
  }

  async function startSection(node: NodeRecord, spec: { text: string; relatedKeys: string[] }): Promise<string> {
    seen.set(node.id, new Set());
    pending.delete(node.id);
    const touch = touchFromText(spec.text, roots(node));
    const picked = await selectForBrief(scope, node.cwd, touch, spec.relatedKeys);
    if (picked.length === 0) return '';
    const corrections = picked.filter((p) => p.entry.type === 'correction').map((p) => p.entry);
    const decisions = picked.filter((p) => p.entry.type !== 'correction').map((p) => p.entry);
    const rendered = renderBriefMemory(corrections, decisions);
    // Only entries whose kernel header line made it into the text count as delivered (the budget may drop the rest).
    delivered(node, 'brief', picked.filter((p) => rendered.includes(`\n[${p.entry.id}] `) || rendered.startsWith(`[${p.entry.id}] `)));
    return tag('kernel', `## Relevant memory\n${rendered}`);
  }

  const tools: MemoryToolHandlers = {
    async search(nodeId, a) {
      try {
        const node = getNode(db, nodeId);
        if (!node) return fail(`unknown node ${nodeId}`);
        const limit = Math.max(1, Math.min(SEARCH_MAX, Math.floor(typeof a.limit === 'number' && Number.isFinite(a.limit) ? a.limit : SEARCH_DEFAULT)));
        const hits = listEntries(db, {
          visibleTo: taskId, statuses: ['active'], query: typeof a.query === 'string' ? a.query : '',
          ...(a.type ? { types: [a.type] } : {}), limit,
        });
        if (hits.length === 0) {
          return { ok: true, text: 'No entries found. Not finding an entry does not mean the fact is unknown; it may just not be recorded.' };
        }
        for (const e of hits) recordRead(db, { taskId, nodeId, entryId: e.id, version: e.version, via: 'search', match: null });
        const lines = hits.map((e) => `[${e.id}] ${e.type} ${trustLabel(e)}: ${oneLine(e.title)}`);
        return { ok: true, text: [`Found ${hits.length} ${hits.length === 1 ? 'entry' : 'entries'} (read one in full with memory_get):`, ...lines].join('\n') };
      } catch (e) {
        return fail(`memory_search failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },

    async get(nodeId, a) {
      try {
        const node = getNode(db, nodeId);
        if (!node) return fail(`unknown node ${nodeId}`);
        const id = typeof a.id === 'string' ? a.id.trim() : '';
        const entry = id ? getEntry(db, id) : undefined;
        if (!entry || !visible(entry, taskId)) return fail(`no memory entry ${id}`);
        recordRead(db, { taskId, nodeId, entryId: entry.id, version: entry.version, via: 'get', match: null });
        const note = entry.status === 'needs_recheck'
          ? entry.trust === 'user_verified'
            ? ' (needs a recheck: its code references may no longer match the code; check them before relying on it)'
            : ' (needs a recheck: it may be outdated or contradict a user-verified correction; do not rely on it)'
          : entry.status === 'quarantined' ? ' (quarantined: do not rely on it)'
          : entry.status === 'superseded' ? ' (superseded by a newer entry)' : entry.status === 'archived' ? ' (archived)' : '';
        return { ok: true, text: `${renderEntry(entry)}\nVersion: ${entry.version}\nStatus: ${entry.status}${note}` };
      } catch (e) {
        return fail(`memory_get failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },

    async write(nodeId, a) {
      try {
        return await write(nodeId, a);
      } catch (e) {
        if (e instanceof MemoryTrustError) return fail('that entry is verified by the user; use invalidates to propose a change');
        return fail(`memory_write failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
  };

  /** Validates a list of code refs against the node's worktree and pins their signature hashes. */
  async function parseCodeRefs(node: NodeRecord, refsIn: unknown): Promise<{ refs: CodeRef[] } | { error: string }> {
    const list = refsIn ?? [];
    if (!Array.isArray(list)) return { error: 'codeRefs must be a list' };
    if (list.length > LIMITS.items) return { error: `codeRefs has more than ${LIMITS.items} items` };
    const refs: CodeRef[] = [];
    for (const [i, r] of (list as { file?: unknown; symbol?: unknown }[]).entries()) {
      if (typeof r !== 'object' || r === null || typeof r.file !== 'string' || typeof r.symbol !== 'string'
        || r.symbol.trim() === '') return { error: `codeRefs[${i}] needs a file and a symbol` };
      if (r.file.length > LIMITS.item || r.symbol.length > LIMITS.item) return { error: `codeRefs[${i}] has a value longer than ${LIMITS.item} characters` };
      const rel = toRepoPath(r.file, roots(node));
      if (rel === null) return { error: `codeRefs[${i}].file is outside the repository` };
      const ref: CodeRef = { file: rel, symbol: r.symbol.trim() };
      const sig = await sigHashOf(node.cwd, rel, ref.symbol);
      if (sig) ref.sigHash = sig;
      refs.push(ref);
    }
    return { refs };
  }

  /**
   * D4: text that mentions what a user-verified correction calls wrong (without the right one) is held for the user;
   * a correction whose code refs need a recheck still holds (it speaks for the user until the user decides).
   */
  function findConflict(f: Parameters<typeof conflictText>[0]): MemoryEntry | undefined {
    const fields = conflictText(f);
    for (const c of listAllVisible(db, taskId, { types: ['correction'], statuses: ['active', 'needs_recheck'], trusts: ['user_verified'] })) {
      if (c.correction && correctionMatcher(c.correction)(fields)) return c;
    }
    return undefined;
  }

  /** The current (not superseded) node of this task with this key. */
  function currentNodeByKey(key: string): NodeRecord | undefined {
    const nodes = listNodes(db, taskId);
    const old = new Set(nodes.flatMap((n) => (n.supersedes ? [n.supersedes] : [])));
    return nodes.find((n) => !old.has(n.id) && n.key === key);
  }

  function writeProvisional(ownerNodeId: string, d: { topic: string; signature: string; body: string; rationale: string }):
    { entry: MemoryEntry; heldBy?: string } | { error: string } {
    try {
      const node = getNode(db, ownerNodeId);
      if (!node) return { error: `unknown node ${ownerNodeId}` };
      if (typeof d !== 'object' || d === null) return { error: 'a provisional decision needs arguments' };
      const topic = typeof d.topic === 'string' ? d.topic.trim() : '';
      const signature = typeof d.signature === 'string' ? d.signature.trim() : '';
      const body = typeof d.body === 'string' ? d.body : '';
      const rationale = typeof d.rationale === 'string' ? d.rationale : '';
      const problem = decisionProblem(topic, signature, rationale);
      if (problem) return { error: problem };
      if (body.length > LIMITS.body) return { error: `body must be at most ${LIMITS.body} characters` };
      if ([topic, signature, body, rationale].some((t) => looksSecret(t))) {
        return { error: 'the decision looks like it contains a secret (an API key or token); it was not stored' };
      }
      const owner = keyOf(node);
      const symbols = codeTokens(signature).filter((t) => t.length <= LIMITS.item).slice(0, LIMITS.items);
      const conflict = findConflict({ title: topic, body, topic, signature, rationale, keywords: [], symbols });
      const entry = insertEntry(db, {
        type: 'decision', scope: 'graph', taskId, title: topic, body, triggers: { paths: [], symbols, keywords: [] }, codeRefs: [],
        status: conflict ? 'needs_recheck' : 'active', provisional: true, decision: { topic, signature, rationale, owner },
        source: { nodeId: node.id, nodeKey: owner, cli: node.vendor, sessionId: node.sessionId, userWords: null },
      }, 'agent');
      recordMetric(db, { taskId, nodeId: node.id, kind: 'memory_write', detail: { entryId: entry.id, type: entry.type } });
      if (conflict) {
        createProposal(db, { kind: 'conflict', taskId, entryIds: [conflict.id, entry.id], detail: { correctionId: conflict.id, agentEntryId: entry.id } });
        return { entry, heldBy: conflict.id };
      }
      return { entry };
    } catch (e) {
      return { error: `could not store the provisional decision: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  async function confirm(nodeId: string, a: { id: string; evidence: string; codeRefs?: { file: string; symbol: string }[] }): Promise<ToolReply> {
    try {
      const node = getNode(db, nodeId);
      if (!node) return fail(`unknown node ${nodeId}`);
      if (typeof a !== 'object' || a === null) return fail('decision_confirm needs arguments');
      const id = typeof a.id === 'string' ? a.id.trim() : '';
      const entry = id ? getEntry(db, id) : undefined;
      if (!entry || !visible(entry, taskId)) return fail(`no memory entry ${id}`);
      if (entry.type !== 'decision' || entry.trust !== 'provisional' || !entry.decision) {
        return fail(`entry ${entry.id} is not a provisional decision; only provisional decisions are confirmed this way`);
      }
      if (entry.status !== 'active' && entry.status !== 'needs_recheck') return fail(`entry ${entry.id} is ${entry.status} and cannot be confirmed`);
      const evidence = typeof a.evidence === 'string' ? a.evidence.trim() : '';
      if (evidence === '' || evidence.length > MAX_CONFIRM_EVIDENCE) return fail(`evidence must be 1 to ${MAX_CONFIRM_EVIDENCE} characters: say what you checked`);
      const owner = currentNodeByKey(entry.decision.owner);
      if (!owner || owner.parentId !== node.id) {
        return fail(`only the parent of the owner (${entry.decision.owner}) can confirm decision ${entry.id}`);
      }
      const refs = await parseCodeRefs(node, a.codeRefs);
      if ('error' in refs) return fail(refs.error);
      if ([evidence, ...refs.refs.flatMap((r) => [r.file, r.symbol])].some((t) => looksSecret(t))) {
        return fail('the evidence looks like it contains a secret (an API key or token); remove it and confirm again');
      }
      const decision = { ...entry.decision, rationale: `${entry.decision.rationale}\n\nConfirmed by ${keyOf(node)}: ${evidence}` };
      const next = promoteEntry(db, entry.id, 'agent', { decision, codeRefs: refs.refs.length > 0 ? refs.refs : entry.codeRefs }, 'kernel');
      return { ok: true, text: `Confirmed ${next.id} as version ${next.version}. It is now an agent decision, still not verified by the user.` };
    } catch (e) {
      return fail(`decision_confirm failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The merged owner defines the function a provisional decision names: the decision becomes an agent decision. */
  function promoteMerged(node: NodeRecord, parent: NodeRecord, changedFiles: string[], doneCommands: string[]): void {
    const key = keyOf(node);
    const live = listAllVisible(db, taskId, { types: ['decision'], statuses: ['active'], trusts: ['provisional'] })
      .filter((e) => e.scope === 'graph' && e.decision?.owner === key);
    if (live.length === 0) return;
    const files = [...new Set(changedFiles.map((f) => toRepoPath(f, [parent.cwd, repoPath])).filter((f): f is string => f !== null))];
    const texts = new Map<string, string | null>();
    for (const e of live) {
      const symbol = signatureSymbol(e.decision!.signature);
      if (!symbol) continue;
      for (const file of files) {
        if (!texts.has(file)) texts.set(file, readTextSync(path.resolve(parent.cwd, file)));
        const text = texts.get(file);
        const sigHash = text ? signatureHash(text, symbol) : null;
        if (!sigHash) continue;
        const cmds = doneCommands.length > 0 ? ` (${doneCommands.join('; ')})` : '';
        const evidence = `Evidence: owner ${key} passed its done checks${cmds} and defines ${symbol} in ${file}.`;
        promoteEntry(db, e.id, 'agent', {
          codeRefs: [{ file, symbol, sigHash }],
          decision: { ...e.decision!, rationale: `${e.decision!.rationale}\n\n${evidence}` },
        }, 'kernel');
        break;
      }
    }
  }

  async function write(nodeId: string, a: MemoryWriteArgs): Promise<ToolReply> {
    const node = getNode(db, nodeId);
    if (!node) return fail(`unknown node ${nodeId}`);
    if (typeof a !== 'object' || a === null) return fail('memory_write needs arguments');
    if (a.type !== 'fact' && a.type !== 'note' && a.type !== 'decision') return fail('type must be fact, note or decision');
    const title = typeof a.title === 'string' ? a.title.trim() : '';
    if (title === '' || a.title.length > LIMITS.title) return fail(`title must be 1 to ${LIMITS.title} characters`);
    const body = a.body === undefined ? '' : a.body;
    if (typeof body !== 'string' || body.length > LIMITS.body) return fail(`body must be at most ${LIMITS.body} characters`);
    const paths = strings('paths', a.paths);
    if (!paths.ok) return fail(paths.error);
    const symbols = strings('symbols', a.symbols);
    if (!symbols.ok) return fail(symbols.error);
    const keywords = strings('keywords', a.keywords);
    if (!keywords.ok) return fail(keywords.error);
    const refs = await parseCodeRefs(node, a.codeRefs);
    if ('error' in refs) return fail(refs.error);
    const codeRefs = refs.refs;
    const topic = typeof a.topic === 'string' ? a.topic.trim() : '';
    const signature = typeof a.signature === 'string' ? a.signature.trim() : '';
    const rationale = typeof a.rationale === 'string' ? a.rationale : '';
    if (a.type === 'decision') {
      const problem = decisionProblem(topic, signature, rationale);
      if (problem) return fail(problem);
    }
    const inv = a.invalidates;
    if (inv !== undefined && (typeof inv !== 'object' || inv === null || typeof inv.id !== 'string' || typeof inv.reason !== 'string'
      || inv.reason.length > LIMITS.reason)) return fail(`invalidates needs an id and a reason of at most ${LIMITS.reason} characters`);

    const texts = [title, body, ...paths.value, ...symbols.value, ...keywords.value, topic, signature, rationale,
      ...codeRefs.flatMap((r) => [r.file, r.symbol]), inv?.reason ?? ''];
    if (texts.some((t) => looksSecret(t))) return fail('the entry looks like it contains a secret (an API key or token); remove it and write again');

    const writer = keyOf(node);
    let target: MemoryEntry | undefined;
    if (a.supersedes !== undefined) {
      target = typeof a.supersedes === 'string' ? getEntry(db, a.supersedes) : undefined;
      const hint = 'use invalidates to propose that the user drop it';
      if (!target || !visible(target, taskId)) return fail(`no memory entry ${String(a.supersedes)}`);
      if (target.scope !== 'graph' || target.taskId !== taskId || target.source.nodeKey !== writer) {
        return fail(`you can only write a new version of your own entries; ${hint}`);
      }
      if (target.status !== 'active' && target.status !== 'needs_recheck') return fail(`entry ${target.id} is ${target.status} and cannot get a new version`);
      if (target.trust === 'user_verified') return fail(`entry ${target.id} is verified by the user and cannot be changed by a node; ${hint}`);
      if (target.type !== a.type) return fail(`entry ${target.id} is a ${target.type}; a new version must have the same type`);
      if (target.type === 'decision' && target.decision?.owner !== writer) {
        return fail(`only the owner of decision ${target.id} can write a new version of it; ${hint}`);
      }
    }
    let invTarget: MemoryEntry | undefined;
    if (inv) {
      invTarget = getEntry(db, inv.id);
      if (!invTarget || !visible(invTarget, taskId)) return fail(`no memory entry ${inv.id} to invalidate`);
    }

    const triggers: Triggers = {
      paths: paths.value.map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '')), symbols: symbols.value, keywords: keywords.value,
    };
    const decision = a.type === 'decision' ? { topic, signature, rationale, owner: writer } : undefined;

    const conflict = findConflict({ title, body, topic, signature, rationale, keywords: triggers.keywords, symbols: triggers.symbols });
    const status = conflict ? 'needs_recheck' as const : 'active' as const;

    let entry: MemoryEntry;
    if (target) {
      entry = insertVersion(db, target.id, { title, body, triggers, codeRefs, ...(decision ? { decision } : {}), status }, 'agent');
    } else {
      const n: NewEntry = {
        type: a.type, scope: 'graph', taskId, title, body, triggers, codeRefs, status,
        source: { nodeId: node.id, nodeKey: writer, cli: node.vendor, sessionId: node.sessionId, userWords: null },
      };
      if (decision) n.decision = decision;
      entry = insertEntry(db, n, 'agent');
    }
    recordMetric(db, { taskId, nodeId, kind: 'memory_write', detail: { entryId: entry.id, type: entry.type } });
    if (conflict) {
      createProposal(db, { kind: 'conflict', taskId, entryIds: [conflict.id, entry.id], detail: { correctionId: conflict.id, agentEntryId: entry.id } });
    }
    if (inv && invTarget) {
      createProposal(db, { kind: 'invalidate', taskId, entryIds: [invTarget.id], detail: { reason: inv.reason, byNodeKey: writer } });
    }
    if (conflict) {
      const held = `This conflicts with user-verified correction ${conflict.id}: ${oneLine(conflict.title)}. It was stored for the user to review and is not shared with other nodes.`;
      return { ok: true, text: inv ? `${held} The invalidation was sent to the user to decide.` : held };
    }
    const saved = target ? `Saved ${entry.id} as version ${entry.version}.` : `Saved ${entry.id}.`;
    const parts = [`${saved} It is marked as not verified by the user and shared with the other nodes of this task.`];
    if (inv) parts.push('The invalidation was sent to the user to decide.');
    return { ok: true, text: parts.join(' ') };
  }

  return {
    coreText, coreFile, startSection, hook, takePending, tools: { ...tools, confirm }, writeProvisional,
    observe(nodeId, e) {
      queued++;
      const prev = chains.get(nodeId) ?? Promise.resolve();
      const next = prev.then(() => observeWork(nodeId, e)).catch(() => { /* observing must never fail the run */ }).finally(() => { queued--; });
      chains.set(nodeId, next);
    },
    async idle() {
      while (queued > 0) await Promise.all([...chains.values()]);
    },
    childMerged(nodeId, changedFiles, doneCommands = []) {
      try {
        const node = getNode(db, nodeId);
        const parent = node?.parentId ? getNode(db, node.parentId) : undefined;
        if (!node || !parent) return;
        try {
          promoteMerged(node, parent, changedFiles, doneCommands);
        } catch (e) {
          deps.notice(`Trellis could not promote provisional decisions after a merge: ${e instanceof Error ? e.message : String(e)}`);
        }
        const { stale, restored } = markStale(db, taskId, changedFiles, parent.cwd);
        if (stale.length > 0) deps.notice(`shared memory ${stale.join(', ')} may be out of date after a merge and is marked for recheck`);
        if (restored.length > 0) deps.notice(`shared memory ${restored.join(', ')} holds again after a merge`);
      } catch (e) {
        deps.notice(`Trellis could not recheck shared memory after a merge: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    quarantine(nodeIds) {
      try {
        quarantineNodes(db, taskId, nodeIds);
      } catch (e) {
        deps.notice(`Trellis could not quarantine shared memory of a reverted node: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    async end(o) {
      if (ended) return;
      ended = true;
      try {
        endTaskMemory(db, taskId, { interactive: o.interactive });
      } catch (e) {
        deps.notice(`Trellis could not close the shared memory of this task: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (!o.interactive || o.canceled || !deps.drafter || deps.signal?.aborted) return;
      const budget = new AbortController();
      const timer = setTimeout(() => budget.abort(), CURATOR_BUDGET_MS);
      try {
        await proposeMerges(db, taskId, deps.drafter, deps.signal ? AbortSignal.any([deps.signal, budget.signal]) : budget.signal);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

import type { Vendor } from '../core/types.js';

export type EntryType = 'correction' | 'decision' | 'fact' | 'note';
export type Scope = 'graph' | 'project';
export type Trust = 'user_verified' | 'agent' | 'provisional';
export type EntryStatus = 'active' | 'needs_recheck' | 'superseded' | 'quarantined' | 'archived';

/** Id prefix per entry type: c1, d1, f1, n1. */
export const ENTRY_PREFIX: Record<EntryType, string> = { correction: 'c', decision: 'd', fact: 'f', note: 'n' };

/** `paths` are globs relative to the repository root. */
export interface Triggers { paths: string[]; symbols: string[]; keywords: string[] }
/** `file` is relative to the repository root. */
export interface CodeRef { file: string; symbol: string; sigHash?: string }
export interface EntrySource {
  by: 'user' | 'agent';
  nodeId: string | null;
  nodeKey: string | null;
  cli: Vendor | 'fake' | null;
  sessionId: string | null;
  /** For user_verified entries: what the user actually said. */
  userWords: string | null;
}

export interface MemoryEntry {
  id: string;
  version: number;
  type: EntryType;
  scope: Scope;
  taskId: string | null;
  trust: Trust;
  status: EntryStatus;
  title: string;
  body: string;
  correction?: { wrong: string; right: string };
  decision?: { topic: string; signature: string; rationale: string; owner: string };
  triggers: Triggers;
  codeRefs: CodeRef[];
  pinned: boolean;
  validFrom: string | null;
  source: EntrySource;
  supersedes: string[];
  createdAt: string;
}

export type ReadVia = 'brief' | 'hook' | 'compact' | 'steer' | 'tool_reply' | 'search' | 'get';
/** A one-shot drafting model call (correction cards and the curator share it): rejects on failure or timeout. */
export type Drafter = (prompt: string, signal?: AbortSignal) => Promise<{ text: string; costUsd: number | null }>;
export type MatchKind = 'path' | 'symbol' | 'keyword' | 'related';
export interface MemoryRead {
  taskId: string;
  nodeId: string;
  entryId: string;
  version: number;
  via: ReadVia;
  match: MatchKind | null;
  at: string;
}

export type CardStatus = 'drafting' | 'proposed' | 'saved' | 'ignored' | 'not_correction' | 'failed';
export interface CardDraft { wrong: string; right: string; paths: string[]; symbols: string[]; keywords: string[]; scope: Scope }
export interface MemoryCard {
  id: string;
  taskId: string;
  nodeId: string;
  userText: string;
  anchorSeq: number | null;
  source: 'auto' | 'manual';
  status: CardStatus;
  draft: CardDraft | null;
  entryId: string | null;
  error: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export type ProposalKind = 'promote' | 'merge' | 'conflict' | 'invalidate';
export interface MemoryProposal {
  id: string;
  kind: ProposalKind;
  taskId: string | null;
  entryIds: string[];
  detail: unknown;
  status: 'open' | 'accepted' | 'rejected';
  createdAt: string;
  resolvedAt: string | null;
}

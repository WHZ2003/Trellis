export type Vendor = 'claude' | 'codex';
export type Autonomy = 'read' | 'edits' | 'full';
export type RunMode = 'single-claude' | 'single-codex' | 'graph';
export interface McpEndpoint { name: string; url: string; /** The Claude hook address for the same token. */ hookUrl?: string }
export const METRIC_KINDS = ['auto_approval','ask_human','kernel_nudge','gate_fail','merge_conflict','stall','replan',
  'rerun','reopen','node_added','user_intervention','human_nudge','memory_hit','memory_recurrence','memory_write','memory_draft','ownership_overlap','wait_cycle','channel_ask','review'] as const;
export type MetricKind = typeof METRIC_KINDS[number];

export const NODE_STATUSES = ['pending','approved','queued','running','paused','waiting_input',
  'stalled','verifying','needs_attention','done','failed','canceled'] as const;
export type NodeStatus = typeof NODE_STATUSES[number];
export type TaskStatus = 'running' | 'done' | 'failed' | 'canceled';

export type AgentEvent =
  | { kind: 'session_started'; sessionId: string; model?: string }
  | { kind: 'assistant_text'; text: string; parentToolUseId?: string }
  | { kind: 'tool_call'; id: string; name: string; input: unknown; parentToolUseId?: string }
  | { kind: 'tool_result'; toolCallId: string; isError: boolean; output: string; parentToolUseId?: string }
  | { kind: 'file_change'; path: string; op: 'create_or_overwrite' | 'edit' | 'delete' }
  /** inputTokens = TOTAL prompt tokens processed (Claude: input + cache read + cache creation; Codex: input as reported).
   *  cachedInputTokens = cache READS only (a subset of inputTokens). */
  | { kind: 'usage'; inputTokens: number; outputTokens: number; cachedInputTokens: number; costUsd: number | null }
  | { kind: 'notice'; level: 'info' | 'warning' | 'error'; message: string }
  | { kind: 'turn_completed'; ok: boolean; resultText?: string; error?: string }
  | { kind: 'raw_unparsed'; line: string }
  /** The full prompt sent to the CLI for a turn (already carries source tags); persisted so the UI can show the conversation. */
  | { kind: 'prompt'; text: string; /** A user message sent into a turn already in flight (D3). */ interjected?: true }
  /** Shared memory the kernel gave this node (shown in the conversation as one system line). */
  | { kind: 'memory_injected'; via: 'brief' | 'hook' | 'compact' | 'steer' | 'tool_reply';
      entries: { id: string; version: number; title: string; trust: 'user_verified' | 'agent' | 'provisional' }[] }
  /** A question between nodes (`channel_ask`): `out` on the asker, `in` on the owner; `peer` is the other node's key. */
  | { kind: 'channel'; dir: 'out' | 'in'; askId: string; peer: string; question: string; answer?: string;
      outcome: 'answered' | 'refused' | 'failed'; reason?: string; decisionId?: string }
  /** A review round of this node's work by its review node (§10): what the reviewer found, as the kernel verified it. */
  | { kind: 'review'; reviewId: string; round: number; outcome: 'pass' | 'flag' | 'error'; reviewNodeId: string;
      findings: ReviewFinding[]; addedFiles: string[]; error?: string };

/**
 * One finding of a review. A red flag counts only when the kernel confirmed it by running its command in the worktree
 * (`confirmed`, with the `output` tail); a red flag the kernel could not confirm is stored as a comment, with the reason
 * in `downgraded`. `userVerdict` is the user's mark on a confirmed red flag (true or a false alarm).
 */
export interface ReviewFinding { title: string; detail: string; severity: 'red' | 'comment'; command?: string;
  file?: string; line?: number; confirmed?: boolean; output?: string; downgraded?: string; userVerdict?: 'true' | 'false' | null }

export interface TurnRequest {
  prompt: string; resumeSessionId?: string; model?: string; effort?: string; autonomy: Autonomy;
  /** Claude only: with `resumeSessionId`, run on a copy of that session (`--fork-session`); the original is left unchanged. */
  forkSession?: boolean;
  /** Kernel-internal: the node's MCP tool endpoint, extra allow-listed shell commands, and no CLI-native sub-agents. */
  mcp?: McpEndpoint; allowCommands?: string[]; noSubagents?: boolean;
  /** Claude only: the MCP tool (`mcp__<server>__<tool>`) that answers the CLI's permission prompts. */
  permissionTool?: string;
  /** Claude only: the kernel hook address; becomes the two http hooks in `--settings`. */
  hookUrl?: string;
  /** Claude only: a file whose text is appended to the system prompt (`--append-system-prompt-file`). */
  systemPromptFile?: string;
  /** How long an MCP tool call may take before the CLI gives up on it (a permission call waits for a person). */
  toolTimeoutMs?: number;
}
export interface AdapterContext { configDir?: string; extraEnv?: Record<string, string | undefined> }
export interface CommandSpec { file: string; args: string[]; env: Record<string, string | undefined>; stdin: string }
export interface AgentAdapter {
  vendor: Vendor | 'fake';
  buildCommand(req: TurnRequest, ctx: AdapterContext): CommandSpec;
  parseLine(line: string): AgentEvent[];          // 绝不抛异常
  versionCommand(): { file: string; args: string[] };
}
export interface TurnOutcome {
  ok: boolean; sessionId?: string; finalText?: string; error?: string;
  exitCode: number | null; timedOut: boolean; canceled: boolean;
  /**
   * Persistent sessions only: texts interjected into this turn that it never took in, because it was stopped (abort,
   * timeout) or failed first; in the order they were sent. Unset when every interjection was taken in.
   */
  undelivered?: string[];
}
export interface TaskRecord { id: string; title: string; description: string; repoPath: string; mode: RunMode;
  status: TaskStatus; error: string | null; createdAt: string; finishedAt: string | null;
  targetBranch: string | null; baseCommit: string | null; planJson: string | null;
  /** How the run ended: merged into the target or not; null while it runs and for tasks recorded before this was kept. */
  mergedToTarget: boolean | null;
  /** Whether the run reviewed its writing nodes' work (§10); null for tasks recorded before this was kept. */
  reviewEnabled: boolean | null;
  /** When the user archived the task (hidden from the task list by default); null when it is not archived. */
  archivedAt: string | null;
  /** The CLIs the task was started with; null for tasks recorded before this was kept. */
  vendors: Vendor[] | null }
/** What a node claims to own: repo-relative globs and interface tags (§9.1). */
export interface Owns { paths: string[]; interfaces: string[] }
/** `work`: a node that does part of the task; `review`: a node that reviews another node's work (§10). */
export type NodeKind = 'work' | 'review';
export interface NodeRecord { id: string; taskId: string; parentId: string | null; version: number; role: string; kind: NodeKind;
  vendor: Vendor | 'fake'; model: string | null; effort: string | null; status: NodeStatus; brief: string; cwd: string;
  sessionId: string | null; error: string | null; createdAt: string; finishedAt: string | null;
  key: string | null; title: string; depth: number; readOnly: boolean; doneCommands: string[]; branch: string | null;
  baseCommit: string | null; gateAttempts: number; summary: string | null; supersedes: string | null; owns: Owns;
  /** The plan marked it to split its part into a sub-plan of its own (§7.8). */
  mayDelegate: boolean }
/** Progress ledger entry (§7.7) plus the task-ledger extras. */
export interface LedgerEntry { satisfied: boolean; looping: boolean; progressing: boolean; next: string;
  knownFacts?: string[]; openQuestions?: string[]; note?: string }
export interface StoredEvent { seq: number; at: string; event: AgentEvent }
/** Token fields use the same vendor-neutral semantics as the usage event: inputTokens is total prompt tokens,
 *  cachedInputTokens the cache-read subset. */
export interface NodeMetrics { durationMs: number; turns: number; inputTokens: number; outputTokens: number;
  cachedInputTokens: number; costUsd: number | null; toolCalls: number; fileChanges: number }

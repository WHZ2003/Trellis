export type Vendor = 'claude' | 'codex';
export type Autonomy = 'edits' | 'full';
export type RunMode = 'single-claude' | 'single-codex';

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
  | { kind: 'notice'; level: 'warning' | 'error'; message: string }
  | { kind: 'turn_completed'; ok: boolean; resultText?: string; error?: string }
  | { kind: 'raw_unparsed'; line: string };

export interface TurnRequest { prompt: string; resumeSessionId?: string; model?: string; autonomy: Autonomy }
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
}
export interface TaskRecord { id: string; title: string; description: string; repoPath: string; mode: RunMode;
  status: TaskStatus; error: string | null; createdAt: string; finishedAt: string | null }
export interface NodeRecord { id: string; taskId: string; parentId: string | null; version: number; role: string;
  vendor: Vendor | 'fake'; model: string | null; status: NodeStatus; brief: string; cwd: string;
  sessionId: string | null; error: string | null; createdAt: string; finishedAt: string | null }
export interface StoredEvent { seq: number; at: string; event: AgentEvent }
/** Token fields use the same vendor-neutral semantics as the usage event: inputTokens is total prompt tokens,
 *  cachedInputTokens the cache-read subset. */
export interface NodeMetrics { durationMs: number; turns: number; inputTokens: number; outputTokens: number;
  cachedInputTokens: number; costUsd: number | null; toolCalls: number; fileChanges: number }

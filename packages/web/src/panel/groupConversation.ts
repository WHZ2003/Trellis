import type { AgentEvent, StoredEvent } from '@trellis/api';

/** A tool input or output longer than this shows only its start until the user expands it. */
export const OUTPUT_LIMIT = 4000;

/** Who wrote a prompt; the kernel tags the start of every prompt text with `[from: ...]`. */
export type PromptSource = { kind: 'user' | 'parent' | 'kernel' } | { kind: 'node'; key: string };

export interface ToolResult { isError: boolean; preview: string; full: string; truncated: boolean }

export type SystemEvent = Extract<AgentEvent, { kind: 'file_change' | 'usage' | 'notice' | 'turn_completed' | 'memory_injected' }>;
export type ChannelEvent = Extract<AgentEvent, { kind: 'channel' }>;
export type ReviewEvent = Extract<AgentEvent, { kind: 'review' }>;

export type ConversationItem =
  | { type: 'prompt'; seq: number; source: PromptSource | null; text: string; /** A user message delivered into a turn already running. */ interjected: boolean }
  | { type: 'text'; seq: number; text: string }
  /** `name` is null for a result whose call is not in the list (it came before the window). */
  | { type: 'tool'; seq: number; id: string | null; name: string | null; input: unknown; result: ToolResult | null; children: ConversationItem[] }
  | { type: 'system'; seq: number; event: SystemEvent }
  | { type: 'channel'; seq: number; event: ChannelEvent }
  | { type: 'review'; seq: number; event: ReviewEvent };

const TAG = /^\[from: (user|parent|kernel|node ([^\]\s]+))\]\s*/;

/** Splits a leading source tag off a prompt text. */
export function parsePrompt(raw: string): { source: PromptSource | null; text: string } {
  const m = TAG.exec(raw);
  if (!m) return { source: null, text: raw };
  const text = raw.slice(m[0].length);
  if (m[2] !== undefined) return { source: { kind: 'node', key: m[2] }, text };
  return { source: { kind: m[1] as 'user' | 'parent' | 'kernel' }, text };
}

/** A text cut to OUTPUT_LIMIT characters for display, with the full text kept for the expand button. */
export const clip = (text: string): { preview: string; full: string; truncated: boolean } => ({
  full: text, preview: text.length > OUTPUT_LIMIT ? text.slice(0, OUTPUT_LIMIT) : text, truncated: text.length > OUTPUT_LIMIT,
});

const toResult = (isError: boolean, output: string): ToolResult => ({ isError, ...clip(output) });

/**
 * Turns the stored events of a node into what the conversation shows: prompts with their source, assistant text, one
 * item per tool call with its result merged in, and small system rows. Events that carry a `parentToolUseId` (a
 * sub-agent's work) are nested under the tool call they belong to; when that call is not in the list they stay at the
 * top level. Session starts, raw unparsed lines and successful turn ends are not shown.
 */
export function groupConversation(events: StoredEvent[]): ConversationItem[] {
  const top: ConversationItem[] = [];
  const calls = new Map<string, Extract<ConversationItem, { type: 'tool' }>>();
  const place = (item: ConversationItem, parentId: string | undefined): void => {
    const parent = parentId === undefined ? undefined : calls.get(parentId);
    (parent ? parent.children : top).push(item);
  };
  for (const { seq, event: e } of events) {
    switch (e.kind) {
      case 'prompt': place({ type: 'prompt', seq, ...parsePrompt(e.text), interjected: e.interjected === true }, undefined); break;
      case 'assistant_text': place({ type: 'text', seq, text: e.text }, e.parentToolUseId); break;
      case 'tool_call': {
        const item: Extract<ConversationItem, { type: 'tool' }> = { type: 'tool', seq, id: e.id, name: e.name, input: e.input, result: null, children: [] };
        calls.set(e.id, item);
        place(item, e.parentToolUseId);
        break;
      }
      case 'tool_result': {
        const call = calls.get(e.toolCallId);
        if (call) call.result = toResult(e.isError, e.output);
        else place({ type: 'tool', seq, id: null, name: null, input: undefined, result: toResult(e.isError, e.output), children: [] }, e.parentToolUseId);
        break;
      }
      case 'file_change': case 'usage': case 'notice': case 'memory_injected': place({ type: 'system', seq, event: e }, undefined); break;
      case 'channel': place({ type: 'channel', seq, event: e }, undefined); break;
      case 'review': place({ type: 'review', seq, event: e }, undefined); break;
      case 'turn_completed': if (!e.ok) place({ type: 'system', seq, event: e }, undefined); break;
      case 'session_started': case 'raw_unparsed': break;
    }
  }
  return top;
}

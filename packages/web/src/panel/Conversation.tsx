import { useLayoutEffect, useMemo, useRef, useState, type UIEvent } from 'react';
import type { Api } from '../api/client';
import { S } from '../strings';
import { clip, groupConversation, type ConversationItem, type PromptSource, type ToolResult } from './groupConversation';
import { useNodeEvents } from './useNodeEvents';

const sourceLabel = (s: PromptSource): string => (s.kind === 'node' ? S.source.node(s.key) : S.source[s.kind]);

function inputText(input: unknown): string {
  if (input === undefined) return '';
  if (typeof input === 'string') return input;
  try { return JSON.stringify(input, null, 2); } catch { return String(input); }
}

/** A tool's input or output: the first OUTPUT_LIMIT characters, with the truncated note and a button for the rest. */
function ToolText({ kind, text }: { kind: 'input' | 'output'; text: ToolResult }) {
  const [open, setOpen] = useState(false);
  const shown = open ? text.full : text.preview;
  const cls = kind === 'input' ? 'tool-input' : text.isError ? 'tool-output is-error' : 'tool-output';
  return (
    <div className="tool-block">
      <div className="tool-label">{S.conversation[kind]}{text.isError && <span className="tool-error"> · {S.conversation.toolError}</span>}</div>
      <pre className={cls}>{shown}</pre>
      {text.truncated && (
        <div className="tool-more">
          <span className="muted">{S.conversation.truncatedNote(text.preview.length, text.full.length)}</span>{' '}
          <button type="button" className="btn btn-quiet" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {open ? S.conversation.collapse : S.conversation.expand}
          </button>
        </div>
      )}
    </div>
  );
}

/** What an open tool row shows; built only while it is open, so a multi-MB input costs nothing until then. */
function ToolDetails({ item }: { item: Extract<ConversationItem, { type: 'tool' }> }) {
  const input = useMemo(() => clip(inputText(item.input)), [item.input]);
  return (
    <>
      {input.full !== '' && <ToolText kind="input" text={{ ...input, isError: false }} />}
      {item.result !== null && <ToolText kind="output" text={item.result} />}
      {item.children.length > 0 && <div className="conv-children">{item.children.map((c) => <Item key={c.seq} item={c} />)}</div>}
    </>
  );
}

function ToolItem({ item }: { item: Extract<ConversationItem, { type: 'tool' }> }) {
  const [open, setOpen] = useState(false);
  return (
    <details className={item.result?.isError ? 'conv-tool is-error' : 'conv-tool'} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {item.name === null ? S.conversation.toolOrphan : S.conversation.tool(item.name)}
        {item.name !== null && item.result === null && <span className="muted"> · {S.conversation.toolPending}</span>}
        {item.result?.isError && <span className="tool-error"> · {S.conversation.toolError}</span>}
      </summary>
      {open && <ToolDetails item={item} />}
    </details>
  );
}

function Item({ item }: { item: ConversationItem }) {
  switch (item.type) {
    case 'prompt':
      return (
        <div className="conv-prompt">
          {item.source !== null && <span className={`source-badge source-${item.source.kind}`}>{sourceLabel(item.source)}</span>}
          {item.interjected && <span className="source-badge source-interjected">{S.conversation.interjected}</span>}
          <div className="conv-body">{item.text}</div>
        </div>
      );
    case 'text': return <div className="conv-text">{item.text}</div>;
    case 'tool': return <ToolItem item={item} />;
    case 'system': {
      const e = item.event;
      let line = '';
      if (e.kind === 'file_change') line = S.conversation.fileChange(S.conversation.fileOp[e.op], e.path);
      else if (e.kind === 'usage') line = S.conversation.usage(e.inputTokens, e.outputTokens, e.costUsd);
      else if (e.kind === 'notice') line = `${S.conversation.notice[e.level]}：${e.message}`;
      else if (e.kind === 'turn_completed') line = S.conversation.turnFailed(e.error ?? '');
      const bad = (e.kind === 'notice' && e.level === 'error') || e.kind === 'turn_completed';
      return <div className={bad ? 'conv-system is-error' : 'conv-system'}>{line}</div>;
    }
  }
}

/**
 * One node's conversation: the latest events (see `useNodeEvents` for the paging), older ones on demand through the
 * "show earlier" button or by scrolling to the top. Stays at the bottom while new events arrive.
 */
export function Conversation({ api, nodeId }: { api: Pick<Api, 'getEvents'>; nodeId: string }) {
  const { events, loading, error, hasOlder, loadingOlder, loadOlder } = useNodeEvents(api, nodeId);
  const items = useMemo(() => groupConversation(events), [events]);
  const list = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const before = useRef<{ height: number; firstSeq: number | null }>({ height: 0, firstSeq: null });

  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const firstSeq = events[0]?.seq ?? null;
    if (before.current.firstSeq !== null && firstSeq !== null && firstSeq < before.current.firstSeq) {
      el.scrollTop += el.scrollHeight - before.current.height; // older events were added above: keep what was in view
    } else if (stick.current) el.scrollTop = el.scrollHeight;
    before.current = { height: el.scrollHeight, firstSeq };
  }, [events]);

  const onScroll = (e: UIEvent<HTMLDivElement>): void => {
    const el = e.currentTarget;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (el.scrollTop <= 0 && hasOlder && !loadingOlder) loadOlder();
  };

  return (
    <div className="conversation" ref={list} onScroll={onScroll} role="log" aria-label={S.conversation.label}>
      {error !== null && <div className="notice notice-error" role="alert">{S.loadFailed}：{error}</div>}
      {hasOlder && (
        <button type="button" className="btn btn-quiet load-older" disabled={loadingOlder} onClick={loadOlder}>
          {loadingOlder ? S.loading : S.conversation.loadOlder}
        </button>
      )}
      {items.map((item) => <Item key={item.seq} item={item} />)}
      {loading && error === null && <p className="muted">{S.conversation.loading}</p>}
      {!loading && error === null && items.length === 0 && <p className="muted">{S.conversation.empty}</p>}
    </div>
  );
}

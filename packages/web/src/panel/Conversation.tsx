import { Fragment, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type UIEvent } from 'react';
import type { MemoryCard } from '@trellis/api';
import type { Api } from '../api/client';
import { CorrectionCard } from '../memory/CorrectionCard';
import { S } from '../strings';
import { clip, groupConversation, type ConversationItem, type PromptSource, type ToolResult } from './groupConversation';
import { ReviewCard } from './ReviewCard';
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

/**
 * "Remember this" on a user message: asks for a correction card; a refusal shows under the message. The button is
 * disabled while its request is in flight, so one click makes one card.
 */
function RememberButton({ text, seq, onRemember }: { text: string; seq: number; onRemember: (text: string, seq: number) => void | Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false); // set at once: a second click before the re-render must not send again
  const click = (): void => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const fail = (e: unknown): void => setError(e instanceof Error ? e.message : String(e));
    const done = (): void => { inFlight.current = false; setBusy(false); };
    try { void Promise.resolve(onRemember(text, seq)).catch(fail).finally(done); } catch (e) { fail(e); done(); }
  };
  return (
    <>
      <button type="button" className="btn btn-quiet remember-btn" disabled={busy} onClick={click}>{S.conversation.remember}</button>
      {error !== null && <span className="notice notice-error" role="alert">{S.conversation.rememberFailed(error)}</span>}
    </>
  );
}

type RememberFn = (text: string, seq: number) => void | Promise<void>;

type VerdictFn = Api['setFindingVerdict'];
/** The display name of a node of the task (its key), when it is known. */
export type NodeNameFn = (id: string) => string | undefined;

function Item({ item, onRemember, setVerdict, nodeName }: {
  item: ConversationItem; onRemember?: RememberFn | undefined; setVerdict?: VerdictFn | undefined; nodeName?: NodeNameFn | undefined;
}) {
  switch (item.type) {
    case 'prompt':
      return (
        <div className="conv-prompt">
          {item.source !== null && <span className={`source-badge source-${item.source.kind}`}>{sourceLabel(item.source)}</span>}
          {item.interjected && <span className="source-badge source-interjected">{S.conversation.interjected}</span>}
          <div className="conv-body">{item.text}</div>
          {item.source?.kind === 'user' && onRemember && <RememberButton text={item.text} seq={item.seq} onRemember={onRemember} />}
        </div>
      );
    case 'text': return <div className="conv-text">{item.text}</div>;
    case 'tool': return <ToolItem item={item} />;
    case 'review':
      return <ReviewCard event={item.event} reviewer={nodeName?.(item.event.reviewNodeId)} {...(setVerdict ? { api: { setFindingVerdict: setVerdict } } : {})} />;
    case 'channel': {
      const e = item.event;
      const C = S.conversation.channel;
      const bad = e.outcome !== 'answered';
      return (
        <div className={bad ? 'conv-system conv-channel is-error' : 'conv-system conv-channel'}>
          <div>{e.dir === 'out' ? C.asked(e.peer, e.question) : C.askedYou(e.peer, e.question)}</div>
          {e.dir === 'out' && e.outcome === 'answered' && e.answer !== undefined && <div>{C.answer(e.peer, e.answer)}</div>}
          {e.outcome === 'refused' && <div>{C.refused(e.reason ?? '')}</div>}
          {e.outcome === 'failed' && <div>{C.failed(e.reason ?? '')}</div>}
          {e.decisionId !== undefined && <div>{C.decision(e.decisionId)}</div>}
        </div>
      );
    }
    case 'system': {
      const e = item.event;
      let line = '';
      if (e.kind === 'file_change') line = S.conversation.fileChange(S.conversation.fileOp[e.op], e.path);
      else if (e.kind === 'usage') line = S.conversation.usage(e.inputTokens, e.outputTokens, e.costUsd);
      else if (e.kind === 'notice') line = `${S.conversation.notice[e.level]}：${e.message}`;
      else if (e.kind === 'turn_completed') line = S.conversation.turnFailed(e.error ?? '');
      else if (e.kind === 'memory_injected') {
        line = S.conversation.memoryInjected(S.memory.via[e.via], e.entries.map((x) => `${x.id} ${S.memory.trust[x.trust]}`).join(' · '));
      }
      const bad = (e.kind === 'notice' && e.level === 'error') || e.kind === 'turn_completed';
      return <div className={bad ? 'conv-system is-error' : 'conv-system'}>{line}</div>;
    }
  }
}

/**
 * Where each card goes: under the prompt at its `anchorSeq`; else under the last user prompt whose text contains the
 * card's `userText`; else at the end (key -1).
 */
function placeCards(items: ConversationItem[], cards: MemoryCard[]): Map<number, MemoryCard[]> {
  const by = new Map<number, MemoryCard[]>();
  for (const card of cards) {
    let at = -1;
    const anchored = card.anchorSeq === null ? undefined : items.find((i) => i.type === 'prompt' && i.seq === card.anchorSeq);
    if (anchored) at = anchored.seq;
    else if (card.userText !== '') {
      for (let k = items.length - 1; k >= 0; k -= 1) {
        const i = items[k]!;
        if (i.type === 'prompt' && i.source?.kind === 'user' && i.text.includes(card.userText)) { at = i.seq; break; }
      }
    }
    by.set(at, [...(by.get(at) ?? []), card]);
  }
  return by;
}

type EventsApi = Pick<Api, 'getEvents'> & Partial<Pick<Api, 'setFindingVerdict'>>;
/**
 * Cards and "remember this" need the card actions: passing `cards` requires an api that can save and ignore them
 * (and without `cards` none show). `nodeName` names other nodes the conversation mentions (a review's review node).
 */
export type ConversationProps = { nodeId: string; onCardsChanged?: () => void; nodeName?: NodeNameFn } & (
  | { api: EventsApi; cards?: undefined; onRemember?: RememberFn }
  | { api: EventsApi & Pick<Api, 'saveCard' | 'ignoreCard'>; cards: MemoryCard[]; onRemember: RememberFn });

/**
 * One node's conversation: the latest events (see `useNodeEvents` for the paging), older ones on demand through the
 * "show earlier" button or by scrolling to the top. Stays at the bottom while new events arrive.
 */
export function Conversation(props: ConversationProps) {
  const { nodeId, onRemember, onCardsChanged, nodeName } = props;
  const api = props.api;
  const cardActions = props.cards !== undefined && 'saveCard' in api && 'ignoreCard' in api
    ? { saveCard: api.saveCard, ignoreCard: api.ignoreCard } : null;
  const cards = cardActions === null ? [] : props.cards ?? [];
  const { events, loading, error, hasOlder, loadingOlder, loadOlder } = useNodeEvents(api, nodeId);
  const items = useMemo(() => groupConversation(events), [events]);
  const placed = useMemo(() => placeCards(items, cards), [items, cards]);
  const renderCards = (at: number): ReactNode =>
    (placed.get(at) ?? []).map((c) => <CorrectionCard key={c.id} card={c} api={cardActions!} onChanged={() => onCardsChanged?.()} />);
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
      {items.map((item) => (
        <Fragment key={item.seq}>
          <Item item={item} onRemember={onRemember} setVerdict={api.setFindingVerdict} nodeName={nodeName} />
          {renderCards(item.seq)}
        </Fragment>
      ))}
      {renderCards(-1)}
      {loading && error === null && <p className="muted">{S.conversation.loading}</p>}
      {!loading && error === null && items.length === 0 && <p className="muted">{S.conversation.empty}</p>}
    </div>
  );
}

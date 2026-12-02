import { useCallback, useEffect, useRef, useState } from 'react';
import type { StoredEvent } from '@trellis/api';
import type { Api } from '../api/client';
import { useOnChange } from '../api/changeBus';

/** How many events are loaded at first, and how many more each "show earlier" adds. */
export const WINDOW = 500;
/** The page size used when catching up forward (the service's maximum). */
export const PAGE = 1000;
/** When a refresh leaves more events than this in memory, the oldest ones are dropped (they can be fetched again). */
export const MAX_KEPT = 1000;

export interface NodeEvents {
  events: StoredEvent[]; loading: boolean; error: string | null; hasOlder: boolean; loadingOlder: boolean; loadOlder(): void;
}

/**
 * The events of one node. Opening loads only the tail (the latest 500). "Show earlier" fetches the 500 events before
 * the oldest one held (`before` cursor) and prepends them. A change message for the node fetches forward from the
 * newest seq held (`after` cursor) and appends; if that leaves more than 1000 events, the oldest are dropped.
 */
export function useNodeEvents(api: Pick<Api, 'getEvents'>, nodeId: string): NodeEvents {
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const apiRef = useRef(api);
  apiRef.current = api;
  const s = useRef({ gen: 0, events: [] as StoredEvent[], hasOlder: false, loaded: false, running: false, again: false, olderBusy: false });

  const commit = (list: StoredEvent[], older: boolean): void => {
    s.current.events = list; s.current.hasOlder = older;
    setEvents(list); setHasOlder(older);
  };
  const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

  const refresh = useCallback(async (): Promise<void> => {
    const st = s.current;
    if (st.running) { st.again = true; return; }
    st.running = true;
    const g = st.gen;
    try {
      if (!st.loaded) {
        const page = await apiRef.current.getEvents(nodeId, undefined, WINDOW);
        if (g !== st.gen) return;
        st.loaded = true;
        commit(page.events, page.prevBefore != null);
      } else {
        let added: StoredEvent[] = [];
        let cursor: number | null = st.events.at(-1)?.seq ?? 0;
        while (cursor !== null) {
          const page = await apiRef.current.getEvents(nodeId, cursor, PAGE);
          if (g !== st.gen) return;
          added = added.concat(page.events);
          cursor = page.nextAfter;
        }
        if (added.length > 0) {
          let list = [...st.events, ...added];
          let older = st.hasOlder;
          if (list.length > MAX_KEPT) { list = list.slice(-MAX_KEPT); older = true; }
          commit(list, older);
        }
      }
      setError(null);
      setLoading(false);
    } catch (e) {
      if (g === st.gen) { setError(message(e)); setLoading(false); }
    } finally {
      if (g === st.gen) { st.running = false; if (st.again) { st.again = false; void refresh(); } }
    }
  }, [nodeId]);

  useEffect(() => {
    const st = s.current;
    st.gen += 1; st.events = []; st.hasOlder = false; st.loaded = false; st.running = false; st.again = false; st.olderBusy = false;
    setEvents([]); setHasOlder(false); setLoading(true); setError(null); setLoadingOlder(false);
    void refresh();
    return () => { st.gen += 1; };
  }, [nodeId, refresh]);

  useOnChange((m) => {
    if (m.type !== 'change') return;
    if (m.taskId === '*' || (m.nodeId === nodeId && m.kind === 'event')) void refresh();
  });

  const loadOlder = useCallback((): void => {
    const st = s.current;
    const oldest = st.events[0];
    if (!st.hasOlder || st.olderBusy || !oldest) return;
    st.olderBusy = true;
    setLoadingOlder(true);
    const g = st.gen;
    apiRef.current.getEvents(nodeId, undefined, WINDOW, oldest.seq).then((page) => {
      if (g !== st.gen) return;
      commit([...page.events, ...st.events], page.prevBefore != null);
    }, (e: unknown) => { if (g === st.gen) setError(message(e)); })
      .finally(() => { if (g === st.gen) { st.olderBusy = false; setLoadingOlder(false); } });
  }, [nodeId]);

  return { events, loading, error, hasOlder, loadingOlder, loadOlder };
}

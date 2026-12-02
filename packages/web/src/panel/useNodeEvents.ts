import { useCallback, useEffect, useRef, useState } from 'react';
import type { StoredEvent } from '@trellis/api';
import type { Api } from '../api/client';
import { useOnChange } from '../api/changeBus';

/** How many events are shown at first, and how many more each "show earlier" adds. */
export const WINDOW = 500;
/** The page size used when walking the events (the service's maximum). */
export const PAGE = 1000;

export interface NodeEvents {
  events: StoredEvent[]; loading: boolean; error: string | null; hasOlder: boolean; loadingOlder: boolean; loadOlder(): void;
}

/**
 * The events of one node, newest window only. The service pages forward from a `seq` cursor and cannot page backward,
 * so the first load walks pages of 1000 from the start and keeps just the last 500 (memory stays bounded; the cost is
 * reading the whole history once). "Show earlier" walks again and keeps the 500 events just before the oldest one
 * shown. A change message for the node walks from the newest seq it has and appends.
 */
export function useNodeEvents(api: Pick<Api, 'getEvents'>, nodeId: string): NodeEvents {
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const apiRef = useRef(api);
  apiRef.current = api;
  const loadingFirst = useRef(true);
  const s = useRef({ gen: 0, events: [] as StoredEvent[], hasOlder: false, running: false, again: false, olderBusy: false });

  const fail = (g: number, e: unknown): void => { if (g === s.current.gen) setError(e instanceof Error ? e.message : String(e)); };
  const commit = (list: StoredEvent[], older: boolean): void => {
    s.current.events = list; s.current.hasOlder = older;
    setEvents(list); setHasOlder(older);
  };

  /** Fetches everything after `after`, calling `take` per page until the service says there is no more. Returns false when superseded. */
  const walk = useCallback(async (g: number, after: number, take: (page: StoredEvent[]) => boolean | void): Promise<boolean> => {
    let cursor: number | null = after;
    while (cursor !== null) {
      const page = await apiRef.current.getEvents(nodeId, cursor, PAGE);
      if (g !== s.current.gen) return false;
      if (take(page.events) === false) break;
      cursor = page.nextAfter;
    }
    return true;
  }, [nodeId]);

  const refresh = useCallback(async (): Promise<void> => {
    const st = s.current;
    if (st.running) { st.again = true; return; }
    st.running = true;
    const g = st.gen;
    try {
      if (loadingFirst.current) {
        let kept: StoredEvent[] = []; let total = 0;
        const ok = await walk(g, 0, (page) => { total += page.length; kept = kept.concat(page).slice(-WINDOW); });
        if (ok) { commit(kept, total > kept.length); setError(null); }
      } else {
        const last = st.events.at(-1)?.seq ?? 0;
        let added: StoredEvent[] = [];
        const ok = await walk(g, last, (page) => { added = added.concat(page); });
        if (ok && added.length > 0) commit([...st.events, ...added], st.hasOlder);
        if (ok) setError(null);
      }
      if (g === st.gen) { loadingFirst.current = false; setLoading(false); }
    } catch (e) {
      fail(g, e);
      if (g === st.gen) setLoading(false);
    } finally {
      if (g === st.gen) { st.running = false; if (st.again) { st.again = false; void refresh(); } }
    }
  }, [walk]);

  useEffect(() => {
    const st = s.current;
    st.gen += 1; st.events = []; st.hasOlder = false; st.running = false; st.again = false; st.olderBusy = false;
    loadingFirst.current = true;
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
    if (!st.hasOlder || st.olderBusy || st.events.length === 0) return;
    st.olderBusy = true;
    setLoadingOlder(true);
    const g = st.gen;
    const firstSeq = st.events[0]!.seq;
    let kept: StoredEvent[] = []; let more = false;
    void walk(g, 0, (page) => {
      for (const e of page) {
        if (e.seq >= firstSeq) return false;
        kept.push(e);
        if (kept.length > WINDOW) { kept = kept.slice(-WINDOW); more = true; }
      }
    }).then((ok) => { if (ok) commit([...kept, ...s.current.events], more); }, (e: unknown) => fail(g, e))
      .finally(() => { if (g === s.current.gen) { s.current.olderBusy = false; setLoadingOlder(false); } });
  }, [walk]);

  return { events, loading, error, hasOlder, loadingOlder, loadOlder };
}

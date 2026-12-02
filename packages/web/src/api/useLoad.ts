import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeMessage } from '@trellis/api';
import { useOnChange } from './changeBus';

export interface Loaded<T> { data: T | null; error: string | null; loading: boolean; reload(): void }

/**
 * Loads `fetcher()` on mount and again when a change message passes `relevant`. Reloads that arrive while a load is
 * running are merged into one more load, so a burst of changes costs at most one extra request.
 */
export function useLoad<T>(fetcher: () => Promise<T>, relevant: (m: ChangeMessage) => boolean, deps: readonly unknown[]): Loaded<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const fetchRef = useRef(fetcher);
  fetchRef.current = fetcher;
  const state = useRef({ running: false, again: false, alive: true, gen: 0 });

  const load = useCallback((): void => {
    const s = state.current;
    if (s.running) { s.again = true; return; }
    s.running = true;
    const gen = s.gen;
    fetchRef.current().then(
      (d) => { if (s.alive && gen === s.gen) { setData(d); setError(null); } },
      (e: unknown) => { if (s.alive && gen === s.gen) setError(e instanceof Error ? e.message : String(e)); },
    ).finally(() => {
      if (gen !== s.gen) return; // a newer load (new deps) owns the state now
      s.running = false;
      if (s.alive) setLoading(false);
      if (s.again && s.alive) { s.again = false; load(); }
    });
  }, []);

  useEffect(() => {
    const s = state.current;
    s.alive = true; s.gen += 1; s.again = false; s.running = false;
    setData(null); setError(null); setLoading(true);
    load();
    return () => { s.alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useOnChange((m) => { if (relevant(m)) load(); });
  return { data, error, loading, reload: load };
}

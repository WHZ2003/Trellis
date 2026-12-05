import { useEffect, useState } from 'react';
import type { ModelCatalog } from '@trellis/api';
import type { Api } from '../api/client';

// One request per api object, shared by every picker on the page; a failed request is forgotten so a later mount retries.
const loads = new WeakMap<object, Promise<ModelCatalog>>();

const wellFormed = (c: unknown): c is ModelCatalog => ['claude', 'codex'].every((v) => {
  const m = (c as Partial<ModelCatalog> | null)?.[v as 'claude'];
  return m !== undefined && Array.isArray(m.models) && Array.isArray(m.efforts);
});

/** The model and effort catalog, or null until it has loaded (or when it cannot be loaded). */
export function useModels(api: Pick<Api, 'getModels'>): ModelCatalog | null {
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  useEffect(() => {
    let alive = true;
    let load = loads.get(api);
    if (load === undefined) {
      const fresh: Promise<ModelCatalog> = Promise.resolve().then(() => api.getModels()); // an api without getModels is a failed load
      load = fresh;
      loads.set(api, fresh);
      fresh.catch(() => { if (loads.get(api) === fresh) loads.delete(api); });
    }
    load.then((c) => { if (alive && wellFormed(c)) setCatalog(c); }, () => { /* the pickers stay with "default" and the current value */ });
    return () => { alive = false; };
  }, [api]);
  return catalog;
}

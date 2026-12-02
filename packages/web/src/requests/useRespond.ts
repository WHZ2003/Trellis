import { useCallback, useRef, useState } from 'react';
import type { HumanResponse } from '@trellis/api';
import { ApiError, type Api } from '../api/client';
import { S } from '../strings';

export interface RespondState {
  busy: boolean;
  /** The reply was accepted; the request leaves the snapshot once the kernel resolves it, so the form stays locked. */
  done: boolean;
  /** The service said 409: the request is no longer open. */
  stale: boolean;
  /** The text of an accepted (possibly queued, HTTP 202) reply. */
  text: string | null;
  error: string | null;
}

/** True when the form can no longer be submitted. */
export const locked = (s: RespondState): boolean => s.busy || s.done || s.stale;

/**
 * Sends the reply to one human request and tracks what came of it. One reply goes out at a time; after an accepted
 * reply or a 409 nothing more is sent; any other failure leaves the form open for another try.
 */
export function useRespond(api: Pick<Api, 'respond'>, requestId: string): { state: RespondState; submit(response: HumanResponse): Promise<void> } {
  const [state, setState] = useState<RespondState>({ busy: false, done: false, stale: false, text: null, error: null });
  const inFlight = useRef(false);
  const submit = useCallback(async (response: HumanResponse): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    setState((s) => ({ ...s, busy: true, error: null }));
    try {
      const r = await api.respond(requestId, response);
      setState({ busy: false, done: true, stale: false, text: r.text ?? S.requests.submitted, error: null });
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setState({ busy: false, done: false, stale: true, text: null, error: S.requests.staleConflict });
      } else {
        setState((s) => ({ ...s, busy: false, error: S.requests.failed(e instanceof Error ? e.message : String(e)) }));
      }
    } finally { inFlight.current = false; }
  }, [api, requestId]);
  return { state, submit };
}

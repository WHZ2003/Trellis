import { useState } from 'react';
import { S } from '../strings';

/** Runs one request at a time for a control group: `busy` disables the buttons, a refusal becomes `error` shown beside them. */
export function useRun(): { busy: boolean; error: string | null; run(op: () => Promise<unknown>, after?: () => void): Promise<void> } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (op: () => Promise<unknown>, after?: () => void): Promise<void> => {
    setBusy(true);
    try {
      await op();
      setError(null);
    } catch (e) {
      setError(S.memoryPage.failed(e instanceof Error ? e.message : String(e)));
    }
    setBusy(false);
    after?.(); // also after a refusal: a 409 means the page shows stale state
  };
  return { busy, error, run };
}

import fs from 'node:fs';
import path from 'node:path';

export const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

export async function waitFor(fn: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error('waitFor timed out');
}

/** Writes a FAKE_LINES fixture file (one JSON object or raw string per line) and returns its path. */
export function writeLines(dir: string, name: string, objs: unknown[]): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, objs.map((o) => (typeof o === 'string' ? o : JSON.stringify(o))).join('\n') + '\n');
  return p;
}

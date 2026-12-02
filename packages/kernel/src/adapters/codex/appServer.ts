/**
 * Minimal JSON-RPC client for `codex app-server` over newline-delimited JSON on stdio.
 * Verified against codex-cli 0.172.0 (2026-12-02): messages carry NO "jsonrpc" field, one JSON object per line.
 * Pure: it never spawns anything; the caller supplies a line writer and feeds stdout lines to handleLine().
 */
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export const NOT_SUPPORTED = -32601;
const INTERNAL_ERROR = -32603;

export class RpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
    this.name = 'RpcError';
  }
}

interface Pending { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }

export class AppServerClient {
  private nextId = 1;
  private readonly pending = new Map<number | string, Pending>();

  constructor(
    private readonly write: (line: string) => boolean,
    private readonly handlers: {
      onNotification(method: string, params: unknown): void;
      /** The resolved value is sent back as the result; a rejection with an RpcError is answered with its code (e.g.
       *  NOT_SUPPORTED), any other rejection with error -32603. */
      onServerRequest(method: string, params: unknown): Promise<unknown>;
    },
  ) {}

  /** Feed one stdout line. Returns false when it is not a JSON-RPC message (caller records raw_unparsed). Never throws. */
  handleLine(line: string): boolean {
    let msg: unknown;
    try { msg = JSON.parse(line); } catch { return false; }
    if (!isObj(msg)) return false;
    const id = msg.id;
    const hasId = typeof id === 'number' || typeof id === 'string';
    if (typeof msg.method === 'string') {
      const method = msg.method;
      if (hasId) this.serverRequest(id, method, msg.params);
      else {
        try { this.handlers.onNotification(method, msg.params); } catch { /* a handler bug must not break the read loop */ }
      }
      return true;
    }
    if (hasId && ('result' in msg || 'error' in msg)) {
      const p = this.pending.get(id);
      if (!p) return true; // late or unknown response
      this.pending.delete(id);
      clearTimeout(p.timer);
      if (isObj(msg.error)) {
        const code = typeof msg.error.code === 'number' ? msg.error.code : INTERNAL_ERROR;
        p.reject(new RpcError(code, typeof msg.error.message === 'string' ? msg.error.message : 'rpc error'));
      } else p.resolve(msg.result);
      return true;
    }
    return false;
  }

  request<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        this.write(JSON.stringify({ id, method, params }));
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    try {
      this.write(JSON.stringify(params === undefined ? { method } : { method, params }));
    } catch { /* the process is gone; nothing to tell */ }
  }

  failAll(reason: string): void {
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const p of all) { clearTimeout(p.timer); p.reject(new Error(reason)); }
  }

  private serverRequest(id: number | string, method: string, params: unknown): void {
    let answer: Promise<unknown>;
    try { answer = this.handlers.onServerRequest(method, params); } catch (e) { answer = Promise.reject(e); }
    Promise.resolve(answer).then(
      (result) => this.reply({ id, result: result === undefined ? null : result }),
      (e: unknown) => this.reply({ id, error: { code: e instanceof RpcError ? e.code : INTERNAL_ERROR,
        message: e instanceof Error ? e.message : String(e) } }),
    );
  }

  private reply(obj: Obj): void {
    try { this.write(JSON.stringify(obj)); } catch { /* process gone */ }
  }
}

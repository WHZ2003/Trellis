import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { GraphControl } from '../../src/graph/control.js';
import type { TaskRunnerApi } from '../../src/server/runnerApi.js';
import { startHttpServer } from '../../src/server/http.js';
import { openDb, type Db } from '../../src/store/db.js';

export interface Harness {
  tmp: string; db: Db; url: string; token: string; port: number; webRoot: string | null;
  stopServer(): Promise<void>;
  close(): Promise<void>;
}

export const fakeRunner = (running: string[] = []): TaskRunnerApi => ({
  start: async () => ({ taskId: 'x' }),
  cancel: () => false,
  control: (): GraphControl | null => null,
  respond: () => {},
  running: () => running,
});

/** `running`: the ids the fake runner reports as running; the test may push to it later. */
export async function startHarness(opts: { webRoot?: boolean; running?: string[] } = {}): Promise<Harness> {
  const tmp = path.join(os.tmpdir(), `srv 服务 ${crypto.randomUUID()}`);
  fs.mkdirSync(tmp, { recursive: true });
  const db = openDb(path.join(tmp, 'trellis.db'));
  let webRoot: string | null = null;
  if (opts.webRoot) {
    webRoot = path.join(tmp, 'web');
    fs.mkdirSync(path.join(webRoot, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>t</title>INDEX');
    fs.writeFileSync(path.join(webRoot, 'assets', 'app.js'), 'console.log(1)');
    fs.writeFileSync(path.join(tmp, 'secret.txt'), 'SECRET');
  }
  const srv = await startHttpServer({ db, repoPath: tmp, webRoot, runner: fakeRunner(opts.running) });
  const port = Number(new URL(srv.url).port);
  return {
    tmp, db, url: srv.url, token: srv.token, port, webRoot,
    stopServer: () => srv.close(),
    close: async () => { await srv.close(); db.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); },
  };
}

export interface RawResponse { status: number; headers: http.IncomingHttpHeaders; body: string }

/** A GET/POST with full control over headers (fetch cannot set Host or Origin). */
export function raw(h: { port: number }, method: string, p: string, headers: Record<string, string> = {}, body?: Buffer): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const hasHost = Object.keys(headers).some((k) => k.toLowerCase() === 'host');
    const req = http.request({ host: '127.0.0.1', port: h.port, method, path: p, headers,
      setHost: !hasHost, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

export async function api(h: Harness, p: string, init: { headers?: Record<string, string> } = {}): Promise<{ status: number; json: unknown }> {
  const r = await fetch(`${h.url}${p}`, { headers: { 'X-Trellis-Token': h.token, ...init.headers } });
  return { status: r.status, json: await r.json() as unknown };
}

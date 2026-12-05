import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { CatalogSource } from '../models/catalog.js';
import type { CardService } from '../memory/cards.js';
import type { Db } from '../store/db.js';
import { hasValidToken, newToken, originProblem, sessionCookie, tokensEqual } from './auth.js';
import { createApiRoutes, fail, type RouteResponse } from './routes.js';
import type { TaskRunnerApi } from './runnerApi.js';
import { attachWebSocket } from './ws.js';

export const MAX_BODY_BYTES = 1024 * 1024;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

export interface HttpServerOptions {
  /** The database the task runs use; the service never opens its own connection. */
  db: Db; repoPath: string; webRoot: string | null; port?: number; runner: TaskRunnerApi;
  /** How long a reply to the page may wait for the running task (default 5 s); the page is told it is queued after that. */
  replyTimeoutMs?: number;
  /** Drafts memory cards from the messages the user sends to nodes. */
  cards?: CardService;
  /** The models and efforts the CLIs offer (GET /api/models). */
  catalog?: CatalogSource;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text),
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', ...extra });
  res.end(text);
}

class BodyTooLarge extends Error {}

/** The request body, refused beyond MAX_BODY_BYTES. */
function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) { reject(new BodyTooLarge()); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(new BodyTooLarge()); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** The file for a URL path inside `root`, or null when it does not exist or would leave `root`. */
async function resolveStatic(root: string, pathname: string): Promise<string | null> {
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  if (decoded.includes('\0')) return null;
  try {
    const realRoot = await fs.promises.realpath(root);
    const full = await fs.promises.realpath(path.resolve(realRoot, `.${path.sep}${decoded.replace(/^[/\\]+/, '')}`));
    const rel = path.relative(realRoot, full);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return (await fs.promises.stat(full)).isFile() ? full : null;
  } catch { return null; }
}

async function serveStatic(res: http.ServerResponse, webRoot: string | null, pathname: string, head: boolean): Promise<void> {
  if (webRoot === null) { sendJson(res, 404, { error: 'not found' }); return; }
  const file = (await resolveStatic(webRoot, pathname)) ?? (await resolveStatic(webRoot, '/index.html'));
  if (!file) { sendJson(res, 404, { error: 'not found' }); return; }
  const data = await fs.promises.readFile(file);
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': data.length, 'X-Content-Type-Options': 'nosniff' });
  res.end(head ? undefined : data);
}

/**
 * The local web service on 127.0.0.1: static files, the JSON API (access token in a cookie or `X-Trellis-Token`) and
 * `/ws`. Every request must name this server in Host (and Origin, when sent).
 */
export async function startHttpServer(opts: HttpServerOptions):
  Promise<{ url: string; token: string; close(): Promise<void> }> {
  const token = newToken();
  const serverId = crypto.randomUUID();
  let port = 0;
  const routes = createApiRoutes({ db: opts.db, repoPath: opts.repoPath, runner: opts.runner, serverId,
    ...(opts.cards ? { cards: opts.cards } : {}),
    ...(opts.catalog ? { catalog: opts.catalog } : {}),
    ...(opts.replyTimeoutMs !== undefined ? { replyTimeoutMs: opts.replyTimeoutMs } : {}) });

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const problem = originProblem(req.headers, port);
    if (problem) { sendJson(res, 403, { error: problem }); return; }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';

    if (url.pathname === '/' && url.searchParams.has('t')) {
      if (!tokensEqual(url.searchParams.get('t') ?? '', token)) { sendJson(res, 401, { error: 'unauthorized' }); return; }
      res.writeHead(302, { Location: '/', 'Set-Cookie': sessionCookie(token, port), 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      if (!hasValidToken(req.headers, token, port)) { sendJson(res, 401, { error: 'unauthorized' }); return; }
      let body: Buffer = Buffer.alloc(0);
      if (method !== 'GET' && method !== 'HEAD') {
        try { body = await readBody(req); } catch (e) {
          if (e instanceof BodyTooLarge) { sendJson(res, 413, { error: 'request body too large' }, { Connection: 'close' }); return; }
          throw e;
        }
      }
      const r: RouteResponse = await routes({ method, pathname: url.pathname, query: url.searchParams, body });
      sendJson(res, r.status, r.body);
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') { sendJson(res, 405, { error: 'method not allowed' }); return; }
    await serveStatic(res, opts.webRoot, url.pathname, method === 'HEAD');
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) { res.destroy(); return; }
      const r = fail(500, 'internal error');
      sendJson(res, r.status, r.body);
    });
  });
  const stopWs = attachWebSocket(server, { token, port: () => port, serverId });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  port = (server.address() as AddressInfo).port;

  let closing: Promise<void> | null = null;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    close: () => {
      closing ??= new Promise<void>((resolve) => {
        stopWs();
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closing;
    },
  };
}

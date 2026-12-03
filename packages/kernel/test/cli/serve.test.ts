import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { UsageError } from '../../src/cli/args.js';
import { createTaskRunner } from '../../src/server/taskRunner.js';
import { parseServeArgs, runServe, webRootFor } from '../../src/cli/serve.js';
import { createCard, getCard } from '../../src/memory/store.js';
import type { MemoryCard } from '../../src/memory/types.js';
import { createNode, createTask } from '../../src/store/repo.js';

const tmps: string[] = [];
const mkTmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis-serve-'));
  tmps.push(d);
  return d;
};
afterEach(() => { for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); });

test('parseServeArgs: defaults, flags, and usage errors', () => {
  expect(parseServeArgs([])).toEqual({ repo: '.', sessions: 'persistent' });
  expect(parseServeArgs(['--repo', 'r', '--port', '8080', '--data-dir', 'd']))
    .toEqual({ repo: 'r', port: 8080, dataDir: 'd', sessions: 'persistent' });
  expect(() => parseServeArgs(['--port', 'x'])).toThrow(UsageError);
  expect(() => parseServeArgs(['--port', '70000'])).toThrow(UsageError);
  expect(() => parseServeArgs(['--bogus'])).toThrow(UsageError);
});

test('serve prints the URL with a token and serves index.html', async () => {
  const tmp = mkTmp();
  const web = path.join(tmp, 'web');
  fs.mkdirSync(web);
  fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>t</title>HELLO-INDEX');
  const lines: string[] = [];
  const ac = new AbortController();
  const done = runServe({
    argv: ['--repo', tmp, '--data-dir', path.join(tmp, 'data')], cwd: tmp, webRoot: web, signal: ac.signal,
    print: (l) => lines.push(l),
  });
  await expect.poll(() => lines.length, { timeout: 10_000 }).toBeGreaterThan(0);
  const m = /^Trellis is running at (http:\/\/127\.0\.0\.1:\d+)\/\?t=([0-9A-Za-z_-]+)$/.exec(lines[0] ?? '');
  expect(m).not.toBeNull();
  const base = m?.[1] as string;
  const first = await fetch(`${base}/?t=${m?.[2] as string}`, { redirect: 'manual' });
  expect(first.status).toBe(302);
  const cookie = (first.headers.get('set-cookie') ?? '').split(';')[0] as string;
  expect(cookie).not.toBe('');
  const page = await fetch(`${base}/`, { headers: { cookie } });
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('HELLO-INDEX');
  ac.abort();
  expect(await done).toBe(130);
});

test('serve without a built web app prints "run npm run build first" and returns 1', async () => {
  const tmp = mkTmp();
  const lines: string[] = [];
  const code = await runServe({
    argv: ['--repo', tmp], cwd: tmp, webRoot: path.join(tmp, 'nope'), signal: new AbortController().signal,
    print: (l) => lines.push(l), printErr: (l) => lines.push(l),
  });
  expect(code).toBe(1);
  expect(lines.join('\n')).toContain('run npm run build first');
});

test('a failing runner shutdown still closes the server and the database and is reported', async () => {
  const tmp = mkTmp();
  const web = path.join(tmp, 'web');
  fs.mkdirSync(web);
  fs.writeFileSync(path.join(web, 'index.html'), 'X');
  const lines: string[] = [];
  const errs: string[] = [];
  const ac = new AbortController();
  let dbClosed = false;
  const done = runServe({
    argv: ['--repo', tmp, '--data-dir', path.join(tmp, 'data')], cwd: tmp, webRoot: web, signal: ac.signal,
    print: (l) => lines.push(l), printErr: (l) => errs.push(l),
    createRunner: (deps) => ({ ...createTaskRunner(deps), closeAll: async () => { throw new Error('boom'); } }),
    onDb: (db) => { const close = db.close.bind(db); db.close = () => { dbClosed = true; return close(); }; },
  });
  await expect.poll(() => lines.length, { timeout: 10_000 }).toBeGreaterThan(0);
  const base = /^Trellis is running at (http:\/\/127\.0\.0\.1:\d+)\//.exec(lines[0] ?? '')?.[1] as string;
  ac.abort();
  expect(await done).toBe(130);
  expect(errs.join(' ')).toContain('boom');
  expect(dbClosed).toBe(true);
  await expect(fetch(`${base}/`)).rejects.toThrow();
});

test('F5: serve marks cards left drafting as interrupted at start and closes the card service on shutdown', async () => {
  const tmp = mkTmp();
  const web = path.join(tmp, 'web');
  fs.mkdirSync(web);
  fs.writeFileSync(path.join(web, 'index.html'), 'X');
  const lines: string[] = [];
  const ac = new AbortController();
  let cardId = '';
  let atStart: MemoryCard | undefined;
  let closed = 0;
  const done = runServe({
    argv: ['--repo', tmp, '--data-dir', path.join(tmp, 'data')], cwd: tmp, webRoot: web, signal: ac.signal, print: (l) => lines.push(l),
    onDb: (db) => { // a card that was drafting when the service last went down
      const taskId = createTask(db, { title: 't', description: 'd', repoPath: tmp, mode: 'graph' }).id;
      const nodeId = createNode(db, { taskId, parentId: null, role: 'worker', vendor: 'claude', model: null, brief: 'b', cwd: tmp }).id;
      cardId = createCard(db, { taskId, nodeId, userText: 'x', anchorSeq: null, source: 'manual' }).id;
    },
    createRunner: (deps) => {
      atStart = getCard(deps.db, cardId);
      const cards = deps.cards!;
      const close = cards.close.bind(cards);
      cards.close = () => { closed++; close(); };
      return createTaskRunner(deps);
    },
  });
  await expect.poll(() => lines.length, { timeout: 10_000 }).toBeGreaterThan(0);
  ac.abort();
  expect(await done).toBe(130);
  expect(atStart).toMatchObject({ status: 'failed', error: 'interrupted' });
  expect(closed).toBe(1);
});

test('serve rejects a missing repo directory', async () => {
  const tmp = mkTmp();
  await expect(runServe({ argv: ['--repo', path.join(tmp, 'missing')], cwd: tmp, webRoot: tmp, signal: new AbortController().signal }))
    .rejects.toThrow(UsageError);
});

test('webRootFor points at the web package dist, in the repo and from a build', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  expect(webRootFor()).toBe(path.resolve(here, '../../../web/dist'));
});

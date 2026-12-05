import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { parseRunArgs, resolveRunPaths, UsageError } from '../../src/cli/args.js';
import { runGraphInteractive } from '../../src/cli/graphInteractive.js';
import type { PlanNodeSpec, PlanSpec } from '../../src/graph/plan.js';
import type { TurnInput } from '../../src/graph/nodeRunner.js';
import { createTaskRunner } from '../../src/server/taskRunner.js';
import type { CatalogSource } from '../../src/models/catalog.js';
import { sourceOf } from '../helpers/catalog.js';
import { cleanupTempRepos, makeTempRepo } from '../helpers/gitRepo.js';
import { memoryToolHost, scriptedExecutor, type ScriptResult } from '../helpers/graphHarness.js';

const T = 30_000;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async <V>(get: () => Promise<V | undefined | false> | V | undefined | false, ms = 15_000): Promise<V> => {
  for (const end = Date.now() + ms; ; await sleep(15)) {
    const v = await get();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
  }
};
afterEach(() => { cleanupTempRepos(); });

const spec = (key: string): PlanNodeSpec => ({
  key, title: `Title ${key}`, goal: `Goal of ${key}`, deliverables: `${key}.txt`,
  doneCommands: [`node -e "process.exit(require('fs').existsSync('${key}.txt')?0:1)"`],
});
const isPlanning = (p: string): boolean => p.startsWith('[from: kernel]\nYou are the master agent');
const isWake = (p: string): boolean => p.startsWith('[from: kernel]\nChild nodes have finished');
const writeOwn = async (i: TurnInput): Promise<ScriptResult> => ({ writes: { [`${i.node.key}.txt`]: `${i.node.key}\n` } });

async function start(opts: { noWeb?: boolean; extra?: string[]; catalog?: CatalogSource } = {}) {
  const r = await makeTempRepo();
  const root = path.dirname(r.dir);
  const web = path.join(root, 'web');
  fs.mkdirSync(web);
  fs.writeFileSync(path.join(web, 'index.html'), 'INDEX');
  const plan: PlanSpec = { nodes: [spec('a')] };
  const host = memoryToolHost();
  const exec = scriptedExecutor(async (i) => {
    if (i.node.key !== 'master') return writeOwn(i);
    if (isPlanning(i.prompt)) await host.handlers().planSubmit(i.node.id, plan);
    else if (isWake(i.prompt)) await host.handlers().taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  });
  const args = resolveRunPaths(parseRunArgs(['--task', 'task.md', '--repo', r.dir, '--mode', 'graph', '--data-dir', 'data', '--out', 'metrics.json',
    '--no-review', ...(opts.extra ?? [])]), root);
  const lines: string[] = [];
  const errs: string[] = [];
  const ac = new AbortController();
  const done = runGraphInteractive({
    args, graph: args.graph!, dataDir: args.dataDir!, title: 'Build the demo.', text: 'Build the demo.\nMore.\n', signal: ac.signal,
    webRoot: opts.noWeb ? path.join(root, 'nope') : web, lingerMs: 50, catalog: opts.catalog ?? sourceOf(),
    print: (l) => lines.push(l), printErr: (l) => errs.push(l),
    createRunner: (deps) => createTaskRunner({ ...deps, exec, startTools: host.start, limits: { checkTimeoutMs: 20_000 } }),
  });
  return { r, plan, lines, errs, ac, done, host };
}

type Client = { base: string; call(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> };
async function connect(lines: string[]): Promise<Client> {
  await until(() => lines.length > 0);
  const m = /^Trellis is running at (http:\/\/127\.0\.0\.1:\d+)\/\?t=([0-9A-Za-z_-]+)$/.exec(lines[0] ?? '');
  expect(m).not.toBeNull();
  const base = m![1]!;
  const first = await fetch(`${base}/?t=${m![2]!}`, { redirect: 'manual' });
  const cookie = (first.headers.get('set-cookie') ?? '').split(';')[0]!;
  expect(cookie).not.toBe('');
  return {
    base,
    async call(method, p, body) {
      const res = await fetch(`${base}${p}`, {
        method, headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, json: await res.json() };
    },
  };
}
const openRequest = (c: Client, kind: string) =>
  until(async () => {
    const session = (await c.call('GET', '/api/session')).json as { running: string[] };
    for (const id of session.running) {
      const snap = (await c.call('GET', `/api/tasks/${id}`)).json;
      const hit = snap.requests.find((q: any) => q.kind === kind);
      if (hit) return hit;
    }
    return undefined;
  });

test('an interactive run: plan and final merge approved over HTTP, exit code 0, main has the work', async () => {
  const e = await start();
  const c = await connect(e.lines);
  const review = await openRequest(c, 'plan_review');
  expect((await c.call('POST', `/api/requests/${review.id}`, { decision: 'approve', plan: e.plan })).status).toBe(200);
  const merge = await openRequest(c, 'approval');
  expect(merge.approvalKind).toBe('final_merge');
  expect((await c.call('POST', `/api/requests/${merge.id}`, { approved: true })).status).toBe(200);
  expect(await e.done).toBe(0);
  expect(e.errs.join('\n')).toContain('[trellis] task done');
  expect(fs.existsSync(path.join(e.r.dir, 'a.txt'))).toBe(true);
  expect(e.host.closed()).toBe(true);
}, T);

test('the final merge declined: done but not merged, exit code 3, and the kernel notice is printed', async () => {
  const e = await start();
  const c = await connect(e.lines);
  const review = await openRequest(c, 'plan_review');
  await c.call('POST', `/api/requests/${review.id}`, { decision: 'approve', plan: e.plan });
  const merge = await openRequest(c, 'approval');
  await c.call('POST', `/api/requests/${merge.id}`, { approved: false });
  expect(await e.done).toBe(3);
  // F2: like the headless graph mode, the interactive run prints the kernel's notices.
  expect(e.errs.join('\n')).toMatch(/\[trellis\] The task finished, but Trellis did not merge it into main: the final merge was not approved\. .*git merge trellis\//);
}, T);

test('Ctrl+C during an interactive run cancels the task and exits 130', async () => {
  const e = await start();
  const c = await connect(e.lines);
  await openRequest(c, 'plan_review');
  e.ac.abort();
  expect(await e.done).toBe(130);
  await expect(fetch(`${c.base}/`)).rejects.toThrow();
}, T);

test('an interactive run checks --claude-effort against the catalog: a usage error before the link is printed', async () => {
  const e = await start({ extra: ['--claude-effort', 'turbo'] });
  await expect(e.done).rejects.toThrow(UsageError);
  await expect(e.done).rejects.toThrow('--claude-effort: effort "turbo" is not supported by claude; use one of: low, medium, high, xhigh, max, or leave it out.');
  expect(e.lines).toEqual([]);
}, T);

test('an interactive run whose --vendors lacks the default master vendor is a usage error before the link is printed', async () => {
  const e = await start({ extra: ['--vendors', 'codex'] });
  await expect(e.done).rejects.toThrow(UsageError);
  await expect(e.done).rejects.toThrow('--vendors must include the master vendor (claude)');
  expect(e.lines).toEqual([]);
}, T);

test('without --master the request sent to the runner has no masterVendor; with it, it has', async () => {
  for (const extra of [[], ['--master', 'claude']]) {
    const seen: unknown[] = [];
    const r = await makeTempRepo();
    const root = path.dirname(r.dir);
    const web = path.join(root, 'web');
    fs.mkdirSync(web);
    fs.writeFileSync(path.join(web, 'index.html'), 'INDEX');
    const args = resolveRunPaths(parseRunArgs(['--task', 'task.md', '--repo', r.dir, '--mode', 'graph', '--data-dir', 'data', '--no-review', ...extra]), root);
    await runGraphInteractive({
      args, graph: args.graph!, dataDir: args.dataDir!, title: 't', text: 'x', signal: new AbortController().signal, webRoot: web, lingerMs: 0,
      catalog: sourceOf(), print: () => {}, printErr: () => {},
      createRunner: (deps) => ({
        ...createTaskRunner(deps),
        start: async (req) => { seen.push(req); throw new UsageError('stop here'); },
      }),
    }).catch(() => undefined);
    expect(seen).toHaveLength(1);
    expect('masterVendor' in (seen[0] as object)).toBe(extra.length > 0);
  }
}, T);

test('without a built web app: the serve message and exit code 1', async () => {
  const e = await start({ noWeb: true });
  expect(await e.done).toBe(1);
  expect(e.errs.join('\n')).toContain('run npm run build first');
  expect(e.lines).toEqual([]);
}, T);

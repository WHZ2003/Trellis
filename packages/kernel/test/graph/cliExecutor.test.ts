import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { AgentAdapter, AgentEvent, NodeRecord, TurnRequest } from '../../src/core/types.js';
import { createCliExecutor, turnRequestFor, type TurnInput } from '../../src/graph/nodeRunner.js';
import { addWorktree } from '../../src/git/git.js';
import { openDb, type Db } from '../../src/store/db.js';
import { createNode, createTask, getNode, listEvents, setNodeSession } from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo, tempWorktreePath } from '../helpers/gitRepo.js';
import { makeFakeAdapter } from '../helpers/fakeAdapter.js';
import { parseFakeLine } from '../helpers/fakeCliParse.js';
import { writeLines } from '../helpers/proc.js';

let db: Db;
let repoDir: string;
let taskId: string;

beforeEach(async () => {
  const { dir } = await makeTempRepo();
  repoDir = dir;
  db = openDb(path.join(path.dirname(dir), 'ga.sqlite'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: dir, mode: 'graph' }).id;
});
afterEach(() => { db.close(); cleanupTempRepos(); });

async function mkNode(model: string | null = null): Promise<NodeRecord> {
  const wt = tempWorktreePath(repoDir, 'wt 节点');
  await addWorktree(repoDir, wt, { branch: 'b-cli', base: 'main' });
  return createNode(db, {
    taskId, parentId: null, role: 'worker', vendor: 'fake', model, brief: 'b', cwd: wt, key: 'k1', title: 'T',
  });
}

function recording(inner: AgentAdapter): AgentAdapter & { reqs: TurnRequest[] } {
  const reqs: TurnRequest[] = [];
  return { ...inner, reqs, buildCommand: (req, ctx) => { reqs.push(req); return inner.buildCommand(req, ctx); } };
}

const input = (node: NodeRecord, over: Partial<TurnInput> = {}): TurnInput => ({
  node, prompt: 'hello', resume: false, autonomy: 'edits', allowCommands: [], noSubagents: false,
  timeoutMs: 20000, signal: new AbortController().signal, ...over,
});

test('persists events in order, records the session, forwards onEvent and reports the outcome', async () => {
  const node = await mkNode();
  const lines = writeLines(path.dirname(repoDir), 'ok.jsonl',
    [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }, { type: 'done', ok: true, session: 'sess-1' }]);
  const forwarded: [string, AgentEvent][] = [];
  const exec = createCliExecutor({
    db, adapterFor: () => makeFakeAdapter({ FAKE_LINES: lines }), onEvent: (id, e) => forwarded.push([id, e]),
  });
  const out = await exec.run(input(node));
  expect(out.ok).toBe(true);
  expect(out.sessionId).toBe('sess-1');
  const stored = listEvents(db, node.id);
  expect(stored.map((e) => e.event.kind)).toEqual(['prompt', 'assistant_text', 'assistant_text', 'session_started', 'turn_completed']);
  expect(stored[0]!.event).toEqual({ kind: 'prompt', text: 'hello' });
  expect(stored.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
  expect(getNode(db, node.id)!.sessionId).toBe('sess-1');
  expect(forwarded).toHaveLength(5);
  expect(forwarded.every(([id]) => id === node.id)).toBe(true);
  expect(forwarded.map(([, e]) => e)).toEqual(stored.map((e) => e.event));
});

test('the per-turn executor forwards every persisted event to TurnInput.onEvent and survives it throwing', async () => {
  const node = await mkNode();
  const lines = writeLines(path.dirname(repoDir), 'ev.jsonl', [{ type: 'text', text: 'one' }, { type: 'done', ok: true, session: 's' }]);
  const got: AgentEvent[] = [];
  const out = await createCliExecutor({ db, adapterFor: () => makeFakeAdapter({ FAKE_LINES: lines }) })
    .run(input(node, { onEvent: (e) => { got.push(e); throw new Error('boom'); } }));
  expect(out.ok).toBe(true);
  expect(got).toEqual(listEvents(db, node.id).map((e) => e.event));
  expect(got.map((e) => e.kind)).toEqual(['prompt', 'assistant_text', 'session_started', 'turn_completed']);
});

test('a turn the CLI reports as failed gives ok false', async () => {
  const node = await mkNode();
  const lines = writeLines(path.dirname(repoDir), 'bad.jsonl', [{ type: 'done', ok: false, session: 's' }]);
  const out = await createCliExecutor({ db, adapterFor: () => makeFakeAdapter({ FAKE_LINES: lines }) }).run(input(node));
  expect(out.ok).toBe(false);
});

test('resume uses the stored session id; model, autonomy, mcp, allowCommands, noSubagents pass through; cwd is node.cwd', async () => {
  const node = await mkNode('m-1');
  setNodeSession(db, node.id, 'stored-session');
  const adapter = recording({
    vendor: 'fake',
    buildCommand: (req) => ({
      file: process.execPath,
      args: ['-e', `console.log(JSON.stringify({type:'text',text:process.cwd()}))`],
      env: {}, stdin: req.prompt,
    }),
    parseLine: parseFakeLine,
    versionCommand: () => ({ file: process.execPath, args: ['--version'] }),
  });
  const mcp = { name: 'trellis', url: 'http://127.0.0.1:1/mcp' };
  const out = await createCliExecutor({ db, adapterFor: () => adapter }).run(
    input(getNode(db, node.id)!, { resume: true, autonomy: 'full', mcp, allowCommands: ['npm test'], noSubagents: true }),
  );
  expect(out.finalText).toBeDefined();
  expect(adapter.reqs).toEqual([{
    prompt: 'hello', resumeSessionId: 'stored-session', model: 'm-1', autonomy: 'full', mcp,
    allowCommands: ['npm test'], noSubagents: true, toolTimeoutMs: 20000,
  }]);
  const text = listEvents(db, node.id).map((e) => e.event).find((e) => e.kind === 'assistant_text');
  expect(fs.realpathSync(text!.kind === 'assistant_text' ? text!.text : '')).toBe(fs.realpathSync(node.cwd));
});

test('resume without a stored session starts fresh and persists a notice', async () => {
  const node = await mkNode();
  const lines = writeLines(path.dirname(repoDir), 'ok2.jsonl', [{ type: 'done', ok: true, session: 'new' }]);
  const adapter = recording(makeFakeAdapter({ FAKE_LINES: lines }));
  await createCliExecutor({ db, adapterFor: () => adapter }).run(input(node, { resume: true }));
  expect(adapter.reqs[0]).not.toHaveProperty('resumeSessionId');
  expect(adapter.reqs[0]).not.toHaveProperty('model');
  const kinds = listEvents(db, node.id).map((e) => e.event.kind);
  expect(kinds.slice(0, 2)).toEqual(['prompt', 'notice']);
});

test('a failing spawn resolves with ok false and an error, never rejects', async () => {
  const node = await mkNode();
  const adapter: AgentAdapter = {
    ...makeFakeAdapter({}),
    buildCommand: () => ({ file: path.join(repoDir, 'no-such-binary-xyz'), args: [], env: {}, stdin: '' }),
  };
  const out = await createCliExecutor({ db, adapterFor: () => adapter }).run(input(node));
  expect(out.ok).toBe(false);
  expect(out.error).toBeTruthy();
});

test('an adapter that throws also resolves with ok false', async () => {
  const node = await mkNode();
  const out = await createCliExecutor({ db, adapterFor: () => { throw new Error('no adapter'); } }).run(input(node));
  expect(out).toMatchObject({ ok: false, error: 'no adapter' });
});

test('every node turn with an endpoint gets the turn timeout as tool timeout; only Claude turns get the permission tool', async () => {
  const mcp = { name: 'trellis', url: 'http://127.0.0.1:1/mcp' };
  const lines = writeLines(path.dirname(repoDir), 'ok3.jsonl', [{ type: 'done', ok: true, session: 's' }]);
  const seen: Record<string, TurnRequest> = {};
  const base = await mkNode();
  const run = async (vendor: 'claude' | 'codex', withMcp: boolean): Promise<TurnRequest> => {
    const node = { ...base, vendor };
    const adapter = recording(makeFakeAdapter({ FAKE_LINES: lines }));
    await createCliExecutor({ db, adapterFor: () => adapter }).run(input(node, { timeoutMs: 123_000, ...(withMcp ? { mcp } : {}) }));
    return (seen[`${vendor}${withMcp}`] = adapter.reqs[0]!);
  };
  expect(await run('claude', true)).toMatchObject({ permissionTool: 'mcp__trellis__permission', toolTimeoutMs: 123_000 });
  expect(await run('codex', true)).toMatchObject({ toolTimeoutMs: 123_000 });
  expect(seen.codextrue).not.toHaveProperty('permissionTool');
  expect(await run('claude', false)).not.toHaveProperty('permissionTool');
  expect(seen.claudefalse).not.toHaveProperty('toolTimeoutMs');
});

test('only Claude turns get hookUrl and systemPromptFile', async () => {
  const mcp = { name: 'trellis', url: 'http://127.0.0.1:1/mcp', hookUrl: 'http://127.0.0.1:1/hook' };
  const base = await mkNode();
  const run = (vendor: 'claude' | 'codex', over: Partial<TurnInput>) => turnRequestFor(input({ ...base, vendor }, over));
  expect(run('claude', { mcp, systemPromptFile: '/d/core.md' })).toMatchObject({ hookUrl: mcp.hookUrl, systemPromptFile: '/d/core.md' });
  const cx = run('codex', { mcp, systemPromptFile: '/d/core.md' });
  expect(cx).not.toHaveProperty('hookUrl');
  expect(cx).not.toHaveProperty('systemPromptFile');
  expect(run('claude', { mcp: { name: 'trellis', url: 'u' } })).not.toHaveProperty('hookUrl');
});

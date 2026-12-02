import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { AgentEvent, NodeRecord, TurnOutcome, Vendor } from '../../src/core/types.js';
import { SESSION_IDLE_MS, createSessionExecutor } from '../../src/graph/sessionExecutor.js';
import type { TurnExecutor, TurnInput } from '../../src/graph/nodeRunner.js';
import { SessionStartError, type AgentSession, type InterjectResult, type SessionOpen } from '../../src/adapters/session.js';
import { openDb, type Db } from '../../src/store/db.js';
import { createNode, createTask, getNode, listEvents, setNodeSession } from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo } from '../helpers/gitRepo.js';

let db: Db;
let repoDir: string;
let node: NodeRecord;

beforeEach(async () => {
  const { dir } = await makeTempRepo();
  repoDir = dir;
  db = openDb(path.join(path.dirname(dir), 'ga.sqlite'));
  const taskId = createTask(db, { title: 't', description: 'd', repoPath: dir, mode: 'graph' }).id;
  node = createNode(db, { taskId, parentId: null, role: 'worker', vendor: 'claude', model: null, brief: 'b', cwd: dir, key: 'k1', title: 'T' });
});
afterEach(() => { vi.useRealTimers(); db.close(); cleanupTempRepos(); });

const OK: TurnOutcome = { ok: true, exitCode: 0, timedOut: false, canceled: false, finalText: 'done' };

class FakeSession implements AgentSession {
  alive = true;
  sessionId: string | undefined;
  prompts: string[] = [];
  interjected: string[] = [];
  closes = 0;
  interjectResult: InterjectResult = 'sent';
  /** Events emitted through onEvent during turn(). */
  emitDuring: AgentEvent[] = [];
  constructor(readonly o: SessionOpen, sessionId?: string) { this.sessionId = sessionId; }
  async turn(prompt: string): Promise<TurnOutcome> {
    this.prompts.push(prompt);
    for (const e of this.emitDuring) this.o.onEvent(e);
    return { ...OK, ...(this.sessionId ? { sessionId: this.sessionId } : {}) };
  }
  interject(text: string): InterjectResult {
    if (this.interjectResult === 'sent') this.interjected.push(text);
    return this.interjectResult;
  }
  async close(): Promise<void> { this.closes++; this.alive = false; }
}

function pool(script: (o: SessionOpen, n: number) => FakeSession | Error = (o) => new FakeSession(o)) {
  const opened: FakeSession[] = [];
  const vendors: Vendor[] = [];
  const openSession = async (v: Vendor, o: SessionOpen): Promise<AgentSession> => {
    vendors.push(v);
    const s = script(o, opened.length);
    if (s instanceof Error) throw s;
    opened.push(s);
    return s;
  };
  return { opened, vendors, openSession };
}

const input = (over: Partial<TurnInput> = {}): TurnInput => ({
  node: getNode(db, node.id)!, prompt: 'hello', resume: false, autonomy: 'edits', allowCommands: [], noSubagents: false,
  timeoutMs: 20000, signal: new AbortController().signal, ...over,
});

const kinds = () => listEvents(db, node.id).map((e) => e.event.kind);

test('consecutive turns of a node reuse one session', async () => {
  const p = pool();
  const exec = createSessionExecutor({ db, openSession: p.openSession });
  expect((await exec.run(input({ prompt: 'one' }))).ok).toBe(true);
  await exec.run(input({ prompt: 'two', resume: true }));
  expect(p.opened).toHaveLength(1);
  expect(p.opened[0]!.prompts).toEqual(['one', 'two']);
  expect(p.vendors).toEqual(['claude']);
  await exec.release(node.id);
});

test("a reopened session resumes from the node's stored session id", async () => {
  const p = pool();
  const exec = createSessionExecutor({ db, openSession: p.openSession });
  await exec.run(input());
  expect(p.opened[0]!.o.req.resumeSessionId).toBeUndefined();
  await exec.release(node.id);
  setNodeSession(db, node.id, 'sess-9');
  await exec.run(input({ resume: true }));
  expect(p.opened).toHaveLength(2);
  expect(p.opened[1]!.o.req.resumeSessionId).toBe('sess-9');
  expect(p.opened[1]!.o.cwd).toBe(node.cwd);
  await exec.release(node.id);
});

test('events, the prompt and the session id are persisted and forwarded', async () => {
  const p = pool((o) => {
    const s = new FakeSession(o);
    s.emitDuring = [{ kind: 'session_started', sessionId: 'sess-1' }, { kind: 'assistant_text', text: 'hi' }];
    return s;
  });
  const forwarded: AgentEvent[] = [];
  const exec = createSessionExecutor({ db, openSession: p.openSession, onEvent: (_id, e) => forwarded.push(e) });
  await exec.run(input({ prompt: 'go' }));
  expect(kinds()).toEqual(['prompt', 'session_started', 'assistant_text']);
  expect(listEvents(db, node.id)[0]!.event).toEqual({ kind: 'prompt', text: 'go' });
  expect(getNode(db, node.id)!.sessionId).toBe('sess-1');
  expect(forwarded.map((e) => e.kind)).toEqual(['prompt', 'session_started', 'assistant_text']);
  await exec.release(node.id);
});

test('late session events (no turn in flight) are persisted but never end a run', async () => {
  const p = pool();
  const exec = createSessionExecutor({ db, openSession: p.openSession });
  await exec.run(input());
  p.opened[0]!.o.onEvent({ kind: 'usage', inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd: null });
  expect(kinds()).toEqual(['prompt', 'usage']);
  await exec.release(node.id);
});

test("interject sends to the session and persists an interjected prompt; 'no_turn' without a turn in flight", async () => {
  const p = pool();
  const exec = createSessionExecutor({ db, openSession: p.openSession });
  expect(exec.interject(node.id, 'nobody home')).toBe('no_turn');
  expect(kinds()).toEqual([]);
  await exec.run(input());
  expect(exec.interject(node.id, 'also this')).toBe('sent');
  expect(p.opened[0]!.interjected).toEqual(['also this']);
  expect(listEvents(db, node.id).at(-1)!.event).toEqual({ kind: 'prompt', text: 'also this', interjected: true });
  p.opened[0]!.interjectResult = 'no_turn';
  const before = kinds().length;
  expect(exec.interject(node.id, 'late')).toBe('no_turn');
  expect(kinds()).toHaveLength(before);
  await exec.release(node.id);
});

test('a SessionStartError falls back to the per-turn executor for that node only, with one notice', async () => {
  const fbRuns: string[] = [];
  const fallback: TurnExecutor = { async run(i) { fbRuns.push(i.node.id); return OK; } };
  const p = pool(() => new SessionStartError('handshake failed'));
  const exec = createSessionExecutor({ db, openSession: p.openSession, fallback });
  expect((await exec.run(input())).ok).toBe(true);
  await exec.run(input({ resume: true }));
  expect(fbRuns).toEqual([node.id, node.id]);
  expect(p.vendors).toHaveLength(1); // not retried for this node
  const notices = listEvents(db, node.id).filter((e) => e.event.kind === 'notice');
  expect(notices).toHaveLength(1);
  expect(notices[0]!.event).toEqual({
    kind: 'notice', level: 'warning',
    message: 'persistent session could not start (handshake failed); this node runs one process per turn from now on',
  });
  expect(kinds()).not.toContain('prompt'); // the fallback emits its own prompt
  expect(exec.interject(node.id, 'x')).toBe('no_turn');

  // another node still gets a session
  const other = createNode(db, { taskId: node.taskId, parentId: null, role: 'worker', vendor: 'codex', model: null, brief: 'b', cwd: repoDir, key: 'k2', title: 'T2' });
  const p2 = pool();
  const exec2 = createSessionExecutor({ db, openSession: p2.openSession, fallback });
  await exec2.run(input({ node: other }));
  expect(p2.vendors).toEqual(['codex']);
  await exec2.release(other.id);
});

test('an unexpected open failure fails the turn without rejecting and without falling back', async () => {
  const p = pool(() => new Error('boom'));
  const exec = createSessionExecutor({ db, openSession: p.openSession });
  const out = await exec.run(input());
  expect(out.ok).toBe(false);
  expect(out.error).toBe('boom');
});

test('an idle session is closed after idleMs and the next turn reopens it with resume', async () => {
  vi.useFakeTimers();
  const p = pool((o) => new FakeSession(o, 'sess-a'));
  const exec = createSessionExecutor({ db, openSession: p.openSession, idleMs: 1000 });
  await exec.run(input());
  setNodeSession(db, node.id, 'sess-a');
  await vi.advanceTimersByTimeAsync(999);
  expect(p.opened[0]!.closes).toBe(0);
  await vi.advanceTimersByTimeAsync(2);
  expect(p.opened[0]!.closes).toBe(1);
  expect(exec.interject(node.id, 'x')).toBe('no_turn');
  await exec.run(input({ resume: true }));
  expect(p.opened).toHaveLength(2);
  expect(p.opened[1]!.o.req.resumeSessionId).toBe('sess-a');
  // a new turn cancels the pending idle timer
  await vi.advanceTimersByTimeAsync(500);
  await exec.run(input());
  await vi.advanceTimersByTimeAsync(700);
  expect(p.opened[1]!.closes).toBe(0);
  await exec.release(node.id);
  expect(vi.getTimerCount()).toBe(0);
});

test('the default idle time is five minutes', () => {
  expect(SESSION_IDLE_MS).toBe(300_000);
});

test('a session that died is reopened on the next turn', async () => {
  const p = pool();
  const exec = createSessionExecutor({ db, openSession: p.openSession });
  await exec.run(input());
  p.opened[0]!.alive = false;
  await exec.run(input({ resume: true }));
  expect(p.opened).toHaveLength(2);
  expect(p.opened[0]!.closes).toBe(1);
  expect(p.opened[1]!.prompts).toEqual(['hello']);
  await exec.release(node.id);
});

test('release closes the session and is idempotent', async () => {
  vi.useFakeTimers();
  const p = pool();
  const exec = createSessionExecutor({ db, openSession: p.openSession });
  await exec.run(input());
  await exec.release(node.id);
  await exec.release(node.id);
  await exec.release('unknown-node');
  expect(p.opened[0]!.closes).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
  expect(exec.interject(node.id, 'x')).toBe('no_turn');
});

test('release never rejects even if close throws', async () => {
  const p = pool((o) => {
    const s = new FakeSession(o);
    s.close = async () => { throw new Error('nope'); };
    return s;
  });
  const exec = createSessionExecutor({ db, openSession: p.openSession });
  await exec.run(input());
  await expect(exec.release(node.id)).resolves.toBeUndefined();
});

test('approve from the turn input reaches the opened session', async () => {
  const p = pool();
  const exec = createSessionExecutor({ db, openSession: p.openSession });
  const approve = async () => true;
  await exec.run(input({ approve }));
  expect(p.opened[0]!.o.approve).toBe(approve);
  await exec.release(node.id);
  const p2 = pool();
  const exec2 = createSessionExecutor({ db, openSession: p2.openSession });
  await exec2.run(input());
  expect('approve' in p2.opened[0]!.o).toBe(false);
  await exec2.release(node.id);
});

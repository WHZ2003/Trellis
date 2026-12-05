import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { AgentEvent, NodeRecord, TurnOutcome, Vendor } from '../../src/core/types.js';
import { SESSION_IDLE_MS, SESSION_MAX_IDLE, createSessionExecutor } from '../../src/graph/sessionExecutor.js';
import type { TurnExecutor, TurnInput } from '../../src/graph/nodeRunner.js';
import { SessionStartError, type AgentSession, type InterjectResult, type SessionOpen } from '../../src/adapters/session.js';
import { openDb, type Db } from '../../src/store/db.js';
import { createNode, createTask, getNode, listEvents, setNodeSession, updateNode } from '../../src/store/repo.js';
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
  /** Overrides the next turn's outcome (used once). */
  next: Partial<TurnOutcome> | undefined;
  constructor(readonly o: SessionOpen, sessionId?: string) { this.sessionId = sessionId; }
  async turn(prompt: string): Promise<TurnOutcome> {
    this.prompts.push(prompt);
    for (const e of this.emitDuring) this.o.onEvent(e);
    const over = this.next ?? {};
    this.next = undefined;
    return { ...OK, ...(this.sessionId ? { sessionId: this.sessionId } : {}), ...over };
  }
  /** Kernel interjections (steers), kept apart from the user's. */
  kernelInterjected: string[] = [];
  interject(text: string, opts?: { kernel?: boolean }): InterjectResult {
    if (this.interjectResult === 'sent') (opts?.kernel ? this.kernelInterjected : this.interjected).push(text);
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

/** A session whose open and close settle only when the test says so, tracking how many are live at once. */
function gated() {
  const live = new Set<FakeSession>();
  let peak = 0;
  const opens: { release: () => void }[] = [];
  const closeGates: (() => void)[] = [];
  const all: FakeSession[] = [];
  const openSession = (_v: Vendor, o: SessionOpen): Promise<AgentSession> => new Promise((resolve) => {
    opens.push({
      release: () => {
        const s = new FakeSession(o);
        const realClose = s.close.bind(s);
        s.close = () => new Promise<void>((done) => {
          closeGates.push(() => { void realClose().then(() => { live.delete(s); done(); }); });
        });
        live.add(s); all.push(s); peak = Math.max(peak, live.size);
        resolve(s);
      },
    });
  });
  return { openSession, opens, closeGates, all, live, peak: () => peak };
}
const tick = async (n = 5): Promise<void> => { for (let i = 0; i < n; i++) await Promise.resolve(); };

test('two overlapping runs for one node open exactly one session', async () => {
  const g = gated();
  const exec = createSessionExecutor({ db, openSession: g.openSession });
  const a = exec.run(input({ prompt: 'a' }));
  const b = exec.run(input({ prompt: 'b' }));
  await tick();
  expect(g.opens).toHaveLength(1);
  g.opens[0]!.release();
  await Promise.all([a, b]);
  expect(g.all).toHaveLength(1);
  expect(g.all[0]!.prompts.sort()).toEqual(['a', 'b']);
  const rel = exec.release(node.id);
  await tick();
  g.closeGates.shift()!();
  await rel;
  expect(g.live.size).toBe(0);
});

test('release while an open is pending closes that session, and a later run opens a fresh one', async () => {
  const g = gated();
  const exec = createSessionExecutor({ db, openSession: g.openSession });
  const first = exec.run(input({ prompt: 'a' }));
  await tick();
  const rel = exec.release(node.id);
  g.opens[0]!.release();
  await first;
  await tick();
  expect(g.closeGates).toHaveLength(1); // the released open's session is being closed
  const second = exec.run(input({ prompt: 'b' }));
  await tick();
  expect(g.opens).toHaveLength(1); // waits for the close before opening
  g.closeGates.shift()!();
  await rel;
  await tick();
  expect(g.opens).toHaveLength(2);
  g.opens[1]!.release();
  await second;
  expect(g.peak()).toBe(1);
  expect(g.live.size).toBe(1);
  expect(g.all[1]!.prompts).toEqual(['b']);
  const rel2 = exec.release(node.id);
  await tick();
  g.closeGates.shift()!();
  await rel2;
});

test('a run arriving while an idle close is settling waits for it: one live session per node', async () => {
  vi.useFakeTimers();
  const g = gated();
  const exec = createSessionExecutor({ db, openSession: g.openSession, idleMs: 1000 });
  const first = exec.run(input());
  await vi.advanceTimersByTimeAsync(0);
  g.opens[0]!.release();
  await first;
  await vi.advanceTimersByTimeAsync(1001);
  expect(g.closeGates).toHaveLength(1); // idle close started, not settled
  const second = exec.run(input({ resume: true }));
  await vi.advanceTimersByTimeAsync(0);
  expect(g.opens).toHaveLength(1);
  g.closeGates.shift()!();
  await vi.advanceTimersByTimeAsync(0);
  expect(g.opens).toHaveLength(2);
  g.opens[1]!.release();
  await second;
  expect(g.peak()).toBe(1);
  const rel = exec.release(node.id);
  await vi.advanceTimersByTimeAsync(0);
  g.closeGates.shift()!();
  await rel;
  expect(vi.getTimerCount()).toBe(0);
});

test('late session events (no turn in flight) are persisted without affecting the stored run', async () => {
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

test("steer sends a kernel interjection only into a Codex node's turn in flight and persists nothing", async () => {
  const cx = createNode(db, { taskId: node.taskId, parentId: null, role: 'worker', vendor: 'codex', model: null, brief: 'b', cwd: repoDir, key: 'cx', title: 'C' });
  const p = pool((o) => {
    const s = new FakeSession(o);
    s.emitDuring = [{ kind: 'assistant_text', text: 'working' }];
    return s;
  });
  const exec = createSessionExecutor({ db, openSession: p.openSession });
  const during: InterjectResult[] = [];
  const steerOn = (id: string) => (e: AgentEvent): void => { if (e.kind === 'assistant_text') during.push(exec.steer(id, `memory for ${id}`)); };
  expect(exec.steer(cx.id, 'early')).toBe('no_turn');
  await exec.run(input({ node: cx, onEvent: steerOn(cx.id) }));
  expect(during).toEqual(['sent']);
  expect(p.opened[0]!.kernelInterjected).toEqual([`memory for ${cx.id}`]);
  expect(p.opened[0]!.interjected).toEqual([]);
  expect(listEvents(db, cx.id).map((e) => e.event)).toEqual([{ kind: 'prompt', text: 'hello' }, { kind: 'assistant_text', text: 'working' }]);
  expect(exec.steer(cx.id, 'idle')).toBe('no_turn'); // the session is live, but no turn is in flight
  expect(p.opened[0]!.kernelInterjected).toHaveLength(1);
  expect(exec.takeUndelivered(cx.id)).toEqual([]);
  // A Claude node's session is never steered.
  await exec.run(input({ onEvent: steerOn(node.id) }));
  expect(during).toEqual(['sent', 'no_turn']);
  expect(p.opened[1]!.kernelInterjected).toEqual([]);
  await exec.release(cx.id);
  await exec.release(node.id);
});

test('takeUndelivered returns the interjections stopped turns never took in, once, in order', async () => {
  const p = pool();
  const exec = createSessionExecutor({ db, openSession: p.openSession });
  expect(exec.takeUndelivered(node.id)).toEqual([]);
  await exec.run(input({ prompt: 'one' }));
  const s = p.opened[0]!;
  s.next = { ok: false, canceled: true, undelivered: ['a', 'b'] };
  expect(await exec.run(input({ prompt: 'two' }))).toMatchObject({ canceled: true });
  s.next = { ok: false, error: 'boom', undelivered: ['c'] };
  await exec.run(input({ prompt: 'three' }));
  expect(exec.takeUndelivered('another-node')).toEqual([]);
  expect(exec.takeUndelivered(node.id)).toEqual(['a', 'b', 'c']);
  expect(exec.takeUndelivered(node.id)).toEqual([]);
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

test('the default idle time is five minutes, and at most four sessions stay idle', () => {
  expect(SESSION_IDLE_MS).toBe(300_000);
  expect(SESSION_MAX_IDLE).toBe(4);
});

test('F3: beyond maxIdle idle sessions the least recently used are closed at once; a busy one never is', async () => {
  const more = ['k2', 'k3', 'k4'].map((key) => createNode(db, {
    taskId: node.taskId, parentId: null, role: 'worker', vendor: 'claude', model: null, brief: 'b', cwd: repoDir, key, title: key,
  }));
  const [a, b, c, d] = [node, ...more] as [NodeRecord, NodeRecord, NodeRecord, NodeRecord];
  let finish!: () => void;
  const held = new Promise<void>((resolve) => { finish = resolve; });
  const p = pool((o, n) => {
    const s = new FakeSession(o);
    if (n === 0) { // d's session: its turn stays in flight until finish()
      const turn = s.turn.bind(s);
      s.turn = async (prompt) => { await held; return turn(prompt); };
    }
    return s;
  });
  const exec = createSessionExecutor({ db, openSession: p.openSession, maxIdle: 2 });
  const closes = () => p.opened.map((s) => s.closes);
  const busy = exec.run(input({ node: d })); // opened[0]
  await tick();
  await exec.run(input({ node: a })); // opened[1]
  await exec.run(input({ node: b })); // opened[2]
  await exec.run(input({ node: a })); // a again: b is now the least recently used
  await tick(10);
  expect(closes()).toEqual([0, 0, 0]);
  await exec.run(input({ node: c })); // opened[3]: three idle, one more than maxIdle
  await tick(10);
  expect(closes()).toEqual([0, 0, 1, 0]); // b closed; d (busy), a and c stay
  expect(exec.interject(b.id, 'x')).toBe('no_turn');
  expect(exec.interject(d.id, 'still busy')).toBe('sent');

  finish();
  expect((await busy).ok).toBe(true); // d is idle now and the most recently used: a goes
  await tick(10);
  expect(closes()).toEqual([0, 1, 1, 0]);

  await exec.run(input({ node: b, resume: true })); // b reopens: a third idle again, and c is the oldest
  await tick(10);
  expect(p.opened).toHaveLength(5);
  expect(closes()).toEqual([0, 1, 1, 1, 0]);
  for (const n of [a, b, c, d]) await exec.release(n.id);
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

test('F1: a run whose MCP endpoint differs from the live session\'s reopens it with resume; the same endpoint reuses it', async () => {
  const p = pool((o) => new FakeSession(o, 'sess-a'));
  const exec = createSessionExecutor({ db, openSession: p.openSession });
  const mcp = (url: string) => ({ name: 'trellis', url });
  await exec.run(input({ mcp: mcp('http://127.0.0.1:1/mcp/one') }));
  setNodeSession(db, node.id, 'sess-a');
  await exec.run(input({ mcp: mcp('http://127.0.0.1:1/mcp/one'), resume: true }));
  expect(p.opened).toHaveLength(1);
  expect(p.opened[0]!.o.req.mcp?.url).toBe('http://127.0.0.1:1/mcp/one');

  await exec.run(input({ mcp: mcp('http://127.0.0.1:1/mcp/two'), prompt: 'answered', resume: true }));
  expect(p.opened).toHaveLength(2);
  expect(p.opened[0]!.closes).toBe(1);
  expect(p.opened[1]!.o.req).toMatchObject({ mcp: mcp('http://127.0.0.1:1/mcp/two'), resumeSessionId: 'sess-a' });
  expect(p.opened[1]!.prompts).toEqual(['answered']);
  await exec.release(node.id);
});

test('F1: any other spawn-relevant change of the request reopens the session too; a new approve function alone does not', async () => {
  const p = pool();
  const exec = createSessionExecutor({ db, openSession: p.openSession });
  const approve = async () => true;
  await exec.run(input({ approve }));
  await exec.run(input({ approve: async () => false })); // still interactive: reused
  expect(p.opened).toHaveLength(1);
  const changes: Partial<TurnInput>[] = [
    {}, // no approve: headless
    { autonomy: 'read' },
    { allowCommands: ['npm test'] },
    { noSubagents: true },
    { timeoutMs: 30_000, mcp: { name: 'trellis', url: 'http://x/1' } },
    { timeoutMs: 40_000, mcp: { name: 'trellis', url: 'http://x/1' } }, // the MCP tool timeout follows the turn timeout
  ];
  for (const [i, over] of changes.entries()) {
    await exec.run(input(over));
    expect(p.opened).toHaveLength(i + 2);
    expect(p.opened[i]!.closes).toBe(1);
  }
  updateNode(db, node.id, { model: 'opus' });
  await exec.run(input({ timeoutMs: 40_000, mcp: { name: 'trellis', url: 'http://x/1' } }));
  expect(p.opened).toHaveLength(changes.length + 2);
  expect(p.opened.at(-1)!.o.req).toMatchObject({ model: 'opus', permissionTool: 'mcp__trellis__permission', toolTimeoutMs: 40_000 });
  await exec.run(input({ timeoutMs: 40_000, mcp: { name: 'trellis', url: 'http://x/1' } }));
  expect(p.opened).toHaveLength(changes.length + 2); // unchanged: reused
  await exec.release(node.id);
});

test("a changed effort starts a new session process that resumes the node's session", async () => {
  const p = pool((o) => new FakeSession(o, 'sess-a'));
  const exec = createSessionExecutor({ db, openSession: p.openSession });
  await exec.run(input({}));
  setNodeSession(db, node.id, 'sess-a');
  await exec.run(input({ resume: true }));
  expect(p.opened).toHaveLength(1);
  updateNode(db, node.id, { effort: 'high' });
  await exec.run(input({ resume: true }));
  expect(p.opened).toHaveLength(2);
  expect(p.opened[0]!.closes).toBe(1);
  expect(p.opened[1]!.o.req).toMatchObject({ effort: 'high', resumeSessionId: 'sess-a' });
  await exec.run(input({ resume: true }));
  expect(p.opened).toHaveLength(2); // unchanged: reused
  await exec.release(node.id);
});

test('a changed hookUrl or systemPromptFile reopens the session with resume', async () => {
  const p = pool((o) => new FakeSession(o, 'sess-a'));
  const exec = createSessionExecutor({ db, openSession: p.openSession });
  const mcp = (hookUrl: string) => ({ name: 'trellis', url: 'http://x/mcp/1', hookUrl });
  await exec.run(input({ mcp: mcp('http://x/hook/1'), systemPromptFile: '/d/core.md' }));
  setNodeSession(db, node.id, 'sess-a');
  await exec.run(input({ mcp: mcp('http://x/hook/1'), systemPromptFile: '/d/core.md', resume: true }));
  expect(p.opened).toHaveLength(1);
  expect(p.opened[0]!.o.req).toMatchObject({ hookUrl: 'http://x/hook/1', systemPromptFile: '/d/core.md' });
  await exec.run(input({ mcp: mcp('http://x/hook/2'), systemPromptFile: '/d/core.md', resume: true }));
  expect(p.opened).toHaveLength(2);
  expect(p.opened[0]!.closes).toBe(1);
  expect(p.opened[1]!.o.req).toMatchObject({ hookUrl: 'http://x/hook/2', resumeSessionId: 'sess-a' });
  await exec.run(input({ mcp: mcp('http://x/hook/2'), systemPromptFile: '/d/other.md', resume: true }));
  expect(p.opened).toHaveLength(3);
  expect(p.opened[1]!.closes).toBe(1);
  expect(p.opened[2]!.o.req).toMatchObject({ systemPromptFile: '/d/other.md', resumeSessionId: 'sess-a' });
  await exec.release(node.id);
});

test('both executors forward every persisted event to TurnInput.onEvent and survive it throwing', async () => {
  const p = pool((o) => { const s = new FakeSession(o); s.emitDuring = [{ kind: 'assistant_text', text: 'a' }, { kind: 'assistant_text', text: 'b' }]; return s; });
  const exec = createSessionExecutor({ db, openSession: p.openSession });
  const got: AgentEvent[] = [];
  const out = await exec.run(input({ onEvent: (e) => { got.push(e); throw new Error('boom'); } }));
  expect(out.ok).toBe(true);
  expect(got.map((e) => e.kind)).toEqual(['prompt', 'assistant_text', 'assistant_text']);
  expect(kinds()).toEqual(['prompt', 'assistant_text', 'assistant_text']);
  // The turn is over: a late event goes nowhere (and is still persisted).
  p.opened[0]!.o.onEvent({ kind: 'assistant_text', text: 'late' });
  expect(got).toHaveLength(3);
  expect(kinds()).toHaveLength(4);
  // The next turn routes to its own onEvent only.
  const second: AgentEvent[] = [];
  await exec.run(input({ onEvent: (e) => second.push(e) }));
  expect(second).toHaveLength(3);
  expect(got).toHaveLength(3);
  await exec.release(node.id);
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

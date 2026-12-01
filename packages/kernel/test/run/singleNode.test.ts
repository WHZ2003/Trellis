import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, type Db } from '../../src/store/db.js';
import { getNode, getTask, listEvents } from '../../src/store/repo.js';
import { runSingleNode, type SingleRunInput } from '../../src/run/singleNode.js';
import { makeFakeAdapter } from '../helpers/fakeAdapter.js';
import { isAlive, waitFor, writeLines } from '../helpers/proc.js';
import type { AgentEvent } from '../../src/core/types.js';

let tmp: string;
let db: Db;
let okLines: string;
let base: Omit<SingleRunInput, 'adapter'>;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-single-'));
  db = openDb(path.join(tmp, 'db', 'ga.sqlite'));
  okLines = writeLines(tmp, 'ok.jsonl', [{ type: 'text', text: '一' }, { type: 'text', text: 'two' }, { type: 'done', ok: true, session: 's1' }]);
  base = { db, repoPath: tmp, taskTitle: 't', taskText: 'do it', mode: 'single-claude', autonomy: 'edits', timeoutMs: 20_000 };
});
afterAll(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

describe('runSingleNode', () => {
  test('successful run ends done, stores events and session', async () => {
    const forwarded: AgentEvent[] = [];
    const r = await runSingleNode({ ...base, onEvent: (e) => forwarded.push(e), adapter: makeFakeAdapter({ FAKE_LINES: okLines }) });
    expect(r.status).toBe('done');
    expect(r.finalText).toBe('two');
    expect(r.metrics.turns).toBe(1);
    expect(getNode(db, r.nodeId)).toMatchObject({ status: 'done', sessionId: 's1', role: 'general-engineer', vendor: 'fake', brief: 'do it', model: null });
    expect(getTask(db, r.taskId)?.status).toBe('done');
    expect(listEvents(db, r.nodeId).map(e => e.seq)).toEqual([1, 2, 3, 4]);
    expect(forwarded).toHaveLength(4);
  });
  test('non-zero exit ends failed with stderr in error', async () => {
    const r = await runSingleNode({ ...base, adapter: makeFakeAdapter({ FAKE_STDERR: 'boom', FAKE_EXIT_CODE: '1' }) });
    expect(r.status).toBe('failed'); expect(getNode(db, r.nodeId)?.error).toContain('boom'); expect(getTask(db, r.taskId)?.status).toBe('failed');
  });
  test('timeout ends failed and kills the process tree', async () => {
    const pidfile = path.join(tmp, 'gc.pid');
    const r = await runSingleNode({ ...base, timeoutMs: 1500, adapter: makeFakeAdapter({ FAKE_SLEEP_MS: '60000', FAKE_SPAWN_CHILD: pidfile }) });
    expect(r.status).toBe('failed'); expect(r.error).toMatch(/timed out/);
    const pid = Number(fs.readFileSync(pidfile, 'utf8'));
    await waitFor(() => !isAlive(pid), 5000);
  }, 15_000);
  test('abort ends canceled for node and task', async () => {
    const ac = new AbortController(); setTimeout(() => ac.abort(), 300);
    const r = await runSingleNode({ ...base, signal: ac.signal, adapter: makeFakeAdapter({ FAKE_SLEEP_MS: '60000' }) });
    expect(r.status).toBe('canceled'); expect(getTask(db, r.taskId)?.status).toBe('canceled');
    expect(getNode(db, r.nodeId)?.status).toBe('canceled');
  }, 15_000);
  test('an already-aborted signal ends canceled for node and task', async () => {
    const ac = new AbortController(); ac.abort();
    const r = await runSingleNode({ ...base, signal: ac.signal, adapter: makeFakeAdapter({ FAKE_SLEEP_MS: '60000' }) });
    expect(r.status).toBe('canceled'); expect(getTask(db, r.taskId)?.status).toBe('canceled');
    expect(getNode(db, r.nodeId)?.status).toBe('canceled');
  });
  test('a persistence error during the run fails the run with that error', async () => {
    const r = await runSingleNode({ ...base, adapter: makeFakeAdapter({ FAKE_LINES: okLines }),
      onEvent: () => { throw new Error('consumer exploded'); } });
    // a faulty onEvent consumer must not fail the run
    expect(r.status).toBe('done');
    const closed = openDb(path.join(tmp, 'db2', 'x.sqlite'));
    const r2 = await runSingleNode({ ...base, db: closed, adapter: makeFakeAdapter({ FAKE_LINES: okLines }),
      onEvent: () => { closed.close(); } });
    expect(r2.status).toBe('failed');
    expect(r2.error).toBeTruthy();
  });
});

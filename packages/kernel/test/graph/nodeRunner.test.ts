import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { NodeRecord } from '../../src/core/types.js';
import { PAUSE, runNodeUntilGate } from '../../src/graph/nodeRunner.js';
import { tag } from '../../src/graph/prompts.js';
import { addWorktree } from '../../src/git/git.js';
import { openDb, type Db } from '../../src/store/db.js';
import { countMetrics, createNode, createTask, getNode, transitionNode } from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo, tempWorktreePath } from '../helpers/gitRepo.js';
import { scriptedExecutor } from '../helpers/graphHarness.js';

const GATE = `node -e "process.exit(require('fs').existsSync('ok.txt')?0:1)"`;
let db: Db;
let repoDir: string;
let taskId: string;
let n = 0;

beforeEach(async () => {
  const { dir } = await makeTempRepo();
  repoDir = dir;
  db = openDb(path.join(path.dirname(dir), 'ga.sqlite'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: dir, mode: 'graph' }).id;
});
afterEach(() => { db.close(); cleanupTempRepos(); });

async function mkNode(opts: { readOnly?: boolean; doneCommands?: string[] } = {}): Promise<NodeRecord> {
  const wt = tempWorktreePath(repoDir, `wt-${n++}`);
  await addWorktree(repoDir, wt, { branch: `b-${n}`, base: 'main' });
  const rec = createNode(db, {
    taskId, parentId: null, role: 'worker', vendor: 'fake', model: null, brief: 'b', cwd: wt,
    key: 'k1', title: 'Do it', readOnly: opts.readOnly ?? false,
    doneCommands: opts.readOnly ? [] : (opts.doneCommands ?? [GATE]),
  });
  for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, rec.id, s);
  return getNode(db, rec.id)!;
}
const cfg = (over: Partial<Parameters<typeof runNodeUntilGate>[3]> = {}): Parameters<typeof runNodeUntilGate>[3] => ({
  autonomy: 'edits', noSubagents: true, gateFixMax: 2, checkTimeoutMs: 30000, turnTimeoutMs: 30000,
  signal: new AbortController().signal, ...over,
});

test('passes the gate on the first try and commits', async () => {
  const node = await mkNode();
  const exec = scriptedExecutor(async () => ({ writes: { 'ok.txt': 'ok' } }));
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg());
  expect(r).toMatchObject({ status: 'passed', commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
  expect(getNode(db, node.id)!.status).toBe('verifying');
  expect(exec.calls[0]!.allowCommands).toEqual(node.doneCommands);
});

test('a failed gate sends the evidence back to the same session and passes on the fix', async () => {
  const node = await mkNode();
  let i = 0;
  const exec = scriptedExecutor(async () => (i++ === 0 ? {} : { writes: { 'ok.txt': 'ok' } }));
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg());
  expect(r.status).toBe('passed');
  expect(exec.calls).toHaveLength(2);
  expect(exec.calls[0]!.resume).toBe(false);
  expect(exec.calls[1]!.resume).toBe(true);
  expect(exec.calls[1]!.node.sessionId).toBe('s-k1');
  expect(exec.calls[1]!.prompt.startsWith('[from: kernel]')).toBe(true);
  expect(exec.calls[1]!.prompt).toContain('process.exit');
  expect(getNode(db, node.id)!.gateAttempts).toBe(1);
  expect(countMetrics(db, taskId).gate_fail).toBe(1);
});

test('fails after gateFixMax fix attempts', async () => {
  const node = await mkNode();
  const exec = scriptedExecutor(async () => ({}));
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg());
  expect(r).toMatchObject({ status: 'failed', error: 'gate failed after 2 fix attempts', failure: { check: 'commands' } });
  expect(r.status === 'failed' && r.failure?.evidence).toContain('process.exit');
  expect(exec.calls).toHaveLength(3);
  const rec = getNode(db, node.id)!;
  expect(rec.status).toBe('failed');
  expect(rec.error).toBe('gate failed after 2 fix attempts');
  expect(rec.gateAttempts).toBe(2);
  expect(countMetrics(db, taskId).gate_fail).toBe(3);
});

test('attempts used up by policy failures report the policy evidence to the parent', async () => {
  const node = await mkNode();
  let i = 0;
  const exec = scriptedExecutor(async () => ({ writes: { 'ok.txt': 'ok' } }));
  const policy = async (): Promise<string | null> => `POLICY EVIDENCE ${++i}`;
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg({ policy, gateFixMax: 1 }));
  expect(r).toEqual({ status: 'failed', finalText: 'did it', gate: expect.objectContaining({ passed: true }),
    error: 'gate failed after 1 fix attempts', failure: { check: 'policy', evidence: 'POLICY EVIDENCE 2' } });
  expect(exec.calls).toHaveLength(2);
});

test('gateOnly skips the first turn and runs the checks with finalText as the result text', async () => {
  const node = await mkNode();
  fs.writeFileSync(path.join(node.cwd, 'ok.txt'), 'ok');
  const exec = scriptedExecutor(async () => ({}));
  const r = await runNodeUntilGate({ db, exec }, node, { gateOnly: true, finalText: 'all merged' }, cfg());
  expect(r).toMatchObject({ status: 'passed', finalText: 'all merged', commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
  expect(exec.calls).toHaveLength(0);
  expect(getNode(db, node.id)!.status).toBe('verifying');
  // A first check that fails goes back to the node's session to fix, as after a turn.
  const other = await mkNode();
  const fix = scriptedExecutor(async () => ({ writes: { 'ok.txt': 'ok' }, finalText: 'fixed' }));
  const r2 = await runNodeUntilGate({ db, exec: fix }, other, { gateOnly: true, finalText: 'all merged' }, cfg());
  expect(r2).toMatchObject({ status: 'passed', finalText: 'fixed' });
  expect(fix.calls).toHaveLength(1);
  expect(fix.calls[0]!.resume).toBe(true);
  expect(fix.calls[0]!.prompt.startsWith('[from: kernel]\nYour done checks failed (attempt 1 of 2)')).toBe(true);
  expect(countMetrics(db, taskId).gate_fail).toBe(1);
});

test('giveUp after a turn fails the node at once, with no further check', async () => {
  const node = await mkNode();
  let quit: string | null = null;
  const exec = scriptedExecutor(async () => { quit = 'finished as failed: no way'; return { finalText: 'giving up' }; });
  const r = await runNodeUntilGate({ db, exec }, node, { gateOnly: true, finalText: 's' }, cfg({ giveUp: () => quit }));
  expect(r).toEqual({ status: 'failed', finalText: 'giving up', gate: null, error: 'finished as failed: no way' });
  expect(exec.calls).toHaveLength(1);
  expect(countMetrics(db, taskId).gate_fail).toBe(1); // the first check only
  expect(getNode(db, node.id)).toMatchObject({ status: 'failed', error: 'finished as failed: no way' });
});

test('a failed turn fails the node with the CLI error', async () => {
  const node = await mkNode();
  const exec = scriptedExecutor(async () => ({ ok: false, error: 'boom', exitCode: 1 }));
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg());
  expect(r).toMatchObject({ status: 'failed', error: 'boom', gate: null });
  expect(getNode(db, node.id)).toMatchObject({ status: 'failed', error: 'boom' });
});

test('a timed-out turn without an error text says so', async () => {
  const node = await mkNode();
  const exec = scriptedExecutor(async () => ({ ok: false, timedOut: true, exitCode: null }));
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg());
  expect(r).toMatchObject({ status: 'failed', error: 'turn timed out' });
});

test('abort cancels the node', async () => {
  const node = await mkNode();
  const ac = new AbortController();
  const exec = scriptedExecutor(async () => { ac.abort(); return { ok: false, canceled: true, exitCode: null }; });
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg({ signal: ac.signal }));
  expect(r).toEqual({ status: 'canceled' });
  expect(getNode(db, node.id)!.status).toBe('canceled');
});

test('abort during the gate cancels the node', async () => {
  const node = await mkNode({ doneCommands: [`node -e "setTimeout(()=>{},20000)"`] });
  const ac = new AbortController();
  const exec = scriptedExecutor(async () => { setTimeout(() => ac.abort(), 500); return {}; });
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg({ signal: ac.signal }));
  expect(r).toEqual({ status: 'canceled' });
  expect(getNode(db, node.id)!.status).toBe('canceled');
});

test('a commit failure fails the node with the git error and the promise resolves', async () => {
  const node = await mkNode();
  // A stale index.lock (as a crashed git leaves it) makes staging fail.
  const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: node.cwd, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(gitDir, 'index.lock'), '');
  const exec = scriptedExecutor(async () => ({ writes: { 'ok.txt': 'ok' } }));
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg());
  expect(r.status).toBe('failed');
  expect(r.status === 'failed' && r.error.startsWith('commit failed:')).toBe(true);
  expect(r.status === 'failed' && r.error).toContain('index.lock');
  expect(r.status === 'failed' && r.gate?.passed).toBe(true);
  expect(getNode(db, node.id)!.status).toBe('failed');
  expect(getNode(db, node.id)!.error).toMatch(/^commit failed:/);
});

test('a refusing pre-commit hook does not block the kernel commit on the internal branch', async () => {
  const node = await mkNode();
  const hook = path.join(repoDir, '.git', 'hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const exec = scriptedExecutor(async () => ({ writes: { 'ok.txt': 'ok' } }));
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg());
  expect(r).toMatchObject({ status: 'passed', commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
  expect(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: node.cwd, encoding: 'utf8' }).trim()).toBe('trellis(k1): Do it');
});

test('a node already canceled by someone else yields canceled without throwing', async () => {
  const node = await mkNode();
  const ac = new AbortController();
  const exec = scriptedExecutor(async () => {
    transitionNode(db, node.id, 'canceled');
    ac.abort();
    return { ok: false, canceled: true, exitCode: null };
  });
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg({ signal: ac.signal }));
  expect(r).toEqual({ status: 'canceled' });
  expect(getNode(db, node.id)!.status).toBe('canceled');
});

test('an executor that throws yields an internal-error failure and the promise resolves', async () => {
  const node = await mkNode();
  const exec = scriptedExecutor(async () => { throw new Error('exec exploded'); });
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg());
  expect(r).toMatchObject({ status: 'failed', error: 'internal error: exec exploded', gate: null });
  expect(getNode(db, node.id)).toMatchObject({ status: 'failed', error: 'internal error: exec exploded' });
});

test('build artefacts are left out of the child commit and reported with the result', async () => {
  const node = await mkNode();
  const exec = scriptedExecutor(async () => ({ writes: { 'ok.txt': 'ok', '__pycache__/ok.cpython-312.pyc': 'x' } }));
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg());
  expect(r).toMatchObject({ status: 'passed', commit: expect.stringMatching(/^[0-9a-f]{40}$/), skipped: ['__pycache__/'] });
  expect(execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: node.cwd, encoding: 'utf8' }).trim()).toBe('ok.txt');
});

test('a read-only node runs with read autonomy, passes a gate of kind none and commits nothing', async () => {
  const node = await mkNode({ readOnly: true });
  const exec = scriptedExecutor(async () => ({ writes: { 'notes.txt': 'x' } }));
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'look', resume: false }, cfg());
  expect(r).toMatchObject({ status: 'passed', commit: null, gate: { kind: 'none' }, skipped: [] });
  expect(exec.calls[0]!.autonomy).toBe('read');
  expect(fs.existsSync(path.join(node.cwd, 'notes.txt'))).toBe(true);
});

test('an abort with reason pause during the turn leaves the node paused, not canceled', async () => {
  const node = await mkNode();
  const ac = new AbortController();
  const exec = scriptedExecutor(async () => { ac.abort(PAUSE); return {}; });
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg({ signal: ac.signal }));
  expect(r).toEqual({ status: 'paused' });
  expect(getNode(db, node.id)!.status).toBe('paused');
});

test('an abort with reason pause during the gate pauses the node from verifying without a gate failure', async () => {
  const node = await mkNode({ doneCommands: [`node -e "setTimeout(()=>{},20000)"`] });
  const ac = new AbortController();
  const exec = scriptedExecutor(async () => { setTimeout(() => ac.abort(PAUSE), 500); return {}; });
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg({ signal: ac.signal }));
  expect(r).toEqual({ status: 'paused' });
  expect(getNode(db, node.id)!.status).toBe('paused');
  expect(countMetrics(db, taskId).gate_fail).toBe(0);
});

test('a turn that ends while the node awaits an answer leaves it waiting_input without running the gate', async () => {
  const node = await mkNode({ doneCommands: [`node -e "process.exit(1)"`] });
  let awaiting = true;
  const exec = scriptedExecutor(async () => ({}));
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false },
    cfg({ awaitingAnswer: () => awaiting }));
  expect(r).toEqual({ status: 'waiting' });
  expect(getNode(db, node.id)!.status).toBe('waiting_input');
  expect(countMetrics(db, taskId).gate_fail).toBe(0);
  awaiting = false;
  transitionNode(db, node.id, 'running');
  const again = await runNodeUntilGate({ db, exec }, getNode(db, node.id)!, { prompt: 'answer', resume: true },
    cfg({ awaitingAnswer: () => awaiting }));
  expect(again.status).toBe('failed'); // now the gate runs
});

test('a policy failure sends the evidence back to the same session and counts as a gate attempt', async () => {
  const node = await mkNode();
  let i = 0;
  const exec = scriptedExecutor(async () => ({ writes: { 'ok.txt': 'ok' } }));
  const policy = async (): Promise<string | null> => (i++ === 0 ? 'POLICY EVIDENCE' : null);
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg({ policy }));
  expect(r.status).toBe('passed');
  expect(exec.calls).toHaveLength(2);
  expect(exec.calls[1]!.resume).toBe(true);
  expect(exec.calls[1]!.prompt.startsWith('[from: kernel]')).toBe(true);
  expect(exec.calls[1]!.prompt).toContain('POLICY EVIDENCE');
  expect(getNode(db, node.id)!.gateAttempts).toBe(1);
  expect(countMetrics(db, taskId).gate_fail).toBe(1);
  const detail = db.prepare("SELECT detail_json FROM metric_events WHERE kind = 'gate_fail'").get() as { detail_json: string };
  expect(JSON.parse(detail.detail_json)).toEqual({ check: 'policy' });
});

test('a failed command gate records check commands', async () => {
  const node = await mkNode();
  let i = 0;
  const exec = scriptedExecutor(async () => (i++ === 0 ? {} : { writes: { 'ok.txt': 'ok' } }));
  await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg());
  const detail = db.prepare("SELECT detail_json FROM metric_events WHERE kind = 'gate_fail'").get() as { detail_json: string };
  expect(JSON.parse(detail.detail_json)).toEqual({ check: 'commands' });
});

test('the policy runs after the check commands and before the commit', async () => {
  const node = await mkNode();
  const exec = scriptedExecutor(async () => ({}));
  let ran = false;
  const failing = await runNodeUntilGate({ db, exec }, node, { prompt: 'b', resume: false }, cfg({
    policy: async () => { ran = true; return null; }, gateFixMax: 0,
  }));
  expect(failing.status).toBe('failed');
  expect(ran).toBe(false); // the gate command fails while ok.txt is missing
  const node2 = await mkNode();
  const exec2 = scriptedExecutor(async () => ({ writes: { 'ok.txt': 'ok' } }));
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: node2.cwd, encoding: 'utf8' }).trim();
  let headAtPolicy = '';
  const r = await runNodeUntilGate({ db, exec: exec2 }, node2, { prompt: 'b', resume: false }, cfg({
    policy: async () => { headAtPolicy = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: node2.cwd, encoding: 'utf8' }).trim(); return null; },
  }));
  expect(r).toMatchObject({ status: 'passed' });
  expect(headAtPolicy).toBe(head);
  expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: node2.cwd, encoding: 'utf8' }).trim()).not.toBe(head);
});

const headOf = (cwd: string): string => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
const dirtyOf = (cwd: string): string => execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' }).trim();
/** The review tests run several gates and commits: more than the default 5 s under load. */
const SLOW = 30_000;
type Review = NonNullable<Parameters<typeof runNodeUntilGate>[3]['review']>;

test("a flagged review sends the reviewer's evidence back to the same session and counts as an attempt", async () => {
  const node = await mkNode();
  let i = 0;
  const exec = scriptedExecutor(async () => ({ writes: { 'ok.txt': `ok ${i++}` } }));
  const seen: string[] = [];
  const review: Review = async (_n, commit) => {
    seen.push(commit);
    return seen.length === 1 ? { status: 'flag', evidence: tag('kernel', 'REVIEW EVIDENCE') } : { status: 'pass', rounds: 2 };
  };
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg({ review }));
  expect(r).toMatchObject({ status: 'passed', review: { outcome: 'pass', rounds: 2 } });
  expect(exec.calls).toHaveLength(2);
  expect(exec.calls[1]!.resume).toBe(true);
  expect(exec.calls[1]!.node.sessionId).toBe('s-k1');
  expect(exec.calls[1]!.prompt).toBe(tag('kernel', `A reviewer found problems (attempt 1 of 2):\n\n${tag('kernel', 'REVIEW EVIDENCE')}`));
  expect(getNode(db, node.id)!.gateAttempts).toBe(1);
  expect(countMetrics(db, taskId).gate_fail).toBe(1);
  const detail = db.prepare("SELECT detail_json FROM metric_events WHERE kind = 'gate_fail'").get() as { detail_json: string };
  expect(JSON.parse(detail.detail_json)).toEqual({ check: 'review' });
  // Each review sees the commit the gate just made: the full SHA of HEAD.
  expect(seen).toHaveLength(2);
  expect(seen[0]).toMatch(/^[0-9a-f]{40}$/);
  expect(seen[1]).toBe(headOf(node.cwd));
  expect(seen[1]).not.toBe(seen[0]);
}, SLOW);

test('a review error passes the node with a note', async () => {
  const node = await mkNode();
  const exec = scriptedExecutor(async () => ({ writes: { 'ok.txt': 'ok' } }));
  const review: Review = async () => ({ status: 'error', error: 'the reviewer did not call review_submit, even after a reminder' });
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg({ review }));
  expect(r).toMatchObject({ status: 'passed', commit: expect.stringMatching(/^[0-9a-f]{40}$/),
    review: { outcome: 'error', rounds: 0, note: 'the reviewer did not call review_submit, even after a reminder' } });
  expect(exec.calls).toHaveLength(1);
  expect(countMetrics(db, taskId).gate_fail).toBe(0);
  expect(getNode(db, node.id)!.status).toBe('verifying');
}, SLOW);

test('review runs after the check commands, the policy and the commit', async () => {
  const order: string[] = [];
  // The check commands fail: no policy, no review.
  const failing = await mkNode();
  const r0 = await runNodeUntilGate({ db, exec: scriptedExecutor(async () => ({})) }, failing, { prompt: 'b', resume: false }, cfg({
    gateFixMax: 0, policy: async () => { order.push('policy'); return null; }, review: async () => { order.push('review'); return { status: 'pass', rounds: 1 }; },
  }));
  expect(r0.status).toBe('failed');
  expect(order).toEqual([]);
  // The policy fails first: no review in that round.
  const node = await mkNode();
  const base = headOf(node.cwd);
  let policies = 0;
  const r = await runNodeUntilGate({ db, exec: scriptedExecutor(async () => ({ writes: { 'ok.txt': 'ok' } })) }, node, { prompt: 'b', resume: false }, cfg({
    policy: async () => { order.push(`policy@${headOf(node.cwd) === base ? 'base' : 'moved'}`); return policies++ === 0 ? 'POLICY' : null; },
    review: async (n, commit) => {
      order.push(`review@${commit === headOf(node.cwd) && commit !== base ? 'commit' : 'other'}:${dirtyOf(node.cwd) === '' ? 'clean' : 'dirty'}`);
      expect(n.id).toBe(node.id);
      return { status: 'pass', rounds: 1 };
    },
  }));
  expect(r).toMatchObject({ status: 'passed', review: { outcome: 'pass', rounds: 1 } });
  expect(order).toEqual(['policy@base', 'policy@base', 'review@commit:clean']);
  // Nothing left to commit: the review gets HEAD as it is.
  const idle = await mkNode({ doneCommands: [`node -e "process.exit(0)"`] });
  let got = '';
  const r2 = await runNodeUntilGate({ db, exec: scriptedExecutor(async () => ({})) }, idle, { prompt: 'b', resume: false }, cfg({
    review: async (_n, commit) => { got = commit; return { status: 'pass', rounds: 0 }; },
  }));
  expect(r2).toMatchObject({ status: 'passed', commit: null });
  expect(got).toBe(headOf(idle.cwd));
  // A read-only node is never reviewed; without a review the writing node's result says it was skipped.
  const reader = await mkNode({ readOnly: true });
  let asked = false;
  const r3 = await runNodeUntilGate({ db, exec: scriptedExecutor(async () => ({})) }, reader, { prompt: 'b', resume: false }, cfg({
    review: async () => { asked = true; return { status: 'pass', rounds: 1 }; },
  }));
  expect(r3.status).toBe('passed');
  expect(asked).toBe(false);
  expect(r3.status === 'passed' && r3.review).toBeUndefined();
  const plain = await mkNode();
  const r4 = await runNodeUntilGate({ db, exec: scriptedExecutor(async () => ({ writes: { 'ok.txt': 'ok' } })) }, plain, { prompt: 'b', resume: false }, cfg());
  expect(r4).toMatchObject({ status: 'passed', review: { outcome: 'skipped', rounds: 0 } });
}, SLOW);

test('attempts used up by reviews fail the node with all evidence, after at most gateFixMax + 1 reviews', async () => {
  const node = await mkNode();
  let i = 0;
  const exec = scriptedExecutor(async () => ({ writes: { 'ok.txt': `ok ${i++}` } }));
  let reviews = 0;
  const review: Review = async () => ({ status: 'flag', evidence: `EVIDENCE ${++reviews}` });
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg({ review }));
  expect(reviews).toBe(3); // gateFixMax 2: the first review and two re-reviews
  expect(exec.calls).toHaveLength(3);
  expect(r).toMatchObject({ status: 'failed', error: 'gate failed after 2 fix attempts', gate: { passed: true },
    failure: { check: 'review', evidence: 'EVIDENCE 3', reviewRounds: 3 } });
  expect(exec.calls[2]!.prompt).toContain('A reviewer found problems (attempt 2 of 2):');
  expect(exec.calls[2]!.prompt).toContain('EVIDENCE 2');
  expect(getNode(db, node.id)).toMatchObject({ status: 'failed', gateAttempts: 2 });
  expect(countMetrics(db, taskId).gate_fail).toBe(3);
  // Command failures and reviews share the attempts: never more than gateFixMax + 1 reviews.
  const mixed = await mkNode();
  let j = 0;
  const exec2 = scriptedExecutor(async () => (j++ === 0 ? {} : { writes: { 'ok.txt': `ok ${j}` } }));
  let reviews2 = 0;
  const r2 = await runNodeUntilGate({ db, exec: exec2 }, mixed, { prompt: 'brief', resume: false }, cfg({
    review: async () => ({ status: 'flag', evidence: `MIXED ${++reviews2}` }),
  }));
  expect(r2).toMatchObject({ status: 'failed', error: 'gate failed after 2 fix attempts', failure: { check: 'review', evidence: 'MIXED 2', reviewRounds: 2 } });
  expect(reviews2).toBe(2);
  expect(exec2.calls).toHaveLength(3);
}, SLOW);

test('a review stopped by a pause leaves the node paused', async () => {
  const node = await mkNode();
  const ac = new AbortController();
  const exec = scriptedExecutor(async () => ({ writes: { 'ok.txt': 'ok' } }));
  const review: Review = async () => { ac.abort(PAUSE); return { status: 'stopped' }; };
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg({ review, signal: ac.signal }));
  expect(r).toEqual({ status: 'paused' });
  expect(getNode(db, node.id)!.status).toBe('paused');
  expect(countMetrics(db, taskId).gate_fail).toBe(0);
}, SLOW);

test('a review that throws passes the node with the error as its note', async () => {
  const node = await mkNode();
  const exec = scriptedExecutor(async () => ({ writes: { 'ok.txt': 'ok' } }));
  const review: Review = async () => { throw new Error('boom'); };
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg({ review }));
  expect(r).toMatchObject({ status: 'passed', review: { outcome: 'error', rounds: 0, note: 'the review failed: boom' } });
}, SLOW);

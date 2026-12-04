import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NodeRecord } from '../../src/core/types.js';
import { addWorktree, branchName, mergeInProgress } from '../../src/git/git.js';
import { ChildMerges, type PassedRun } from '../../src/graph/merge.js';
import { openDb, type Db } from '../../src/store/db.js';
import { createNode, createTask, getNode, transitionNode, updateNode } from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo, tempWorktreePath } from '../helpers/gitRepo.js';

const T = 30_000;
let repo: { dir: string; head: string };
let db: Db;
let taskId: string;
/** The children whose merge is over, in order: key and how it ended. */
let settled: { key: string | null; status: string }[];

beforeEach(async () => {
  const r = await makeTempRepo();
  repo = { dir: r.dir, head: r.head! };
  db = openDb(path.join(path.dirname(r.dir), 'trellis.db'));
  taskId = createTask(db, { title: 't', description: 'd', repoPath: repo.dir, mode: 'graph' }).id;
  settled = [];
});
afterEach(() => {
  db.close();
  cleanupTempRepos();
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A `running` node with its own worktree on its own branch, off the repository's first commit. */
async function node(parentId: string | null, key: string, depth: number): Promise<NodeRecord> {
  const dir = tempWorktreePath(repo.dir, `wt-${key}`);
  const branch = branchName(taskId, key, 1);
  await addWorktree(repo.dir, dir, { branch, base: repo.head });
  const n = createNode(db, { taskId, parentId, role: 'worker', vendor: 'claude', model: null, brief: 'b', cwd: dir, key, title: `Title ${key}`, depth });
  updateNode(db, n.id, { branch, baseCommit: repo.head });
  for (const s of ['approved', 'queued', 'running'] as const) transitionNode(db, n.id, s);
  return getNode(db, n.id)!;
}

/** Writes `files` in the node's worktree and commits them. */
function commitIn(n: NodeRecord, files: Record<string, string>): string {
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(n.cwd, f), text);
  git(n.cwd, 'add', '-A');
  git(n.cwd, 'commit', '-m', `work of ${n.key}`);
  return git(n.cwd, 'rev-parse', 'HEAD');
}

/** The child commits `files` and passes its gate: it waits for its merge. */
function passed(n: NodeRecord, files: Record<string, string>): PassedRun {
  const commit = commitIn(n, files);
  transitionNode(db, n.id, 'verifying');
  return { nodeId: n.id, result: { status: 'passed', finalText: `did ${n.key}`, gate: { kind: 'commands', passed: true, checks: [] }, commit, skipped: [] } };
}

const merges = (): ChildMerges =>
  new ChildMerges({ db, taskId }, async (child, report) => { settled.push({ key: child.key, status: report.status }); });
const status = (n: NodeRecord): string => getNode(db, n.id)!.status;
const has = (n: NodeRecord, file: string): boolean => fs.existsSync(path.join(n.cwd, file));

describe('ChildMerges per parent', () => {
  it("a conflict holds only its own parent's queue; children of another idle parent still merge", async () => {
    const m = await node(null, 'master', 0);
    const k = await node(m.id, 'k', 1); // a parent below the master
    const a = await node(m.id, 'a', 1);
    const b = await node(m.id, 'b', 1);
    const c = await node(k.id, 'c', 2);
    const d = await node(k.id, 'd', 2);
    commitIn(m, { 'README.md': 'master\n' });
    const q = merges();
    q.push(passed(a, { 'README.md': 'a\n' })); // conflicts with the master's own edit
    q.push(passed(b, { 'b.txt': 'b\n' }));
    q.push(passed(c, { 'c.txt': 'c\n' }));

    expect(await q.drain(() => true)).toEqual([{ parentId: m.id, key: 'a', files: ['README.md'] }]);
    expect(settled).toEqual([{ key: 'c', status: 'done' }]);
    expect(has(k, 'c.txt')).toBe(true);
    expect([status(a), status(b)]).toEqual(['verifying', 'verifying']);
    expect(await mergeInProgress(m.cwd)).toBe(true);

    // The master resolves the conflict in a turn of its own: nothing merges into it meanwhile, k's children still do.
    q.push(passed(d, { 'd.txt': 'd\n' }));
    expect(await q.drain((id) => id !== m.id)).toEqual([]);
    expect(settled.map((s) => s.key)).toEqual(['c', 'd']);
    expect(has(k, 'd.txt')).toBe(true);
    expect(has(m, 'b.txt')).toBe(false);
    expect(await mergeInProgress(m.cwd)).toBe(true);
    expect(q.withdraw(a.id)).toBe('merging');

    // Its turn ended with the conflict resolved: the merge is completed, then its queue goes on.
    fs.writeFileSync(path.join(m.cwd, 'README.md'), 'master and a\n');
    expect(await q.drain(() => true)).toEqual([]);
    expect(settled).toEqual(['c', 'd', 'a', 'b'].map((key) => ({ key, status: 'done' })));
    expect(await mergeInProgress(m.cwd)).toBe(false);
    expect(has(m, 'b.txt')).toBe(true);
    expect(has(m, 'c.txt')).toBe(false); // k's children went into k only
  }, T);

  it('drain merges nothing into a parent with a turn in flight', async () => {
    const m = await node(null, 'master', 0);
    const a = await node(m.id, 'a', 1);
    const q = merges();
    q.push(passed(a, { 'a.txt': 'a\n' }));

    expect(await q.drain(() => false)).toEqual([]);
    expect(status(a)).toBe('verifying');
    expect(settled).toEqual([]);
    expect(has(m, 'a.txt')).toBe(false);

    expect(await q.drain(() => true)).toEqual([]);
    expect(status(a)).toBe('done');
    expect(settled).toEqual([{ key: 'a', status: 'done' }]);
    expect(has(m, 'a.txt')).toBe(true);
  }, T);

  it('each parent gets at most one new conflict; abandon aborts the merge of every parent', async () => {
    const m = await node(null, 'master', 0);
    const k = await node(m.id, 'k', 1);
    const a = await node(m.id, 'a', 1);
    const b = await node(m.id, 'b', 1);
    const c = await node(k.id, 'c', 2);
    commitIn(m, { 'README.md': 'master\n' });
    commitIn(k, { 'README.md': 'k\n' });
    const q = merges();
    q.push(passed(a, { 'README.md': 'a\n' }));
    q.push(passed(b, { 'README.md': 'b\n' }));
    q.push(passed(c, { 'README.md': 'c\n' }));

    expect(await q.drain(() => true)).toEqual([
      { parentId: m.id, key: 'a', files: ['README.md'] }, { parentId: k.id, key: 'c', files: ['README.md'] },
    ]);
    expect(settled).toEqual([]);
    expect(q.withdraw(c.id)).toBe('merging');
    expect(q.withdraw(b.id)).toBe('dropped');
    expect(q.withdraw(b.id)).toBe('none');

    await q.abandon();
    expect(await mergeInProgress(m.cwd)).toBe(false);
    expect(await mergeInProgress(k.cwd)).toBe(false);
    expect(q.withdraw(a.id)).toBe('none');
    expect(q.withdraw(c.id)).toBe('none');
  }, T);
});

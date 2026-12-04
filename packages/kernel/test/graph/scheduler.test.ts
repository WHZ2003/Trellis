import { expect, test } from 'vitest';
import type { NodeStatus } from '../../src/core/types.js';
import {
  DEFAULT_LIMITS, afterReplan, isStalled, needsApproval, nextStall, readyToStart, wakeReason,
  type SchedNode,
} from '../../src/graph/scheduler.js';

const n = (id: string, status: NodeStatus, dependsOn: string[] = [], parentId: string | null = 'm'): SchedNode =>
  ({ id, parentId, status, dependsOn, superseded: false, kind: 'work' });
const review = (id: string, status: NodeStatus, parentId: string): SchedNode => ({ ...n(id, status, [], parentId), kind: 'review' });

test('a review node holds no slot, is never started and holds up no wake-up', () => {
  const nodes = [n('m', 'running', [], null), n('a', 'verifying'), review('ra', 'running', 'a'), n('b', 'queued')];
  expect(readyToStart(nodes, 2)).toEqual(['b']);
  expect(readyToStart([n('m', 'running', [], null), review('ra', 'queued', 'm')], 2)).toEqual([]);
  expect(wakeReason('m', [n('m', 'running', [], null), n('a', 'done'), review('ra', 'paused', 'a')], 1, true)).toBe('reports');
  expect(wakeReason('a', [n('a', 'running'), review('ra', 'running', 'a')], 0, true)).toBe('idle');
});

test('starts queued nodes whose dependencies are done, up to the parallel cap', () => {
  const nodes = [n('m', 'running', [], null), n('a', 'queued'), n('b', 'queued', ['a']), n('c', 'queued'), n('d', 'queued')];
  expect(readyToStart(nodes, 2)).toEqual(['a', 'c']);
  expect(readyToStart([...nodes.slice(0, 1), n('a', 'running'), ...nodes.slice(2)], 2)).toEqual(['c']);
});

test('a node depending on a failed node never becomes ready', () => {
  expect(readyToStart([n('m', 'running', [], null), n('a', 'failed'), n('b', 'queued', ['a'])], 2)).toEqual([]);
});

test('superseded nodes are ignored and unknown dependencies are not done', () => {
  const sup = { ...n('a', 'queued'), superseded: true };
  expect(readyToStart([n('m', 'running', [], null), sup, n('b', 'queued', ['ghost']), n('c', 'queued')], 2)).toEqual(['c']);
  expect(readyToStart([n('m', 'running', [], null), { ...n('x', 'running'), superseded: true }, n('c', 'queued')], 1)).toEqual(['c']);
});

test('barrier: wake only when no child is active or startable', () => {
  const nodes = [n('m', 'running', [], null), n('a', 'done'), n('b', 'running')];
  expect(wakeReason('m', nodes, 1, true)).toBeNull();
  expect(wakeReason('m', nodes, 1, false)).toBe('reports');
  expect(wakeReason('m', [nodes[0]!, n('a', 'done'), n('b', 'failed')], 2, true)).toBe('reports');
  expect(wakeReason('m', [nodes[0]!, n('a', 'done')], 0, true)).toBe('idle');
});

test('R10: a paused child holds neither a parallel slot nor the barrier', () => {
  const nodes = [n('m', 'running', [], null), n('a', 'paused'), n('b', 'queued'), n('c', 'done')];
  expect(readyToStart(nodes, 1)).toEqual(['b']);
  const settled = [n('m', 'running', [], null), n('a', 'paused'), n('c', 'done')];
  expect(wakeReason('m', settled, 1, true)).toBe('reports');
  expect(wakeReason('m', settled, 0, true)).toBe('idle');
});

test('D7: holdsSlot, when given, decides whether a node holds a slot; the barrier still goes by its status', () => {
  const waiting = { ...n('k', 'running'), holdsSlot: false }; // a delegating node waiting for its sub-nodes
  expect(readyToStart([n('m', 'running', [], null), waiting, n('a', 'queued')], 1)).toEqual(['a']);
  expect(readyToStart([n('m', 'running', [], null), { ...waiting, holdsSlot: true }, n('a', 'queued')], 1)).toEqual([]);
  expect(readyToStart([n('m', 'running', [], null), n('k', 'running'), n('a', 'queued')], 1)).toEqual([]); // inferred
  expect(wakeReason('m', [n('m', 'running', [], null), waiting], 1, true)).toBeNull();
});

test('startable children (ignoring the cap) block both barrier and idle', () => {
  const nodes = [n('m', 'running', [], null), n('a', 'queued')];
  expect(wakeReason('m', nodes, 1, true)).toBeNull();
  expect(wakeReason('m', nodes, 0, true)).toBeNull();
  const blocked = [n('m', 'running', [], null), n('a', 'failed'), n('b', 'queued', ['a'])];
  expect(wakeReason('m', blocked, 0, true)).toBe('idle');
});

test('stall counter', () => {
  let s = { count: 0, replans: 0 };
  s = nextStall(s, { childrenFinishedDone: 0, mergedCommits: 0, agentLooping: false }); expect(s.count).toBe(1);
  s = nextStall(s, { childrenFinishedDone: 1, mergedCommits: 1, agentLooping: false }); expect(s.count).toBe(0);
  s = nextStall(s, { childrenFinishedDone: 1, mergedCommits: 1, agentLooping: true }); expect(s.count).toBe(1);
  expect(isStalled({ count: 3, replans: 0 }, 3)).toBe(true);
  expect(isStalled({ count: 2, replans: 0 }, 3)).toBe(false);
  expect(afterReplan({ count: 3, replans: 1 })).toEqual({ count: 0, replans: 2 });
});

test('approval guard', () => {
  expect(needsApproval({ readOnly: true }, { fanoutAfter: 9, totalAfter: 20, limits: DEFAULT_LIMITS })).toBe(false);
  expect(needsApproval({ readOnly: false }, { fanoutAfter: 4, totalAfter: 8, limits: DEFAULT_LIMITS })).toBe(false);
  expect(needsApproval({ readOnly: false }, { fanoutAfter: 5, totalAfter: 6, limits: DEFAULT_LIMITS })).toBe(true);
  expect(needsApproval({ readOnly: false }, { fanoutAfter: 2, totalAfter: 9, limits: DEFAULT_LIMITS })).toBe(true);
});

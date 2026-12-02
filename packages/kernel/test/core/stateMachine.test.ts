import { expect, test } from 'vitest';
import { NODE_STATUSES, type NodeStatus } from '../../src/core/types.js';
import { assertTransition, canTransition, isTerminal, IllegalTransitionError } from '../../src/core/stateMachine.js';

test('happy path pending→approved→queued→running→verifying→done', () => {
  const path: NodeStatus[] = ['pending','approved','queued','running','verifying','done'];
  for (let i = 0; i < path.length - 1; i++) expect(() => assertTransition(path[i]!, path[i+1]!)).not.toThrow();
});
test('gate failure loops verifying→running', () => expect(canTransition('verifying','running')).toBe(true));
test('canceled cannot move', () => {
  for (const s of ['canceled'] as const) {
    expect(isTerminal(s)).toBe(true);
    expect(() => assertTransition(s, 'running')).toThrow(IllegalTransitionError);
  }
});
test('every non-terminal status can go to needs_attention and canceled', () => {
  for (const s of NODE_STATUSES.filter(s => !isTerminal(s) && s !== 'needs_attention')) {
    expect(canTransition(s, 'needs_attention')).toBe(true);
    expect(canTransition(s, 'canceled')).toBe(true);
  }
});
test('cannot skip approval', () => expect(canTransition('pending','running')).toBe(false));
test('done only via verifying', () => expect(canTransition('running','done')).toBe(false));
test('a failed node can be reopened by its parent', () => {
  expect(canTransition('failed', 'running')).toBe(true);
  expect(isTerminal('failed')).toBe(true);
  expect(isTerminal('done')).toBe(true);
  expect(isTerminal('canceled')).toBe(true);
});
test('pause from verifying and user reopen of a done child are legal', () => {
  expect(canTransition('verifying', 'paused')).toBe(true);
  expect(canTransition('done', 'running')).toBe(true);
  expect(isTerminal('done')).toBe(true);
  expect(canTransition('done', 'failed')).toBe(false);
});

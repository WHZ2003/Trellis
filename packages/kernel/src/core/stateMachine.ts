import type { NodeStatus } from './types.js';

const TRANSITIONS: Record<NodeStatus, readonly NodeStatus[]> = {
  pending: ['approved', 'canceled', 'needs_attention'],
  approved: ['queued', 'canceled', 'needs_attention'],
  queued: ['running', 'canceled', 'needs_attention'],
  running: ['paused', 'waiting_input', 'stalled', 'verifying', 'failed', 'canceled', 'needs_attention'],
  paused: ['running', 'canceled', 'needs_attention'],
  waiting_input: ['running', 'canceled', 'needs_attention'],
  stalled: ['running', 'failed', 'canceled', 'needs_attention'],
  verifying: ['done', 'paused', 'running', 'failed', 'canceled', 'needs_attention'],
  needs_attention: ['running', 'failed', 'canceled'],
  /** done -> running is only for a user reopening a completed child. */
  done: ['running'],
  failed: ['running'],
  canceled: [],
};

export class IllegalTransitionError extends Error {
  constructor(public readonly from: NodeStatus, public readonly to: NodeStatus) {
    super(`Illegal node transition: ${from} -> ${to}`);
    this.name = 'IllegalTransitionError';
  }
}

export function canTransition(from: NodeStatus, to: NodeStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: NodeStatus, to: NodeStatus): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
}

export function isTerminal(s: NodeStatus): boolean {
  return s === 'done' || s === 'failed' || s === 'canceled';
}

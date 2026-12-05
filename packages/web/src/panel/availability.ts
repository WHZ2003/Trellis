import type { NodeView } from '@trellis/api';

export interface Availability { pause: boolean; resume: boolean; message: boolean; rerun: boolean; revert: boolean }

// A child waiting for an answer is not running: the kernel refuses to pause it (F10).
const PAUSABLE = new Set(['running', 'verifying']);
// A canceled child (reverted by the user) can be brought back as a new version (F3). A delegating node is also rerun
// while it is `running`, its usual state while it waits for its sub-nodes (the kernel refuses while it is finishing).
const RERUNNABLE = new Set(['failed', 'done', 'paused', 'canceled']);
const REVERTABLE = new Set(['running', 'paused', 'failed', 'verifying']);

/**
 * Which step-in actions make sense for a node. Mirrors the kernel's rules so the page does not offer obviously invalid
 * clicks; the service stays the authority and its reply text is always shown. The master (no parent) can only be messaged.
 */
export function actionAvailability(node: NodeView, taskRunning: boolean): Availability {
  const none: Availability = { pause: false, resume: false, message: false, rerun: false, revert: false };
  if (!taskRunning || node.superseded) return none;
  const master = node.parentId === null;
  // A review node only takes a message: its session is the reviewer's, and the kernel runs and ends it.
  if (node.kind === 'review') return { ...none, message: node.status !== 'canceled' };
  return {
    // A delegating node is paused through its sub-nodes; the kernel refuses to pause or resume it.
    pause: !master && !node.mayDelegate && PAUSABLE.has(node.status),
    resume: !master && !node.mayDelegate && node.status === 'paused',
    message: master || node.status !== 'canceled',
    rerun: !master && (RERUNNABLE.has(node.status) || (node.mayDelegate && node.status === 'running')),
    revert: !master && REVERTABLE.has(node.status),
  };
}

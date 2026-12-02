import { expect, test } from 'vitest';
import { buildChildReport, FILES_MAX, SUMMARY_MAX_CHARS } from '../../src/graph/summary.js';
import type { NodeRecord } from '../../src/core/types.js';

const node = { id: 'n1', key: 'api', title: 'API', summary: null } as unknown as NodeRecord;

test('long summaries are truncated with a marker and file lists are capped', () => {
  const r = buildChildReport({ node, finalText: 'y'.repeat(10_000),
    changedFiles: Array.from({ length: 60 }, (_, i) => `f${i}`), gate: null, status: 'done' });
  expect(r.summary.length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS + 20);
  expect(r.summary).toContain('[truncated]');
  expect(r.changedFiles).toHaveLength(FILES_MAX + 1);
  expect(r.changedFiles.at(-1)).toBe('… and 10 more');
});

test('short reports pass through and carry node identity, error and gate', () => {
  const gate = { kind: 'commands' as const, passed: false, checks: [] };
  const r = buildChildReport({ node, finalText: 'done it', changedFiles: ['a.ts'], gate, error: 'boom', status: 'failed' });
  expect(r).toMatchObject({ nodeId: 'n1', key: 'api', title: 'API', status: 'failed', summary: 'done it',
    changedFiles: ['a.ts'], gate, error: 'boom' });
});

test('build artefacts the kernel left out are carried (capped) only when there are some', () => {
  const r = buildChildReport({ node, finalText: 'x', changedFiles: [], gate: null, status: 'done',
    skippedArtefacts: Array.from({ length: 55 }, (_, i) => `p${i}/__pycache__/`) });
  expect(r.skippedArtefacts).toHaveLength(FILES_MAX + 1);
  expect(r.skippedArtefacts!.at(-1)).toBe('… and 5 more');
  expect(buildChildReport({ node, changedFiles: [], gate: null, status: 'done', skippedArtefacts: [] })).not.toHaveProperty('skippedArtefacts');
});

test('missing final text yields an explicit placeholder; key falls back to id', () => {
  const r = buildChildReport({ node: { ...node, key: null }, changedFiles: [], gate: null, status: 'canceled' });
  expect(r.key).toBe('n1');
  expect(r.summary).toMatch(/no summary/i);
  expect(r).not.toHaveProperty('error');
});

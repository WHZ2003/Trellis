import { expect, test } from 'vitest';
import {
  BRIEF_MEMORY_MAX_CHARS, CORE_MAX_TOKENS, INJECT_MAX_CHARS, estimateTokens, renderBriefMemory, renderCore,
  renderEntry, renderInjection, trustLabel,
} from '../../src/memory/render.js';
import type { MemoryEntry } from '../../src/memory/types.js';

const entry = (n: number, o: Partial<MemoryEntry> = {}): MemoryEntry => ({
  id: `c${n}`, version: 1, type: 'correction', scope: 'project', taskId: null, trust: 'user_verified', status: 'active',
  title: `title ${n}`, body: '', correction: { wrong: `wrong ${n}`, right: `right ${n}` },
  triggers: { paths: [`src/m${n}/**`], symbols: [], keywords: [] }, codeRefs: [], pinned: false, validFrom: null,
  source: { by: 'user', nodeId: null, nodeKey: null, cli: null, sessionId: null, userWords: null },
  supersedes: [], createdAt: '2026-01-01T00:00:00.000Z', ...o,
});
const agent = (n: number, o: Partial<MemoryEntry> = {}): MemoryEntry => entry(n, {
  id: `f${n}`, type: 'fact', trust: 'agent', body: `body ${n}`, correction: undefined,
  source: { by: 'agent', nodeId: 'x', nodeKey: 'n2', cli: null, sessionId: null, userWords: null }, ...o,
});

test('renderCore is byte-identical for the same entries and stays within CORE_MAX_TOKENS with 500 corrections', () => {
  const cs = Array.from({ length: 500 }, (_, i) => entry(i + 1, { title: `Use the shared helper number ${i + 1}` }));
  const a = renderCore([], cs);
  const b = renderCore([], [...cs].reverse());
  expect(a).toBe(b);
  expect(estimateTokens(a)).toBeLessThanOrEqual(CORE_MAX_TOKENS);
  const last = a.split('\n').at(-1)!;
  expect(last).toMatch(/^- … and \d+ more \(use memory_search\)$/);
  expect(a).toContain('- c500:');
  expect(a).not.toContain('- c1:');
  expect(a.startsWith('Shared memory rules (from the Trellis kernel):')).toBe(true);
});

test('renderCore lists pinned entries before the index and has no "more" line when everything fits', () => {
  const out = renderCore([agent(7, { pinned: true })], [entry(1), entry(2)]);
  expect(out.indexOf('[f7]')).toBeLessThan(out.indexOf('- c1:'));
  expect(out).toContain('- c1: title 1 [paths: src/m1/**]');
  expect(out).not.toContain('more (use memory_search)');
});

test('estimateTokens counts Chinese characters one each', () => {
  expect(estimateTokens('你好世界')).toBe(4);
  expect(estimateTokens('abcdefgh')).toBe(2);
  expect(estimateTokens('abcde')).toBe(2);
  expect(estimateTokens('')).toBe(0);
});

test('trustLabel and renderEntry carry id and trust', () => {
  expect(trustLabel(entry(1))).toBe('(verified by the user)');
  expect(trustLabel(agent(1))).toBe('(written by node n2, not verified by the user)');
  expect(trustLabel(agent(1, { source: { by: 'agent', nodeId: null, nodeKey: null, cli: null, sessionId: null, userWords: null } })))
    .toBe('(written by node unknown, not verified by the user)');
  expect(trustLabel(agent(1, { trust: 'provisional' }))).toBe('(provisional, not verified by the user)');
  const c = renderEntry(entry(3, { triggers: { paths: ['a/**'], symbols: ['foo'], keywords: [] } }));
  expect(c).toContain('c3');
  expect(c).toContain('(verified by the user)');
  expect(c).toContain('Not: wrong 3');
  expect(c).toContain('Instead: right 3');
  expect(c).toContain('Applies to: paths a/**; symbols foo');
  const d = renderEntry(agent(4, {
    type: 'decision', decision: { topic: 'api', signature: 'f(x): y', rationale: 'because', owner: 'n1' },
  }));
  expect(d).toContain('Interface: f(x): y');
  expect(d).toContain('Why: because');
  expect(d).toContain('f4');
});

test('renderInjection never exceeds INJECT_MAX_CHARS and labels trust on every entry', () => {
  expect(renderInjection([], 'intro')).toBe('');
  const es = [entry(1), agent(2), entry(3, { title: 'x'.repeat(1500) }), agent(4, { body: 'y'.repeat(3000) }), agent(5)];
  const out = renderInjection(es, '[from: kernel] memory');
  expect(out.length).toBeLessThanOrEqual(INJECT_MAX_CHARS);
  expect(out.startsWith('[from: kernel] memory\n\n')).toBe(true);
  expect(out).toContain('(verified by the user)');
  expect(out).toContain('(written by node n2, not verified by the user)');
  expect(out).not.toContain('[f5]');
  const huge = renderInjection([agent(1, { body: 'z'.repeat(10000) })], 'intro');
  expect(huge.length).toBeLessThanOrEqual(INJECT_MAX_CHARS);
  expect(huge.endsWith('…')).toBe(true);
  expect(huge).toContain('(written by node n2');
});

test('renderBriefMemory is None. when empty, splits parts, and trims with a count line', () => {
  expect(renderBriefMemory([], [])).toBe('None.');
  const dec = agent(1, { id: 'd1', type: 'decision', decision: { topic: 't', signature: 's', rationale: 'r', owner: 'n1' } });
  const both = renderBriefMemory([entry(1)], [dec]);
  expect(both).toContain('Corrections:');
  expect(both).toContain('Decisions:');
  expect(renderBriefMemory([entry(1)], [])).not.toContain('Decisions:');
  const many = Array.from({ length: 60 }, (_, i) => entry(i + 1, { title: 'x'.repeat(300) }));
  const out = renderBriefMemory(many, [dec]);
  expect(out.length).toBeLessThanOrEqual(BRIEF_MEMORY_MAX_CHARS);
  expect(out).toContain('[c1]');
  expect(out).not.toContain('[d1]');
  expect(out.split('\n').at(-1)).toMatch(/^… and \d+ more not shown \(use memory_search\)\.$/);
});

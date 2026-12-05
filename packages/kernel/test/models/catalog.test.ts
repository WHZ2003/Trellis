import { expect, test } from 'vitest';
import {
  CLAUDE_EFFORTS, CLAUDE_MODELS, CODEX_FALLBACK_EFFORTS, RETRY_AFTER_MS, createModelCatalog, effortProblem, effortsFor, modelProblem,
} from '../../src/models/catalog.js';
import { codexModelsFromPages } from '../../src/models/codexModels.js';
import type { ModelCatalog, VendorModels } from '../../src/server/apiTypes.js';

const model = (m: string, efforts: string[], extra: Record<string, unknown> = {}) => ({
  model: m, displayName: m.toUpperCase(), hidden: false, isDefault: false, defaultReasoningEffort: efforts[0] ?? 'medium',
  supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort, description: '' })), ...extra,
});

test('Claude offers fable, opus, sonnet and haiku with the five efforts', () => {
  expect(CLAUDE_MODELS.map((m) => [m.value, m.label])).toEqual([
    ['fable', 'Fable'], ['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']]);
  expect(CLAUDE_EFFORTS).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  for (const m of CLAUDE_MODELS) expect(m.efforts).toEqual(CLAUDE_EFFORTS);
  const c = createModelCatalog().peek();
  expect(c.claude).toMatchObject({ source: 'builtin', efforts: CLAUDE_EFFORTS });
  expect(c.codex).toEqual({ models: [], efforts: CODEX_FALLBACK_EFFORTS, source: 'fallback' });
});

test('codexModelsFromPages skips hidden models, reads efforts and the default, and uses the default model\'s efforts for "no model"', () => {
  const v = codexModelsFromPages([
    { data: [model('gpt-a', ['low', 'high'], { isDefault: true, defaultReasoningEffort: 'high', displayName: 'GPT A' }),
      model('secret', ['low'], { hidden: true })], nextCursor: 'p2' },
    { data: [model('gpt-b', ['low', 'medium', 'high', 'xhigh'], { displayName: '' }), { nonsense: 1 }, 'x'], nextCursor: null },
  ]);
  expect(v.source).toBe('cli');
  expect(v.models).toEqual([
    { value: 'gpt-a', label: 'GPT A', efforts: ['low', 'high'], defaultEffort: 'high' },
    { value: 'gpt-b', label: 'gpt-b', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'low' },
  ]);
  expect(v.efforts).toEqual(['low', 'high']);
});

test('codexModelsFromPages takes the union of efforts when no model is the default, and throws when no model is usable', () => {
  const v = codexModelsFromPages([{ data: [model('a', ['low', 'medium']), model('b', ['medium', 'high'])], nextCursor: null }]);
  expect(v.efforts).toEqual(['low', 'medium', 'high']);
  expect(() => codexModelsFromPages([{ data: [model('h', ['low'], { hidden: true })], nextCursor: null }])).toThrow();
  expect(() => codexModelsFromPages([{ data: [], nextCursor: null }])).toThrow();
  expect(() => codexModelsFromPages(['garbage'])).toThrow();
});

test('a failed Codex load gives the fallback (no models, low/medium/high) and is retried only after a minute', async () => {
  let t = 1000;
  let calls = 0;
  const ok: VendorModels = { models: [{ value: 'm', label: 'M', efforts: ['low'], defaultEffort: null }], efforts: ['low'], source: 'cli' };
  const cat = createModelCatalog({
    now: () => t,
    loadCodex: () => { calls += 1; return calls === 1 ? Promise.reject(new Error('no codex')) : Promise.resolve(ok); },
  });
  expect((await cat.get()).codex).toEqual({ models: [], efforts: ['low', 'medium', 'high'], source: 'fallback' });
  t += RETRY_AFTER_MS - 1;
  expect((await cat.get()).codex.source).toBe('fallback');
  expect(calls).toBe(1);
  t += 1;
  expect((await cat.get()).codex).toEqual(ok);
  expect(cat.peek().codex).toEqual(ok);
  await cat.get();
  expect(calls).toBe(2); // loaded once: kept for good
});

test('concurrent get() calls share one load', async () => {
  let calls = 0;
  let release!: (v: VendorModels) => void;
  const cat = createModelCatalog({ loadCodex: () => { calls += 1; return new Promise((r) => { release = r; }); } });
  const both = Promise.all([cat.get(), cat.get(), cat.get()]);
  release({ models: [], efforts: ['low'], source: 'cli' });
  const results = await both;
  expect(calls).toBe(1);
  expect(results.every((r) => r.codex.source === 'cli')).toBe(true);
});

test('modelProblem and effortProblem name the vendor, the model and the allowed values; an unknown (legacy) model allows all efforts of its vendor', () => {
  const c: ModelCatalog = {
    claude: createModelCatalog().peek().claude,
    codex: { models: [{ value: 'gpt-a', label: 'A', efforts: ['low', 'high'], defaultEffort: 'low' }], efforts: ['low'], source: 'cli' },
  };
  expect(modelProblem(c, 'claude', 'opus')).toBeNull();
  expect(modelProblem(c, 'claude', 'gpt-a')).toBe('model "gpt-a" is not available on claude; use one of: fable, opus, sonnet, haiku, or leave it out.');
  expect(modelProblem(createModelCatalog().peek(), 'codex', 'x'))
    .toBe('model "x" is not available on codex; use one of: none (only the default), or leave it out.');
  expect(effortProblem(c, 'codex', 'gpt-a', 'low')).toBeNull();
  expect(effortProblem(c, 'codex', 'gpt-a', 'max'))
    .toBe('effort "max" is not supported by codex model "gpt-a"; use one of: low, high, or leave it out.');
  expect(effortProblem(c, 'codex', null, 'high')).toBe('effort "high" is not supported by codex; use one of: low, or leave it out.');
  expect(effortsFor(c, 'claude', 'claude-opus-4-1')).toEqual(CLAUDE_EFFORTS);
  expect(effortsFor(c, 'codex', 'legacy')).toEqual(['low']);
  expect(effortsFor(c, 'claude', null)).toEqual(CLAUDE_EFFORTS);
  expect(effortProblem(c, 'claude', 'claude-opus-4-1', 'max')).toBeNull();
});

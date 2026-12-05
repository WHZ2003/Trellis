import { expect, test } from 'vitest';
import { validatePlan, type PlanContext, type PlanSpec } from '../../src/graph/plan.js';
import type { Vendor } from '../../src/core/types.js';
import { catalogWith, codexModel, FALLBACK } from '../helpers/catalog.js';

const base = { key: 'api', title: 'API', goal: 'g', deliverables: 'd', doneCommands: ['npm test'] };
const ctx: PlanContext = { parentDepth: 0, existingKeys: [] as string[], dependableKeys: [] as string[], existingChildCount: 0, existingNodeCount: 1, roles: ['general-engineer', 'reviewer'],
  limits: { maxDepth: 1, maxFanout: 8, maxTotalNodes: 16, vendors: ['claude', 'codex'] as const }, catalog: FALLBACK,
  settingsFor: (n) => ({ vendor: n.vendor ?? 'claude', model: n.model ?? null }) };

test('accepts a minimal valid plan', () => {
  expect(validatePlan({ nodes: [base] }, ctx)).toEqual({ ok: true });
});

test.each<[string, unknown, RegExp, string[]?]>([
  ['empty plan', { nodes: [] }, /at least one node/],
  ['bad key', { nodes: [{ ...base, key: 'API!' }] }, /key/],
  ['duplicate key', { nodes: [base, base] }, /duplicate/],
  ['key already used', { nodes: [base] }, /already exists/, ['api']],
  ['unknown dependency', { nodes: [{ ...base, dependsOn: ['nope'] }] }, /unknown dependency "nope"/],
  ['cycle', { nodes: [{ ...base, key: 'a', dependsOn: ['b'] }, { ...base, key: 'b', dependsOn: ['a'] }] }, /cycle/],
  ['writing node without checks', { nodes: [{ ...base, doneCommands: [] }] }, /doneCommands/],
  ['read-only node with checks', { nodes: [{ ...base, readOnly: true }] }, /read-only/],
  ['vendor not allowed', { nodes: [{ ...base, vendor: 'gemini' }] }, /vendor/],
  ['empty title', { nodes: [{ ...base, title: ' ' }] }, /title/],
  ['empty goal', { nodes: [{ ...base, goal: '' }] }, /goal/],
  ['empty deliverables', { nodes: [{ ...base, deliverables: '' }] }, /deliverables/],
])('rejects %s', (_n, plan, re, existing) => {
  const r = validatePlan(plan as PlanSpec, { ...ctx, existingKeys: existing ?? [] });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.errors.join('\n')).toMatch(re);
});

test.each<[string, unknown, RegExp]>([
  ['null plan', null, /plan\.nodes must be an array/],
  ['empty object', {}, /plan\.nodes must be an array/],
  ['null nodes', { nodes: null }, /plan\.nodes must be an array/],
  ['null entry', { nodes: [null] }, /node #1 is not an object/i],
  ['numeric dependsOn', { nodes: [{ ...base, dependsOn: 5 }] }, /node "api": dependsOn must be an array of keys/i],
  ['string dependsOn', { nodes: [{ ...base, dependsOn: 'abc' }] }, /dependsOn must be an array/],
  ['non-string dependency entry', { nodes: [{ ...base, dependsOn: [3] }] }, /dependsOn must be an array/],
  ['non-array doneCommands', { nodes: [{ ...base, doneCommands: 'npm test' }] }, /doneCommands must be an array/],
  ['numeric key', { nodes: [{ ...base, key: 7 }] }, /key/],
  // F9: optional fields of the wrong type (from an edited plan in a review) are errors, not crashes later.
  ['numeric resources', { nodes: [{ ...base, resources: 5 }] }, /node "api": resources must be a text/i],
  ['object boundaries', { nodes: [{ ...base, boundaries: { a: 1 } }] }, /node "api": boundaries must be a text/i],
  ['numeric model', { nodes: [{ ...base, model: 4 }] }, /node "api": model must be a text/i],
  ['array role', { nodes: [{ ...base, role: ['x'] }] }, /node "api": role must be a text/i],
  ['numeric vendor', { nodes: [{ ...base, vendor: 1 }] }, /node "api": vendor must be a text/i],
  ['string readOnly', { nodes: [{ ...base, readOnly: 'yes' }] }, /node "api": readOnly must be true or false/i],
  ['numeric notes', { nodes: [base], notes: 3 }, /plan\.notes must be a text/],
])('malformed input never throws: %s', (_n, plan, re) => {
  const r = validatePlan(plan as PlanSpec, ctx);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.errors.join('\n')).toMatch(re);
});

test('may depend on existing sibling keys', () => {
  expect(validatePlan({ nodes: [{ ...base, dependsOn: ['old'] }] }, { ...ctx, existingKeys: ['old'], dependableKeys: ['old'] }))
    .toEqual({ ok: true });
});

test('may not depend on an existing node that is not a sibling, such as the master', () => {
  const r = validatePlan({ nodes: [{ ...base, dependsOn: ['master'] }] }, { ...ctx, existingKeys: ['master'], dependableKeys: [] });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.errors).toEqual([expect.stringMatching(/^Node "api" cannot depend on "master"/)]);
});

test('accepts a read-only node without checks', () => {
  expect(validatePlan({ nodes: [{ ...base, readOnly: true, doneCommands: [] }] }, ctx)).toEqual({ ok: true });
});

test('rejects too many nodes and too deep', () => {
  const two = { nodes: [base, { ...base, key: 'ui' }] };
  const fan = validatePlan(two, { ...ctx, limits: { ...ctx.limits, maxFanout: 1 } });
  expect(fan.ok).toBe(false);
  if (!fan.ok) expect(fan.errors.join('\n')).toMatch(/at most 1 children/);
  const tot = validatePlan(two, { ...ctx, existingNodeCount: 15 });
  expect(tot.ok).toBe(false);
  if (!tot.ok) expect(tot.errors.join('\n')).toMatch(/total/);
  const deep = validatePlan({ nodes: [base] }, { ...ctx, parentDepth: 1 });
  expect(deep.ok).toBe(false);
  if (!deep.ok) expect(deep.errors.join('\n')).toMatch(/depth/);
});

test('a plan node with an unknown role is rejected with the list of roles', () => {
  const r = validatePlan({ nodes: [{ ...base, role: 'ghost' }] }, ctx);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.errors).toContain('Node "api" uses role "ghost", which does not exist; use one of: general-engineer, reviewer.');
});

test("owns with an absolute path or .. is rejected with the node's key", () => {
  const abs = validatePlan({ nodes: [{ ...base, owns: { paths: ['/etc/passwd'] } }] }, ctx);
  expect(abs.ok).toBe(false);
  if (!abs.ok) expect(abs.errors.join('\n')).toMatch(/node "api".*owns path "\/etc\/passwd"/);
  const up = validatePlan({ nodes: [{ ...base, owns: { paths: ['../x'], interfaces: ['ok-api'] } }] }, ctx);
  expect(up.ok).toBe(false);
  if (!up.ok) expect(up.errors.join('\n')).toMatch(/node "api".*owns path "\.\.\/x"/);
  expect(validatePlan({ nodes: [{ ...base, owns: { paths: ['src/**'], interfaces: ['auth-api'] } }] }, ctx)).toEqual({ ok: true });
});

test('mayDelegate is refused on read-only nodes and where sub-nodes would exceed the maximum depth', () => {
  const two = { ...ctx, limits: { ...ctx.limits, maxDepth: 2 } };
  const errors = (plan: unknown, c = two): string[] => {
    const r = validatePlan(plan as PlanSpec, c);
    return r.ok ? [] : r.errors;
  };
  // A writing node of the master may delegate when its sub-nodes (depth 2) stay within the maximum depth.
  expect(validatePlan({ nodes: [{ ...base, mayDelegate: true }] }, two)).toEqual({ ok: true });
  // mayDelegate false is never a problem, not even on a read-only node or at the deepest level.
  expect(validatePlan({ nodes: [{ ...base, mayDelegate: false }] }, ctx)).toEqual({ ok: true });
  expect(validatePlan({ nodes: [{ ...base, readOnly: true, doneCommands: [], mayDelegate: false }] }, two)).toEqual({ ok: true });
  expect(errors({ nodes: [{ ...base, readOnly: true, doneCommands: [], mayDelegate: true }] }))
    .toEqual(['Node "api" is read-only and cannot delegate.']);
  // The default maximum depth of 1: no node may delegate.
  expect(errors({ nodes: [{ ...base, mayDelegate: true }] }, ctx))
    .toEqual(['Node "api" cannot delegate: its sub-nodes would be at depth 2, beyond the maximum depth 1.']);
  // A sub-plan of a delegating node at depth 1: its nodes are at depth 2, theirs would be at depth 3.
  expect(errors({ nodes: [{ ...base, mayDelegate: true }] }, { ...two, parentDepth: 1 }))
    .toEqual(['Node "api" cannot delegate: its sub-nodes would be at depth 3, beyond the maximum depth 2.']);
  expect(validatePlan({ nodes: [{ ...base, mayDelegate: true }] }, { ...two, parentDepth: 1, limits: { ...two.limits, maxDepth: 3 } }))
    .toEqual({ ok: true });
  expect(errors({ nodes: [{ ...base, mayDelegate: 'yes' }] })).toEqual(['node "api": mayDelegate must be true or false.']);
});

const errorsOf = (plan: unknown, c: PlanContext): string[] => {
  const r = validatePlan(plan as PlanSpec, c);
  return r.ok ? [] : r.errors;
};

test('a plan with an unknown model or an effort the vendor (or the codex model) does not support is refused with the allowed values', () => {
  const cat = { ...ctx, catalog: catalogWith([codexModel('gpt-a', ['low', 'high']), codexModel('gpt-b', ['medium'])], ['low', 'medium']) };
  // Offered values pass.
  expect(validatePlan({ nodes: [{ ...base, vendor: 'claude', model: 'opus', effort: 'max' }] }, cat)).toEqual({ ok: true });
  expect(validatePlan({ nodes: [{ ...base, vendor: 'codex', model: 'gpt-a', effort: 'high' }] }, cat)).toEqual({ ok: true });
  expect(validatePlan({ nodes: [{ ...base, vendor: 'codex', effort: 'medium' }] }, cat)).toEqual({ ok: true });
  expect(errorsOf({ nodes: [{ ...base, vendor: 'claude', model: 'gpt-a' }] }, cat))
    .toEqual(['Node "api": model "gpt-a" is not available on claude; use one of: fable, opus, sonnet, haiku, or leave it out.']);
  expect(errorsOf({ nodes: [{ ...base, vendor: 'claude', effort: 'turbo' }] }, cat))
    .toEqual(['Node "api": effort "turbo" is not supported by claude; use one of: low, medium, high, xhigh, max, or leave it out.']);
  // The codex model's own efforts: gpt-a has no medium.
  expect(errorsOf({ nodes: [{ ...base, vendor: 'codex', model: 'gpt-a', effort: 'medium' }] }, cat))
    .toEqual(['Node "api": effort "medium" is not supported by codex model "gpt-a"; use one of: low, high, or leave it out.']);
  // Without a model, the efforts of codex's default model.
  expect(errorsOf({ nodes: [{ ...base, vendor: 'codex', effort: 'high' }] }, cat))
    .toEqual(['Node "api": effort "high" is not supported by codex; use one of: low, medium, or leave it out.']);
  // Codex's list could not be fetched: only the default model, with the fallback efforts.
  expect(errorsOf({ nodes: [{ ...base, vendor: 'codex', model: 'gpt-a', effort: 'xhigh' }] }, ctx)).toEqual([
    'Node "api": model "gpt-a" is not available on codex; use one of: none (only the default), or leave it out.',
    'Node "api": effort "xhigh" is not supported by codex; use one of: low, medium, high, or leave it out.',
  ]);
  expect(errorsOf({ nodes: [{ ...base, effort: 7 }] }, cat)).toEqual(['node "api": effort must be a text.']);
  // A vendor the task does not use is reported once, as before, without a model or effort error on top.
  expect(errorsOf({ nodes: [{ ...base, vendor: 'codex', model: 'nope' }] }, { ...cat, limits: { ...cat.limits, vendors: ['claude'] } }))
    .toEqual(['Node "api" uses vendor "codex", which is not available; use one of: claude.']);
});

test('a plan node with an effort but no vendor is checked against the vendor it will run on', () => {
  const asked: string[] = [];
  const settingsFor: PlanContext['settingsFor'] = (n) => {
    asked.push(n.role);
    return { vendor: n.vendor ?? (n.role === 'reviewer' ? 'codex' : 'claude'), model: n.model ?? null };
  };
  const c = { ...ctx, settingsFor };
  // The reviewer role runs on codex (its route, D8): xhigh is not a codex effort there.
  expect(errorsOf({ nodes: [{ ...base, role: 'reviewer', effort: 'xhigh' }] }, c))
    .toEqual(['Node "api": effort "xhigh" is not supported by codex; use one of: low, medium, high, or leave it out.']);
  // A node without a role runs as general-engineer, here on claude, where xhigh is offered; so is a model.
  expect(validatePlan({ nodes: [{ ...base, effort: 'xhigh', model: 'sonnet' }] }, c)).toEqual({ ok: true });
  expect(asked).toEqual(['reviewer', 'general-engineer']);
  // A node that names its vendor is checked against it, whatever its role's vendor.
  expect(validatePlan({ nodes: [{ ...base, role: 'reviewer', vendor: 'claude', effort: 'xhigh' }] }, c)).toEqual({ ok: true });
  // A node with neither a model nor an effort needs no resolving.
  asked.length = 0;
  expect(validatePlan({ nodes: [{ ...base, role: 'reviewer' }] }, c)).toEqual({ ok: true });
  expect(asked).toEqual([]);
});

test('an explicit effort without a model of its own is checked against the model the node will run with (Ruling 7)', () => {
  const cat = catalogWith([codexModel('gpt-a', ['low', 'high']), codexModel('gpt-c', ['medium'])], ['low', 'medium', 'high']);
  // The resolver stands in for the route (reviewer: codex gpt-a) and the task default (codex: gpt-c).
  const settingsFor: PlanContext['settingsFor'] = (n) => {
    const vendor: Vendor = n.vendor ?? (n.role === 'reviewer' ? 'codex' : 'claude');
    const fallback = n.role === 'reviewer' ? 'gpt-a' : vendor === 'codex' ? 'gpt-c' : null;
    return { vendor, model: n.model ?? fallback };
  };
  const c = { ...ctx, catalog: cat, settingsFor };
  // The route's model: gpt-a has no medium.
  expect(errorsOf({ nodes: [{ ...base, role: 'reviewer', effort: 'medium' }] }, c))
    .toEqual(['Node "api": effort "medium" is not supported by codex model "gpt-a"; use one of: low, high, or leave it out.']);
  expect(validatePlan({ nodes: [{ ...base, role: 'reviewer', effort: 'high' }] }, c)).toEqual({ ok: true });
  // The task's default model for codex: gpt-c has only medium.
  expect(errorsOf({ nodes: [{ ...base, vendor: 'codex', effort: 'high' }] }, c))
    .toEqual(['Node "api": effort "high" is not supported by codex model "gpt-c"; use one of: medium, or leave it out.']);
  // The plan's own model comes first.
  expect(validatePlan({ nodes: [{ ...base, role: 'reviewer', model: 'gpt-c', effort: 'medium' }] }, c)).toEqual({ ok: true });
  // No model anywhere: the vendor's default efforts.
  expect(validatePlan({ nodes: [{ ...base, vendor: 'claude', effort: 'max' }] }, c)).toEqual({ ok: true });
  const none = { ...c, settingsFor: (n: { vendor?: Vendor; model?: string; role: string }) => ({ vendor: n.vendor ?? 'codex' as Vendor, model: n.model ?? null }) };
  expect(errorsOf({ nodes: [{ ...base, effort: 'xhigh' }] }, none))
    .toEqual(['Node "api": effort "xhigh" is not supported by codex; use one of: low, medium, high, or leave it out.']);
});

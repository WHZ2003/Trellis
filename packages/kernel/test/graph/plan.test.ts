import { expect, test } from 'vitest';
import { validatePlan, type PlanSpec } from '../../src/graph/plan.js';

const base = { key: 'api', title: 'API', goal: 'g', deliverables: 'd', doneCommands: ['npm test'] };
const ctx = { parentDepth: 0, existingKeys: [] as string[], dependableKeys: [] as string[], existingChildCount: 0, existingNodeCount: 1, roles: ['general-engineer', 'reviewer'],
  limits: { maxDepth: 1, maxFanout: 8, maxTotalNodes: 16, vendors: ['claude', 'codex'] as const } };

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

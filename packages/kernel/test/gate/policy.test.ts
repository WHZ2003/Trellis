import { expect, test } from 'vitest';
import { checkPolicy, renderPolicyEvidence, type PolicyInput } from '../../src/gate/policy.js';

const base: PolicyInput = { files: [], writablePaths: [], ownPaths: [], foreign: [], caseInsensitive: false, roleName: 'ui' };
const run = (over: Partial<PolicyInput>) => checkPolicy({ ...base, ...over });

test('a file owned by another node fails the check unless your own lease covers it too', () => {
  const foreign = [{ key: 'auth', pattern: 'src/auth/**' }];
  expect(run({ files: ['src/auth/login.ts', 'src/x.ts'], foreign })).toEqual([
    { file: 'src/auth/login.ts', rule: 'owned_by', owner: 'auth', pattern: 'src/auth/**' },
  ]);
  expect(run({ files: ['src/auth/login.ts'], foreign, ownPaths: ['src/auth/**'] })).toEqual([]);
});

test('no writable paths means anywhere; with writable paths other files fail', () => {
  expect(run({ files: ['infra/deploy.yml'] })).toEqual([]);
  expect(run({ files: ['web/a.tsx', 'infra/deploy.yml'], writablePaths: ['web/**'] })).toEqual([
    { file: 'infra/deploy.yml', rule: 'not_writable' },
  ]);
});

test('backslashes, ./ prefixes and case differences on Windows compare as the same repo path', () => {
  const foreign = [{ key: 'auth', pattern: 'src/auth/**' }];
  expect(run({ files: ['.\\src\\auth\\login.ts'], foreign })).toHaveLength(1);
  expect(run({ files: ['./web/a.tsx'], writablePaths: ['web/**'] })).toEqual([]);
  expect(run({ files: ['SRC/Auth/login.ts'], foreign, caseInsensitive: true })).toHaveLength(1);
  expect(run({ files: ['SRC/Auth/login.ts'], foreign, caseInsensitive: false })).toEqual([]);
  expect(run({ files: ['Web/a.tsx'], writablePaths: ['web/**'], caseInsensitive: true })).toEqual([]);
});

test('build artefacts are not checked', () => {
  expect(run({ files: ['pkg/__pycache__/a.pyc', 'x.pyc'], writablePaths: ['web/**'],
    foreign: [{ key: 'k', pattern: '**' }] })).toEqual([]);
});

test('evidence lists each violation, at most 50, then the rest', () => {
  const text = renderPolicyEvidence([
    { file: 'src/auth/login.ts', rule: 'owned_by', owner: 'auth', pattern: 'src/auth/**' },
    { file: 'infra/deploy.yml', rule: 'not_writable' },
  ], 'ui', ['web/**']);
  expect(text).toBe([
    "The kernel's ownership and permission check failed:",
    '- src/auth/login.ts: owned by node "auth" (src/auth/**). Undo your change to it, or ask its owner with channel_ask.',
    '- infra/deploy.yml: your role "ui" may only change files matching web/**. Undo your change to it.',
  ].join('\n'));
  const many = Array.from({ length: 53 }, (_, i) => ({ file: `f${i}`, rule: 'not_writable' as const }));
  const lines = renderPolicyEvidence(many, 'ui', ['web/**']).split('\n');
  expect(lines).toHaveLength(52);
  expect(lines.at(-1)).toBe('… and 3 more');
});

import { expect, test } from 'vitest';
import { cleanOwns, globsOverlap, INTERFACE_RE, ownsErrors, pathMatches } from '../../src/registry/globs.js';

const overlapping: Array<[string, string]> = [
  ['src/**', 'src/a.ts'], ['**', 'x/y'], ['docs/*.md', 'docs/readme.md'], ['src/a/**', 'src/**'],
];
const disjoint: Array<[string, string]> = [['src/*.ts', 'src/*.css'], ['src/a/**', 'src/b/**'],
  // A plain path against a glob: decided only by whether the glob matches it.
  ['src/a.ts', 'src/*.css'], ['src/a.ts', 'src/b.ts'], ['src/a.ts', 'src/a/**'], ['docs/readme.md', 'src/**'], ['src/a.ts', 'src/?.css']];

test.each(overlapping)('globsOverlap: %s ~ %s overlap (either order)', (a, b) => {
  expect(globsOverlap(a, b, false)).toBe(true);
  expect(globsOverlap(b, a, false)).toBe(true);
});
test.each(disjoint)('globsOverlap: %s ~ %s do not overlap', (a, b) => {
  expect(globsOverlap(a, b, false)).toBe(false);
  expect(globsOverlap(b, a, false)).toBe(false);
});
test('globsOverlap is case-sensitive only when asked, and normalizes slashes and ./', () => {
  expect(globsOverlap('SRC/A.ts', 'src/a.ts', false)).toBe(false);
  expect(globsOverlap('SRC/A.ts', 'src/a.ts', true)).toBe(true);
  expect(globsOverlap('.\\src\\**', 'src/a.ts', false)).toBe(true);
});

test('ownsErrors rejects absolute paths, .. segments, bad interface tags and more than 20 items', () => {
  expect(ownsErrors('n', { paths: ['src/**'], interfaces: ['auth-api'] })).toEqual([]);
  expect(ownsErrors('n', undefined)).toEqual([]);
  expect(ownsErrors('n', { paths: ['/etc/passwd'] }).join(' ')).toMatch(/path/);
  expect(ownsErrors('n', { paths: ['C:/x'] })).not.toEqual([]);
  expect(ownsErrors('n', { paths: ['a/../b'] })).not.toEqual([]);
  expect(ownsErrors('n', { interfaces: ['bad tag'] })).not.toEqual([]);
  expect(ownsErrors('n', { interfaces: ['-x'] })).not.toEqual([]);
  expect(ownsErrors('n', { paths: Array.from({ length: 21 }, (_, i) => `p${i}/**`) }).join(' ')).toMatch(/20/);
  expect(ownsErrors('n', { interfaces: Array.from({ length: 21 }, (_, i) => `i${i}`) }).join(' ')).toMatch(/20/);
  expect(ownsErrors('n', 'x')).not.toEqual([]);
  expect(ownsErrors('n', { paths: 'x' })).not.toEqual([]);
  expect(INTERFACE_RE.test('auth-api')).toBe(true);
});
test('cleanOwns normalizes paths and dedupes', () => {
  expect(cleanOwns({ paths: ['.\\src\\a\\**', 'src/a/**'], interfaces: ['auth-api', 'auth-api'] }))
    .toEqual({ paths: ['src/a/**'], interfaces: ['auth-api'] });
  expect(cleanOwns(undefined)).toEqual({ paths: [], interfaces: [] });
});

test('pathMatches compares repo paths with forward slashes', () => {
  expect(pathMatches('src/auth/**', 'src\\auth\\x.ts', false)).toBe(true);
  expect(pathMatches('src/auth/**', './src/auth/x.ts', false)).toBe(true);
  expect(pathMatches('src/auth/**', 'src/other/x.ts', false)).toBe(false);
  expect(pathMatches('src/auth/**', 'SRC/Auth/x.ts', false)).toBe(false);
  expect(pathMatches('src/auth/**', 'SRC/Auth/x.ts', true)).toBe(true);
  expect(pathMatches('src/my file.ts', 'src/my file.ts', false)).toBe(true);
});

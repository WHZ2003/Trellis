import { expect, test } from 'vitest';
import { projectDataDir } from '../../src/cli/dataDir.js';

test('same repo, different spelling → same dir under home', () => {
  const a = projectDataDir('/tmp/仓库/', '/home/u'); const b = projectDataDir('/tmp/仓库', '/home/u');
  expect(a).toBe(b); expect(a).toMatch(/[\\/]\.graph-agent[\\/]projects[\\/][0-9a-f]{12}$/);
});
test('different repos → different dirs', () => {
  expect(projectDataDir('/tmp/a', '/home/u')).not.toBe(projectDataDir('/tmp/b', '/home/u'));
});

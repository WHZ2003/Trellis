import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export function projectDataDir(repoPath: string, home: string = os.homedir()): string {
  let p = path.resolve(repoPath);
  const root = path.parse(p).root;
  while (p.length > root.length && (p.endsWith('/') || p.endsWith('\\'))) p = p.slice(0, -1);
  if (process.platform === 'win32') p = p.toLowerCase();
  const hash = createHash('sha256').update(p, 'utf8').digest('hex').slice(0, 12);
  return path.join(home, '.graph-agent', 'projects', hash);
}

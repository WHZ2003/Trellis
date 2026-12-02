import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const created: string[] = [];

function run(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Create a temp git repo under a path containing a space and Chinese characters. */
export async function makeTempRepo(
  opts: { commit?: boolean; identity?: boolean } = {},
): Promise<{ dir: string; head: string | null }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis 测试 '));
  created.push(root);
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir);
  run(dir, ['init', '-b', 'main']);
  if (opts.identity !== false) {
    run(dir, ['config', 'user.name', 'Test User']);
    run(dir, ['config', 'user.email', 'test@example.com']);
  }
  run(dir, ['config', 'commit.gpgsign', 'false']);
  run(dir, ['config', 'core.autocrlf', 'false']);
  let head: string | null = null;
  if (opts.commit !== false) {
    fs.writeFileSync(path.join(dir, 'README.md'), '# test\n');
    run(dir, ['add', '-A']);
    run(dir, ['commit', '-m', 'initial']);
    head = run(dir, ['rev-parse', 'HEAD']);
  }
  return { dir, head };
}

/** A fresh path (not yet existing) next to the temp repo, for worktrees. */
export function tempWorktreePath(repoDir: string, name: string): string {
  return path.join(path.dirname(repoDir), name);
}

export function cleanupTempRepos(): void {
  for (const d of created.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
}

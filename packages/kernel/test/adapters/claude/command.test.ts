import { expect, test } from 'vitest';
import { buildClaudeCommand } from '../../../src/adapters/claude/command.js';

test('edits autonomy: stream-json in/out, prompt only on stdin', () => {
  const spec = buildClaudeCommand({ prompt: '实现登录页', autonomy: 'edits' }, {});
  expect(spec.file).toBe('claude');
  expect(spec.args).toEqual(['-p','--input-format','stream-json','--output-format','stream-json','--verbose','--permission-mode','acceptEdits']);
  expect(spec.args.join(' ')).not.toContain('实现登录页');
  expect(JSON.parse(spec.stdin.trimEnd())).toEqual({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '实现登录页' }] } });
});
test('resume, model and full autonomy', () => {
  const spec = buildClaudeCommand({ prompt: 'p', autonomy: 'full', resumeSessionId: 's1', model: 'm1' }, {});
  expect(spec.args).toEqual(expect.arrayContaining(['--permission-mode','bypassPermissions','--resume','s1','--model','m1']));
});
test('configDir sets CLAUDE_CONFIG_DIR, otherwise inherits', () => {
  expect(buildClaudeCommand({ prompt: 'p', autonomy: 'edits' }, { configDir: 'C:/acc/b' }).env.CLAUDE_CONFIG_DIR).toBe('C:/acc/b');
  expect('CLAUDE_CONFIG_DIR' in buildClaudeCommand({ prompt: 'p', autonomy: 'edits' }, {}).env).toBe(false);
});
test('extraEnv is merged into env', () => {
  expect(buildClaudeCommand({ prompt: 'p', autonomy: 'edits' }, { extraEnv: { ANTHROPIC_API_KEY: 'k' } }).env.ANTHROPIC_API_KEY).toBe('k');
});

import { expect, test } from 'vitest';
import { buildCodexCommand } from '../../../src/adapters/codex/command.js';

test('new session: exec --json, workspace-write, prompt on stdin', () => {
  const spec = buildCodexCommand({ prompt: '实现登录页', autonomy: 'edits' }, {});
  expect(spec.file).toBe('codex');
  expect(spec.args).toEqual(['exec','--json','--sandbox','workspace-write','-']);
  expect(spec.stdin).toBe('实现登录页');
});
test('resume and model', () => {
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'edits', resumeSessionId: 't1', model: 'm1' }, {}).args)
    .toEqual(['exec','resume','t1','--json','-c','sandbox_mode="workspace-write"','-m','m1','-']);
});
test('resume never uses --sandbox (not accepted by `exec resume`)', () => {
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'edits', resumeSessionId: 't1' }, {}).args).not.toContain('--sandbox');
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'full', resumeSessionId: 't1' }, {}).args)
    .toEqual(['exec','resume','t1','--json','--dangerously-bypass-approvals-and-sandbox','-']);
});
test('full autonomy bypasses sandbox', () => {
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'full' }, {}).args).toContain('--dangerously-bypass-approvals-and-sandbox');
});
test('configDir sets CODEX_HOME, otherwise inherits', () => {
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'edits' }, { configDir: '/acc/b' }).env.CODEX_HOME).toBe('/acc/b');
  expect('CODEX_HOME' in buildCodexCommand({ prompt: 'p', autonomy: 'edits' }, {}).env).toBe(false);
});
test('extraEnv is merged into env', () => {
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'edits' }, { extraEnv: { OPENAI_API_KEY: 'k' } }).env.OPENAI_API_KEY).toBe('k');
});

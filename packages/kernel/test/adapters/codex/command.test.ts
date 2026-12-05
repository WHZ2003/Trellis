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
const mcp = { name: 'trellis', url: 'http://127.0.0.1:5/mcp/t' };
test('mcp endpoint via -c, read-only sandbox on new and resumed sessions', () => {
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'read', mcp }, {}).args)
    .toEqual(expect.arrayContaining(['--sandbox', 'read-only', '-c', 'mcp_servers.trellis.url="http://127.0.0.1:5/mcp/t"']));
  const resumed = buildCodexCommand({ prompt: 'p', autonomy: 'read', resumeSessionId: 's' }, {}).args;
  expect(resumed).toContain('sandbox_mode="read-only"');
  expect(resumed).not.toContain('--sandbox');
});
test('mcp tools are auto-approved and noSubagents turns multi_agent off', () => {
  const args = buildCodexCommand({ prompt: 'p', autonomy: 'edits', mcp, noSubagents: true }, {}).args;
  expect(args).toEqual(expect.arrayContaining(['mcp_servers.trellis.default_tools_approval_mode="approve"', 'features.multi_agent=false']));
});
test('prompt stays on stdin with the new fields', () => {
  const s = buildCodexCommand({ prompt: 'PROMPT-7f3a', autonomy: 'edits', mcp, allowCommands: ['npm test'], noSubagents: true }, {});
  expect(s.stdin).toBe('PROMPT-7f3a');
  expect(s.args.some((a) => a.includes('PROMPT-7f3a'))).toBe(false);
});
test('extraEnv is merged into env', () => {
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'edits' }, { extraEnv: { OPENAI_API_KEY: 'k' } }).env.OPENAI_API_KEY).toBe('k');
});
test('toolTimeoutMs becomes tool_timeout_sec (rounded up to whole seconds) for the mcp server; never without an endpoint', () => {
  const a = buildCodexCommand({ prompt: 'p', autonomy: 'edits', mcp, toolTimeoutMs: 900_500 }, {}).args;
  expect(a).toEqual(expect.arrayContaining(['-c', 'mcp_servers.trellis.tool_timeout_sec=901']));
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'edits', mcp }, {}).args.join(' ')).not.toContain('tool_timeout_sec');
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'edits', toolTimeoutMs: 5000 }, {}).args.join(' ')).not.toContain('tool_timeout_sec');
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'edits', mcp, permissionTool: 'mcp__trellis__permission' }, {}).args.join(' ')).not.toContain('permission');
});

test('codex exec gets -c model_reasoning_effort only when the node has one', () => {
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'edits', model: 'm1' }, {}).args.join(' ')).not.toContain('model_reasoning_effort');
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'edits', model: 'm1', effort: 'high' }, {}).args)
    .toEqual(['exec','--json','--sandbox','workspace-write','-m','m1','-c','model_reasoning_effort="high"','-']);
});

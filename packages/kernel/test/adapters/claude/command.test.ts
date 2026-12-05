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
const mcp = { name: 'trellis', url: 'http://127.0.0.1:5/mcp/t' };
const listAfter = (args: string[], flag: string): string[] => {
  const i = args.indexOf(flag);
  const out: string[] = [];
  for (let j = i + 1; i >= 0 && j < args.length && !args[j]!.startsWith('--'); j++) out.push(args[j]!);
  return out;
};
test('mcp endpoint, allow-listed commands, no subagents; prompt stays off argv', () => {
  const s = buildClaudeCommand({ prompt: 'PROMPT-7f3a', autonomy: 'edits', mcp, allowCommands: ['npm test'], noSubagents: true }, {});
  const cfg = JSON.parse(s.args[s.args.indexOf('--mcp-config') + 1]!);
  expect(cfg).toEqual({ mcpServers: { trellis: { type: 'http', url: 'http://127.0.0.1:5/mcp/t' } } });
  expect(s.args.filter((a) => a === '--allowedTools')).toHaveLength(1);
  expect(s.args.filter((a) => a === '--disallowedTools')).toHaveLength(1);
  expect(listAfter(s.args, '--allowedTools')).toEqual(['mcp__trellis', 'Bash(npm test:*)', 'PowerShell(npm test:*)']);
  expect(listAfter(s.args, '--disallowedTools')).toEqual(expect.arrayContaining(['Task', 'Agent']));
  expect(s.stdin).toContain('PROMPT-7f3a');
  expect(s.args.some((a) => a.includes('PROMPT-7f3a'))).toBe(false);
});
test('allowCommands: wildcard entry yields no shell rule at all', () => {
  const s = buildClaudeCommand({ prompt: 'p', autonomy: 'edits', allowCommands: ['*'] }, {});
  expect(s.args).not.toContain('--allowedTools');
  expect(s.args.some((a) => /^(Bash|PowerShell)\(/.test(a))).toBe(false);
});
test('allowCommands: unsafe or empty entries are omitted, safe ones kept', () => {
  const s = buildClaudeCommand({ prompt: 'p', autonomy: 'edits', mcp,
    allowCommands: ['npm test', 'x)', 'a(b', 'rm -rf *', 'echo\nhi', '  '] }, {});
  expect(listAfter(s.args, '--allowedTools')).toEqual(['mcp__trellis', 'Bash(npm test:*)', 'PowerShell(npm test:*)']);
});
test('read autonomy cannot edit', () => {
  const s = buildClaudeCommand({ prompt: 'p', autonomy: 'read' }, {});
  expect(s.args[s.args.indexOf('--permission-mode') + 1]).toBe('default');
  expect(listAfter(s.args, '--disallowedTools')).toEqual(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
});
test('read and noSubagents share one disallowed list', () => {
  const s = buildClaudeCommand({ prompt: 'p', autonomy: 'read', noSubagents: true }, {});
  expect(s.args.filter((a) => a === '--disallowedTools')).toHaveLength(1);
  expect(listAfter(s.args, '--disallowedTools')).toEqual(expect.arrayContaining(['Write', 'Task', 'Agent']));
});
test('extraEnv is merged into env', () => {
  expect(buildClaudeCommand({ prompt: 'p', autonomy: 'edits' }, { extraEnv: { ANTHROPIC_API_KEY: 'k' } }).env.ANTHROPIC_API_KEY).toBe('k');
});

test('permissionTool routes permission prompts to the MCP tool; absent otherwise', () => {
  const on = buildClaudeCommand({ prompt: 'p', autonomy: 'edits', mcp, permissionTool: 'mcp__trellis__permission' }, {});
  expect(on.args[on.args.indexOf('--permission-prompt-tool') + 1]).toBe('mcp__trellis__permission');
  expect(on.args.join(' ')).not.toContain('--permission-prompts');
  expect(buildClaudeCommand({ prompt: 'p', autonomy: 'edits', mcp }, {}).args).not.toContain('--permission-prompt-tool');
});
test('toolTimeoutMs sets MCP_TOOL_TIMEOUT (ms) on the child, only when given', () => {
  expect(buildClaudeCommand({ prompt: 'p', autonomy: 'edits', mcp, toolTimeoutMs: 900000 }, {}).env.MCP_TOOL_TIMEOUT).toBe('900000');
  expect('MCP_TOOL_TIMEOUT' in buildClaudeCommand({ prompt: 'p', autonomy: 'edits', mcp }, {}).env).toBe(false);
});

const MATCHER = 'Read, Grep, Glob, Edit, Write, MultiEdit, NotebookEdit, Bash, PowerShell';
test('claudeArgs adds --settings with both http hooks and --append-system-prompt-file, before the variadic lists', () => {
  const hookUrl = 'http://127.0.0.1:5/hook/t';
  const s = buildClaudeCommand({ prompt: 'p', autonomy: 'read', mcp, hookUrl, allowCommands: ['npm test'], noSubagents: true,
    systemPromptFile: 'C:\\data dir\\core.md' }, {});
  const settings = JSON.parse(s.args[s.args.indexOf('--settings') + 1]!);
  const h = [{ type: 'http', url: hookUrl, timeout: 10 }];
  expect(settings).toEqual({ hooks: { PreToolUse: [{ matcher: MATCHER, hooks: h }], SessionStart: [{ matcher: 'compact', hooks: h }] } });
  const f = s.args.indexOf('--append-system-prompt-file');
  expect(s.args.slice(f, f + 2)).toEqual(['--append-system-prompt-file', 'C:\\data dir\\core.md']);
  const first = Math.min(s.args.indexOf('--allowedTools'), s.args.indexOf('--disallowedTools'));
  expect(s.args.indexOf('--settings')).toBeLessThan(first);
  expect(f).toBeLessThan(first);
  const plain = buildClaudeCommand({ prompt: 'p', autonomy: 'edits' }, {});
  expect(plain.args).not.toContain('--settings');
  expect(plain.args).not.toContain('--append-system-prompt-file');
});
test('the session command carries the same flags; codex commands never do', async () => {
  const { buildClaudeSessionCommand } = await import('../../../src/adapters/claude/command.js');
  const { buildCodexCommand } = await import('../../../src/adapters/codex/command.js');
  const req = { autonomy: 'edits' as const, hookUrl: 'http://127.0.0.1:5/hook/t', systemPromptFile: '/d/core.md' };
  const a = buildClaudeSessionCommand(req, {}).args;
  expect(JSON.parse(a[a.indexOf('--settings') + 1]!).hooks.PreToolUse[0].hooks[0].url).toBe(req.hookUrl);
  expect(a[a.indexOf('--append-system-prompt-file') + 1]).toBe('/d/core.md');
  const c = buildCodexCommand({ prompt: 'p', ...req }, {});
  expect(c.args.join(' ')).not.toMatch(/settings|append-system|hook/);
});

test('claude gets --effort only when the node has one', () => {
  const none = buildClaudeCommand({ prompt: 'p', autonomy: 'edits', model: 'opus' }, {});
  expect(none.args).not.toContain('--effort');
  const withEffort = buildClaudeCommand({ prompt: 'p', autonomy: 'edits', model: 'opus', effort: 'high' }, {});
  const i = withEffort.args.indexOf('--effort');
  expect(withEffort.args.slice(i, i + 2)).toEqual(['--effort', 'high']);
  expect(i).toBe(withEffort.args.indexOf('--model') + 2);
});

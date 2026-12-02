// Verified 2026-12-01 against Claude Code CLI 2.1.325: `-p`, `--input-format stream-json`,
// `--output-format stream-json`, `--verbose` and `--permission-mode acceptEdits` are all accepted,
// and the process exits once stdin is closed. The prompt is sent only on stdin, never in argv.
// Graph-node flags (Plan 2): `--mcp-config <json>` (type http), `--allowedTools` / `--disallowedTools` are variadic,
// so each appears once followed by all entries. `read` autonomy = `--permission-mode default` + edit tools disallowed.
// Verified live 2026-12-01 (2.1.325): the MCP tool call runs with no approval prompt under `--allowedTools mcp__trellis`;
// the system/init tools list names the sub-agent tool `Task` (gone from the list with `--disallowedTools Task`); on this
// Windows machine the shell tool is `PowerShell` (no `Bash` in the list) and `PowerShell(node --version:*)` let
// `node --version` run without approval in acceptEdits mode.
// Verified live 2026-12-02 (Claude Code 2.1.325, Windows): `--permission-prompt-tool mcp__trellis__permission` is accepted on its
// own (`--permission-prompts host` is not needed). The CLI calls that MCP tool with {tool_name, input, tool_use_id} when a
// tool needs approval (e.g. the PowerShell tool with no allow rule); the tool's text result must be JSON:
// `{"behavior":"allow","updatedInput":<input>}` runs the command, `{"behavior":"deny","message":"..."}` refuses it.
// The call blocks until answered, so MCP tool calls get `MCP_TOOL_TIMEOUT` (ms, from `toolTimeoutMs`); accepted, no error.
import type { AdapterContext, CommandSpec, TurnRequest } from '../../core/types.js';

const EDIT_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
// The sub-agent tool is called Task in older CLIs and Agent in newer ones; disallowing both is harmless.
const SUBAGENT_TOOLS = ['Task', 'Agent'];

export function buildClaudeCommand(req: TurnRequest, ctx: AdapterContext): CommandSpec {
  const mode = req.autonomy === 'full' ? 'bypassPermissions' : req.autonomy === 'read' ? 'default' : 'acceptEdits';
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', mode];
  if (req.resumeSessionId) args.push('--resume', req.resumeSessionId);
  if (req.model) args.push('--model', req.model);
  if (req.mcp) {
    args.push('--mcp-config', JSON.stringify({ mcpServers: { [req.mcp.name]: { type: 'http', url: req.mcp.url } } }));
  }
  if (req.permissionTool) args.push('--permission-prompt-tool', req.permissionTool);
  const allowed: string[] = [];
  if (req.mcp) allowed.push(`mcp__${req.mcp.name}`);
  // Headless Claude cannot run shell commands without a rule; Windows uses the PowerShell tool, other platforms Bash.
  // Entries with rule metacharacters are omitted, never escaped: a bad check command may only lose self-run
  // permission, never widen it (`*` would become `Bash(*:*)`); the kernel's done gate still runs it.
  for (const raw of req.allowCommands ?? []) {
    const cmd = raw.trim();
    if (cmd === '' || /[()*\r\n]/.test(cmd)) continue;
    allowed.push(`Bash(${cmd}:*)`, `PowerShell(${cmd}:*)`);
  }
  if (allowed.length > 0) args.push('--allowedTools', ...allowed);
  const disallowed: string[] = [];
  if (req.autonomy === 'read') disallowed.push(...EDIT_TOOLS);
  if (req.noSubagents) disallowed.push(...SUBAGENT_TOOLS);
  if (disallowed.length > 0) args.push('--disallowedTools', ...disallowed);
  const env: Record<string, string | undefined> = {};
  if (ctx.configDir) env.CLAUDE_CONFIG_DIR = ctx.configDir;
  if (req.toolTimeoutMs !== undefined) env.MCP_TOOL_TIMEOUT = String(Math.ceil(req.toolTimeoutMs));
  Object.assign(env, ctx.extraEnv);
  const stdin = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: req.prompt }] } }) + '\n';
  return { file: 'claude', args, env, stdin };
}

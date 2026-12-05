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
// Persistent session (Plan 3b, verified 2026-12-02 on 2.1.325): the same flags plus `--replay-user-messages`, appended
// last (a variadic list ends at the next `--` flag); the process stays up while stdin is open and takes one stream-json
// user message per line. The session protocol is described in session.ts.
// Memory hooks (Plan 4, verified 2026-12-02 on Claude Code 2.1.325): `--settings <inline JSON>` is accepted and merged with the
// user's settings; `{"type":"http","url":...,"timeout":10}` hooks under PreToolUse (matcher = the tool names above, comma
// separated) and SessionStart (matcher `compact`) POST the hook input as JSON; a reply of
// `{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"..."}}` reaches the model, and `{}` means nothing to
// add. `--append-system-prompt-file <path>` adds the file's text to the system prompt. Both come before the variadic lists.
// Session fork (Plan 5, verified 2026-12-03 on Claude Code 2.1.325, Windows): `--resume <id> --fork-session` starts a new session
// (new session_id in system/init) that knows the original's history, in any working directory; the original is unchanged (its
// history does not list the fork's question), also while a persistent process runs a long turn on it. It leaves a new session in
// the CLI's own records, which this system never reads. haiku: about $0.009 per fork.
import type { AdapterContext, CommandSpec, TurnRequest } from '../../core/types.js';
import type { ProcSpec } from '../../proc/sessionProcess.js';

/** The tools whose PreToolUse hook asks the kernel for memory (also what memory/service.ts counts as hook-eligible). */
export const HOOK_TOOLS = 'Read, Grep, Glob, Edit, Write, MultiEdit, NotebookEdit, Bash, PowerShell';
const EDIT_TOOLS =['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
// The sub-agent tool is called Task in older CLIs and Agent in newer ones; disallowing both is harmless.
const SUBAGENT_TOOLS = ['Task', 'Agent'];

/** The arguments and environment shared by the per-turn command and the persistent session command. */
function claudeArgs(req: Omit<TurnRequest, 'prompt'>, ctx: AdapterContext): { args: string[]; env: Record<string, string | undefined> } {
  const mode = req.autonomy === 'full' ? 'bypassPermissions' : req.autonomy === 'read' ? 'default' : 'acceptEdits';
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', mode];
  if (req.resumeSessionId) {
    args.push('--resume', req.resumeSessionId);
    if (req.forkSession) args.push('--fork-session');
  }
  if (req.model) args.push('--model', req.model);
  if (req.effort) args.push('--effort', req.effort);
  if (req.mcp) {
    args.push('--mcp-config', JSON.stringify({ mcpServers: { [req.mcp.name]: { type: 'http', url: req.mcp.url } } }));
  }
  if (req.permissionTool) args.push('--permission-prompt-tool', req.permissionTool);
  if (req.hookUrl) {
    const hooks = [{ type: 'http', url: req.hookUrl, timeout: 10 }];
    args.push('--settings', JSON.stringify({ hooks: {
      PreToolUse: [{ matcher: HOOK_TOOLS, hooks }],
      SessionStart: [{ matcher: 'compact', hooks }],
    } }));
  }
  if (req.systemPromptFile) args.push('--append-system-prompt-file', req.systemPromptFile);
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
  return { args, env };
}

export function buildClaudeCommand(req: TurnRequest, ctx: AdapterContext): CommandSpec {
  const { args, env } = claudeArgs(req, ctx);
  const stdin = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: req.prompt }] } }) + '\n';
  return { file: 'claude', args, env, stdin };
}

/** The long-lived `claude -p` of a persistent session; claude/session.ts writes its messages to stdin. */
export function buildClaudeSessionCommand(req: Omit<TurnRequest, 'prompt'>, ctx: AdapterContext): ProcSpec {
  const { args, env } = claudeArgs(req, ctx);
  return { file: 'claude', args: [...args, '--replay-user-messages'], env };
}

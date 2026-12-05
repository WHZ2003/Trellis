// Flags verified against `codex exec --help` / `codex exec resume --help` of codex-cli 0.172.0 on 2026-12-01.
// `exec resume` does NOT accept --sandbox, so resume sets the sandbox via `-c sandbox_mode="workspace-write"`.
// JSONL event shapes in parse.ts verified against codex-cli 0.172.0 on 2026-12-01 (test/fixtures/codex/tool-run.jsonl).
// Not seen in real output yet: mcp_tool_call, turn.failed, top-level error (kept per the plan's expectation).
// The prompt is sent only on stdin, never in argv. `full` autonomy is meant only for WSL2 benchmark runs.
// Graph-node flags (Plan 2): MCP endpoint via `-c mcp_servers.<name>.url="<url>"` (no config file is written);
// `read` autonomy = read-only sandbox; `allowCommands` needs nothing because commands already run inside the
// workspace-write sandbox.
// Verified live 2026-12-01 (codex-cli 0.172.0): without `default_tools_approval_mode="approve"` the MCP tool call in
// `exec` mode returned an empty error result and never reached the server; with it the call arrives, no approval prompt.
// `-c features.multi_agent=false` is accepted and flips `codex features list` multi_agent from true to false (the
// deprecated sub-agent switch; multi_agent_v2 is already off by default). Not observed whether a sub-agent was spawned.
// `-c mcp_servers.<name>.tool_timeout_sec=<seconds>` (from `toolTimeoutMs`) accepted live 2026-12-02: an MCP call went through.
// Persistent session (Plan 3b): `codex app-server` takes the same `-c` flags (codexConfigArgs); sandbox, approval policy,
// model and resume go into thread/start / thread/resume instead (codex/session.ts, which describes the protocol).
// Verified live 2026-12-02 (codex-cli 0.172.0): on `app-server`, `-c mcp_servers.<name>.url=…` with
// `default_tools_approval_mode="approve"` lets the node call the kernel's MCP tool (report_progress reached the kernel)
// with no approval request, even under approvalPolicy on-request.
import type { AdapterContext, CommandSpec, TurnRequest } from '../../core/types.js';
import type { ProcSpec } from '../../proc/sessionProcess.js';

/** The `-c` configuration flags shared by the per-turn `exec` command and the persistent `app-server`. */
export function codexConfigArgs(req: Omit<TurnRequest, 'prompt'>): string[] {
  const args: string[] = [];
  if (req.mcp) {
    args.push('-c', `mcp_servers.${req.mcp.name}.url="${req.mcp.url}"`);
    args.push('-c', `mcp_servers.${req.mcp.name}.default_tools_approval_mode="approve"`);
    // A tool call may wait for a person; without this Codex ends it after its default tool timeout.
    if (req.toolTimeoutMs !== undefined) args.push('-c', `mcp_servers.${req.mcp.name}.tool_timeout_sec=${Math.ceil(req.toolTimeoutMs / 1000)}`);
  }
  if (req.noSubagents) args.push('-c', 'features.multi_agent=false');
  return args;
}

function codexEnv(ctx: AdapterContext): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  if (ctx.configDir) env.CODEX_HOME = ctx.configDir;
  Object.assign(env, ctx.extraEnv);
  return env;
}

export function buildCodexCommand(req: TurnRequest, ctx: AdapterContext): CommandSpec {
  const args = req.resumeSessionId ? ['exec', 'resume', req.resumeSessionId, '--json'] : ['exec', '--json'];
  if (req.autonomy === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
  else {
    const sandbox = req.autonomy === 'read' ? 'read-only' : 'workspace-write';
    if (req.resumeSessionId) args.push('-c', `sandbox_mode="${sandbox}"`); // `exec resume` has no --sandbox
    else args.push('--sandbox', sandbox);
  }
  args.push(...codexConfigArgs(req));
  if (req.model) args.push('-m', req.model);
  if (req.effort) args.push('-c', `model_reasoning_effort="${req.effort}"`);
  args.push('-');
  return { file: 'codex', args, env: codexEnv(ctx), stdin: req.prompt };
}

/** The long-lived `codex app-server` of a persistent session; codex/session.ts speaks JSON-RPC on its stdin/stdout. */
export function buildCodexAppServerCommand(req: Omit<TurnRequest, 'prompt'>, ctx: AdapterContext): ProcSpec {
  return { file: 'codex', args: ['app-server', ...codexConfigArgs(req)], env: codexEnv(ctx) };
}

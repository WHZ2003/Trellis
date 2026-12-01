// Flags verified against `codex exec --help` / `codex exec resume --help` of codex-cli 0.172.0 on 2026-12-01.
// `exec resume` does NOT accept --sandbox, so resume sets the sandbox via `-c sandbox_mode="workspace-write"`.
// JSONL event shapes in parse.ts verified against codex-cli 0.172.0 on 2026-12-01 (test/fixtures/codex/tool-run.jsonl).
// Not seen in real output yet: mcp_tool_call, turn.failed, top-level error (kept per the plan's expectation).
// The prompt is sent only on stdin, never in argv. `full` autonomy is meant only for WSL2 benchmark runs.
import type { AdapterContext, CommandSpec, TurnRequest } from '../../core/types.js';

export function buildCodexCommand(req: TurnRequest, ctx: AdapterContext): CommandSpec {
  const args = req.resumeSessionId ? ['exec', 'resume', req.resumeSessionId, '--json'] : ['exec', '--json'];
  if (req.autonomy === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
  else if (req.resumeSessionId) args.push('-c', 'sandbox_mode="workspace-write"'); // `exec resume` has no --sandbox
  else args.push('--sandbox', 'workspace-write');
  if (req.model) args.push('-m', req.model);
  args.push('-');
  const env: Record<string, string | undefined> = {};
  if (ctx.configDir) env.CODEX_HOME = ctx.configDir;
  Object.assign(env, ctx.extraEnv);
  return { file: 'codex', args, env, stdin: req.prompt };
}

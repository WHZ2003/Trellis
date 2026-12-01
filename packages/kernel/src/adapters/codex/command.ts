// NOT YET VERIFIED against a real Codex CLI (not installed on 2026-12-01): the flags below
// (`exec`, `resume`, `--json`, `--sandbox workspace-write`, `--dangerously-bypass-approvals-and-sandbox`,
// `-m`, `-` for stdin) and the JSONL event names in parse.ts follow the plan's expectation only.
// Part B will verify with `codex exec --help` / `codex exec resume --help` and real output.
// The prompt is sent only on stdin, never in argv. `full` autonomy is meant only for WSL2 benchmark runs.
import type { AdapterContext, CommandSpec, TurnRequest } from '../../core/types.js';

export function buildCodexCommand(req: TurnRequest, ctx: AdapterContext): CommandSpec {
  const args = req.resumeSessionId ? ['exec', 'resume', req.resumeSessionId, '--json'] : ['exec', '--json'];
  if (req.autonomy === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
  else args.push('--sandbox', 'workspace-write');
  if (req.model) args.push('-m', req.model);
  args.push('-');
  const env: Record<string, string | undefined> = {};
  if (ctx.configDir) env.CODEX_HOME = ctx.configDir;
  Object.assign(env, ctx.extraEnv);
  return { file: 'codex', args, env, stdin: req.prompt };
}

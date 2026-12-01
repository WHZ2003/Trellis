// Verified 2026-12-01 against Claude Code CLI 2.1.325: `-p`, `--input-format stream-json`,
// `--output-format stream-json`, `--verbose` and `--permission-mode acceptEdits` are all accepted,
// and the process exits once stdin is closed. The prompt is sent only on stdin, never in argv.
import type { AdapterContext, CommandSpec, TurnRequest } from '../../core/types.js';

export function buildClaudeCommand(req: TurnRequest, ctx: AdapterContext): CommandSpec {
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', req.autonomy === 'full' ? 'bypassPermissions' : 'acceptEdits'];
  if (req.resumeSessionId) args.push('--resume', req.resumeSessionId);
  if (req.model) args.push('--model', req.model);
  const env: Record<string, string | undefined> = {};
  if (ctx.configDir) env.CLAUDE_CONFIG_DIR = ctx.configDir;
  Object.assign(env, ctx.extraEnv);
  const stdin = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: req.prompt }] } }) + '\n';
  return { file: 'claude', args, env, stdin };
}

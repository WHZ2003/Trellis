const STRIP_EXACT = new Set([
  'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_ACCOUNT_UUID', 'CLAUDE_CODE_ORGANIZATION_UUID', 'CLAUDE_CODE_USER_EMAIL',
]);
const STRIP_PATTERNS = [/^CLAUDE_CODE_(CHILD|HOST|MESSAGING|SESSION|SDK)_/, /^CLAUDE_AGENT_SDK_/];

/**
 * Build the environment for a child CLI: inherit `base` minus host-session markers/secrets of an enclosing
 * Claude Code session, then apply `overrides` (undefined value = delete; overrides win over the strip).
 * On win32 key matching is case-insensitive; retained keys keep their original casing.
 */
export function buildChildEnv(
  base: NodeJS.ProcessEnv,
  overrides: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const win = platform === 'win32';
  const norm = (k: string) => (win ? k.toUpperCase() : k);
  const stripped = (k: string) => {
    const n = norm(k);
    return STRIP_EXACT.has(n) || STRIP_PATTERNS.some((re) => re.test(n));
  };

  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || stripped(k)) continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(overrides)) {
    const n = norm(k);
    for (const existing of Object.keys(out)) {
      if (norm(existing) === n) delete out[existing];
    }
    if (v !== undefined) out[k] = v;
  }
  return out;
}

import { describe, expect, test } from 'vitest';
import { buildChildEnv } from '../../src/proc/childEnv.js';

describe('buildChildEnv', () => {
  test('strips host-session markers and secrets', () => {
    const base = {
      CLAUDECODE: '1', CLAUDE_PID: '1', CLAUDE_CODE_ENTRYPOINT: 'x', CLAUDE_CODE_ACCOUNT_UUID: 'a',
      CLAUDE_CODE_ORGANIZATION_UUID: 'o', CLAUDE_CODE_USER_EMAIL: 'e', CLAUDE_CODE_CHILD_SESSION: '1',
      CLAUDE_CODE_CHILD_NOTES_DIR: 'd', CLAUDE_CODE_SESSION_ID: 's', CLAUDE_CODE_SESSION_ATTENDED: '1',
      CLAUDE_CODE_HOST_SESSION_ID: 'h', CLAUDE_CODE_HOST_SHORT_TEMP_DIRS: '1', CLAUDE_CODE_MESSAGING_SOCKET: 's',
      CLAUDE_CODE_MESSAGING_TOKEN: 't', CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH: '1', CLAUDE_AGENT_SDK_VERSION: '1',
      KEEP: 'yes',
    };
    expect(buildChildEnv(base, {}, 'linux')).toEqual({ KEEP: 'yes' });
  });

  test('keeps user configuration', () => {
    const base = {
      CLAUDE_CONFIG_DIR: '/c', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '9',
      ANTHROPIC_API_KEY: 'k', PATH: '/bin',
    };
    expect(buildChildEnv(base, {}, 'linux')).toEqual(base);
  });

  test('spec.env overrides win, including over the strip; undefined deletes', () => {
    const out = buildChildEnv(
      { CLAUDECODE: '1', A: '1', B: '2' },
      { CLAUDECODE: 'deliberate', A: undefined, C: '3' },
      'linux',
    );
    expect(out).toEqual({ CLAUDECODE: 'deliberate', B: '2', C: '3' });
  });

  test('win32 matches keys case-insensitively and keeps original casing of retained keys', () => {
    expect(buildChildEnv({ Path: 'a' }, { PATH: 'b' }, 'win32')).toEqual({ PATH: 'b' });
    expect(buildChildEnv({ Path: 'a', Other: 'x' }, { path: undefined }, 'win32')).toEqual({ Other: 'x' });
    expect(buildChildEnv({ ClaudeCode: '1', claudecode: '1', Claude_Pid: '2', Claude_Code_Session_Id: 's', Keep: 'k' }, {}, 'win32'))
      .toEqual({ Keep: 'k' });
  });

  test('on linux keys are case-sensitive', () => {
    expect(buildChildEnv({ Path: 'a' }, { PATH: 'b' }, 'linux')).toEqual({ Path: 'a', PATH: 'b' });
  });
});

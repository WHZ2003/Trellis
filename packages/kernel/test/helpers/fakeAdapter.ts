import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentAdapter } from '../../src/core/types.js';
import { parseFakeLine } from './fakeCliParse.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeCli = path.join(here, '..', 'fixtures', 'fake-cli.mjs');

/** Adapter that runs test/fixtures/fake-cli.mjs; `env` (FAKE_* knobs) travels via CommandSpec.env. */
export function makeFakeAdapter(env: Record<string, string>): AgentAdapter {
  return {
    vendor: 'fake',
    buildCommand: (req, ctx) => ({
      file: process.execPath,
      args: [fakeCli],
      env: { ...env, ...ctx.extraEnv },
      stdin: req.prompt,
    }),
    parseLine: parseFakeLine,
    versionCommand: () => ({ file: process.execPath, args: ['--version'] }),
  };
}

import type { AgentAdapter } from '../../core/types.js';
import { buildCodexCommand } from './command.js';
import { parseCodexLine } from './parse.js';

export { buildCodexCommand, parseCodexLine };

export const codexAdapter: AgentAdapter = {
  vendor: 'codex',
  buildCommand: buildCodexCommand,
  parseLine: parseCodexLine,
  versionCommand: () => ({ file: 'codex', args: ['--version'] }),
};

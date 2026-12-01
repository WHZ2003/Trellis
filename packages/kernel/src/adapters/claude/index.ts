import type { AgentAdapter } from '../../core/types.js';
import { buildClaudeCommand } from './command.js';
import { parseClaudeLine } from './parse.js';

export { buildClaudeCommand, parseClaudeLine };

export const claudeAdapter: AgentAdapter = {
  vendor: 'claude',
  buildCommand: buildClaudeCommand,
  parseLine: parseClaudeLine,
  versionCommand: () => ({ file: 'claude', args: ['--version'] }),
};

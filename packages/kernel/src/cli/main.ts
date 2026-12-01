#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'cross-spawn';
import { parseRunArgs, resolveRunPaths, UsageError, USAGE } from './args.js';
import { projectDataDir } from './dataDir.js';
import { autonomyWarning, exitCodeFor, toMetricsJson } from './output.js';
import { getAdapter } from '../adapters/registry.js';
import type { AgentEvent, Vendor } from '../core/types.js';

function summarize(e: AgentEvent): string {
  switch (e.kind) {
    case 'session_started': return `session started${e.model ? ` (${e.model})` : ''}`;
    case 'assistant_text': return `text: ${e.text.replace(/\s+/g, ' ').slice(0, 100)}`;
    case 'tool_call': return `tool: ${e.name}`;
    case 'tool_result': return `tool result${e.isError ? ' (error)' : ''}`;
    case 'file_change': return `file ${e.op}: ${e.path}`;
    case 'usage': return `usage: in=${e.inputTokens} out=${e.outputTokens}`;
    case 'notice': return `${e.level}: ${e.message.slice(0, 200)}`;
    case 'turn_completed': return `turn completed (${e.ok ? 'ok' : 'failed'})`;
    case 'raw_unparsed': return 'unparsed output line';
  }
}

async function cmdRun(argv: string[]): Promise<number> {
  const args = resolveRunPaths(parseRunArgs(argv), process.cwd());
  const vendor: Vendor = args.mode === 'single-claude' ? 'claude' : 'codex';
  let text: string;
  try { text = fs.readFileSync(args.task, 'utf8'); }
  catch (e) { throw new UsageError(`cannot read task file: ${e instanceof Error ? e.message : String(e)}`); }
  const title = (text.split(/\r?\n/, 1)[0] ?? '').trim() || path.basename(args.task);

  const warn = autonomyWarning(args.autonomy, process.platform);
  if (warn !== undefined) process.stderr.write(warn + '\n');

  // Lazy: `doctor` must work even if the better-sqlite3 native module does not load.
  const { openDb } = await import('../store/db.js');
  const { runSingleNode } = await import('../run/singleNode.js');
  const dataDir = args.dataDir ?? projectDataDir(args.repo);
  const db = openDb(path.join(dataDir, 'graph-agent.db'));
  const ac = new AbortController();
  const onSignal = (): void => ac.abort();
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const s of signals) process.on(s, onSignal);
  try {
    const result = await runSingleNode({
      db, adapter: getAdapter(vendor), repoPath: args.repo, taskTitle: title, taskText: text, mode: args.mode,
      autonomy: args.autonomy, timeoutMs: args.timeoutMin * 60_000, signal: ac.signal,
      ...(args.model !== undefined ? { model: args.model } : {}),
      ...(args.configDir !== undefined ? { configDir: args.configDir } : {}),
      onEvent: (e) => process.stderr.write(summarize(e) + '\n'),
    });
    const json = JSON.stringify(toMetricsJson(result, args.mode), null, 2) + '\n';
    if (args.out !== undefined) {
      fs.mkdirSync(path.dirname(args.out), { recursive: true });
      fs.writeFileSync(args.out, json, 'utf8');
    } else process.stdout.write(json);
    return exitCodeFor(result.status);
  } finally {
    for (const s of signals) process.off(s, onSignal);
    db.close();
  }
}

const firstLine = (t: string): string => (t.trim().split(String.fromCharCode(10))[0] ?? '').trim();

function versionLine(file: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = (v: string | undefined): void => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const timer = setTimeout(() => { child.kill(); done(undefined); }, 15_000);
    child.stdout?.on('data', (d: Buffer) => { out += d.toString('utf8'); });
    child.on('error', () => done(undefined));
    child.on('close', (code) => {
      const line = firstLine(out);
      done(code === 0 && line !== '' ? line : undefined);
    });
  });
}

async function cmdDoctor(): Promise<number> {
  let allFound = true;
  for (const vendor of ['claude', 'codex'] as const) {
    const { file, args } = getAdapter(vendor).versionCommand();
    const line = await versionLine(file, args);
    if (line === undefined) { allFound = false; process.stdout.write(`${vendor}: not found\n`); }
    else process.stdout.write(`${vendor}: ${line}\n`);
  }
  return allFound ? 0 : 1;
}

async function main(): Promise<number> {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === 'run') return await cmdRun(rest);
    if (cmd === 'doctor') return await cmdDoctor();
    throw new UsageError(cmd === undefined ? 'missing command' : `unknown command: ${cmd}`);
  } catch (e) {
    if (e instanceof UsageError) { process.stderr.write(`${e.message}\n${USAGE}\n`); return 2; }
    process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

main().then((code) => { process.exitCode = code; });

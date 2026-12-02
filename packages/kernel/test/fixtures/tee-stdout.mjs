// Runs `<file> <args…>` with our stdin and stderr, passes its stdout through unchanged, and appends each stdout line to
// the file TEE_FILE. Used by test/live/codexSession.live.test.ts to read the raw app-server traffic behind a session.
// The `initialize` result names the Codex home directory, so lines carrying `codexHome` are never written to the file.
import fs from 'node:fs';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { spawn } from 'cross-spawn';

const [file, ...args] = process.argv.slice(2);
const log = fs.createWriteStream(process.env.TEE_FILE, { flags: 'a' });
const lines = new PassThrough();
readline.createInterface({ input: lines }).on('line', (line) => { if (!line.includes('"codexHome"')) log.write(line + '\n'); });
const child = spawn(file, args, { stdio: ['inherit', 'pipe', 'inherit'], windowsHide: true });
child.stdout.on('data', (chunk) => { process.stdout.write(chunk); lines.write(chunk); });
child.on('error', (err) => { process.stderr.write(String(err)); process.exitCode = 1; });
child.on('close', (code) => { process.exitCode = code ?? 1; lines.end(); setImmediate(() => log.end()); });

// Fixture: a long-lived line-oriented process. See sessionProcess.test.ts.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';

const chunked = process.env.ECHO_CHUNKED === '1';
function out(text) {
  if (!chunked) { process.stdout.write(text + '\n'); return; }
  const buf = Buffer.from(text + '\r\n');
  for (let i = 0; i < buf.length; i += 3) process.stdout.write(buf.subarray(i, i + 3));
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (line.startsWith('exit:')) {
    process.stderr.write('bye', () => process.exit(Number(line.slice(5))));
    return;
  }
  if (line.startsWith('child:')) {
    const gc = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore' });
    writeFileSync(line.slice(6), String(gc.pid));
  }
  out(JSON.stringify({ echo: line }));
});
rl.on('close', () => {
  if (process.env.ECHO_IGNORE_EOF === '1') setTimeout(() => process.exit(0), 60_000);
});

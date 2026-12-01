// Fake CLI for runner tests; behaviour is controlled by FAKE_* env vars.
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const env = process.env;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (s) => new Promise((r) => process.stdout.write(s, () => r()));

async function readStdin() {
  let n = 0;
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) n += [...chunk].length;
  return n;
}

async function main() {
  if (env.FAKE_SPAWN_CHILD) {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore', windowsHide: true });
    fs.writeFileSync(env.FAKE_SPAWN_CHILD, String(child.pid));
  }
  if (env.FAKE_LEAK_CHILD) {
    // A descendant that inherits stdout/stderr and outlives this process (holds the pipes open).
    const leak = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], {
      stdio: ['ignore', 'inherit', 'inherit'], detached: true, windowsHide: true,
    });
    leak.unref();
    fs.writeFileSync(env.FAKE_LEAK_CHILD, String(leak.pid));
  }
  if (env.FAKE_STDERR) process.stderr.write(env.FAKE_STDERR);

  const eol = env.FAKE_CRLF === '1' ? '\r\n' : '\n';
  if (env.FAKE_LINES) {
    const lines = fs.readFileSync(env.FAKE_LINES, 'utf8').split(/\r?\n/).filter((l) => l.length > 0);
    for (const line of lines) {
      const data = Buffer.from(line + eol, 'utf8');
      if (env.FAKE_CRLF === '1') {
        for (let i = 0; i < data.length; i += 3) {
          await write(data.subarray(i, i + 3));
          await sleep(2);
        }
      } else {
        await write(data);
      }
    }
  }
  if (env.FAKE_PRINT_ENV) {
    await write(JSON.stringify({ type: 'text', text: env[env.FAKE_PRINT_ENV] ?? '<unset>' }) + eol);
  }
  if (env.FAKE_ECHO_STDIN_LEN === '1') {
    const n = await readStdin();
    await write(JSON.stringify({ type: 'stdin_len', n }) + eol);
  }
  if (env.FAKE_SLEEP_MS) await sleep(Number(env.FAKE_SLEEP_MS));
  process.exitCode = Number(env.FAKE_EXIT_CODE ?? 0);
}
main();

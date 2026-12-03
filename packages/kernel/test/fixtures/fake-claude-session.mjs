// Fake `claude -p` stream-json session for test/adapters/claude/session.test.ts. It implements only the protocol
// subset the persistent Claude session uses (see src/adapters/claude/session.ts); FAKE_* env vars control it:
//   FAKE_CAPS         comma-separated system/init capabilities (default interrupt_receipt_v1,interrupt_cancel_queued_v1)
//   FAKE_SESSION      session id (default s-1)
//   FAKE_TOOL_MS      emit a tool_use, wait this long, then the tool_result; user lines arriving meanwhile join the turn
//   FAKE_TEXT_MS      (no tool) stream text for this long; user lines arriving meanwhile become queued turns
//   FAKE_SLOW_FROM    FAKE_TOOL_MS / FAKE_TEXT_MS apply from turn n on (default 1); earlier turns answer at once
//   FAKE_EXIT_AFTER   in turn n, write "boom" to stderr and exit 1
//   FAKE_OMIT_QUEUED  leave queued_turn_count out of results (as if a message arrived just after the result)
//   FAKE_NO_ECHO      never echo user messages, even with --replay-user-messages (a CLI that stopped echoing)
//   FAKE_LOG          append {"pid","line"} to this file for every stdin line
import fs from 'node:fs';
import readline from 'node:readline';

const env = process.env;
const replay = process.argv.includes('--replay-user-messages') && !env.FAKE_NO_ECHO;
const caps = (env.FAKE_CAPS ?? 'interrupt_receipt_v1,interrupt_cancel_queued_v1')
  .split(',').map((s) => s.trim()).filter((s) => s.length > 0);
const sessionId = env.FAKE_SESSION ?? 's-1';
const toolMs = Number(env.FAKE_TOOL_MS ?? 0);
const textMs = Number(env.FAKE_TEXT_MS ?? 0);
const exitAfter = Number(env.FAKE_EXIT_AFTER ?? 0);
const slowFrom = Number(env.FAKE_SLOW_FROM ?? 1);

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

let turnNo = 0;
let busy = false;
let phase = null; // 'tool' | 'text' | null
let joined = []; // texts answered by the current turn
const queue = []; // user messages waiting for a turn of their own
let interrupted = false;
let wake = null;

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { wake = null; resolve(); }, ms);
    wake = () => { clearTimeout(timer); wake = null; resolve(); };
  });
}

function textOf(msg) {
  const c = msg.message?.content;
  return Array.isArray(c) ? c.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('') : String(c ?? '');
}
const echo = (msg) => { if (replay) out({ ...msg, isReplay: true }); };
const assistant = (content) => out({ type: 'assistant', session_id: sessionId, message: { role: 'assistant', content } });

function result(subtype, isError, text) {
  const r = { type: 'result', subtype, is_error: isError, result: text, session_id: sessionId, result_index: turnNo,
    total_cost_usd: 0.001, usage: { input_tokens: 3, output_tokens: 2 } };
  if (!env.FAKE_OMIT_QUEUED) r.queued_turn_count = queue.length;
  out(r);
}

async function runTurn(msg) {
  busy = true;
  turnNo += 1;
  interrupted = false;
  echo(msg);
  joined = [textOf(msg)];
  out({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fake-model', capabilities: caps });
  if (exitAfter === turnNo) {
    process.stderr.write('boom', () => process.exit(1));
    return;
  }
  const slow = turnNo >= slowFrom;
  if (slow && toolMs > 0) {
    assistant([{ type: 'tool_use', id: `tu-${turnNo}`, name: 'Read', input: { file_path: 'a.txt' } }]);
    phase = 'tool';
    await sleep(toolMs);
    phase = null;
    if (!interrupted) {
      out({ type: 'user', session_id: sessionId,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu-${turnNo}`, content: 'file a' }] } });
    }
  } else if (slow && textMs > 0) {
    assistant([{ type: 'text', text: 'working' }]);
    phase = 'text';
    await sleep(textMs);
    phase = null;
  }
  if (interrupted) {
    out({ type: 'user', uuid: `interrupt-${turnNo}`, isReplay: true,
      message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
    result('error_during_execution', true, '');
  } else {
    const answer = `got: ${joined.join(' + ')}`;
    assistant([{ type: 'text', text: answer }]);
    result('success', false, answer);
  }
  busy = false;
  const next = queue.shift();
  if (next) await runTurn(next);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (env.FAKE_LOG) fs.appendFileSync(env.FAKE_LOG, JSON.stringify({ pid: process.pid, line }) + '\n');
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request') {
    const req = msg.request ?? {};
    if (req.subtype !== 'interrupt') return;
    if (req.cancel_queued === true) queue.length = 0;
    out({ type: 'control_response',
      response: { subtype: 'success', request_id: msg.request_id, response: { still_queued: queue.map((m) => m.uuid) } } });
    if (busy) { interrupted = true; wake?.(); }
    return;
  }
  if (msg.type !== 'user') return;
  if (!busy) { void runTurn(msg); return; }
  if (phase === 'tool') { echo(msg); joined.push(textOf(msg)); return; }
  queue.push(msg);
});
// Once stdin closes the process exits by itself after the turn in progress (no timers or listeners remain).

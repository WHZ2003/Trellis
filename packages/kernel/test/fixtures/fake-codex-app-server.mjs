// Fake `codex app-server` for test/adapters/codex/session.test.ts. It implements only the JSON-RPC subset the persistent
// Codex session uses (see src/adapters/codex/session.ts), one JSON object per line and no "jsonrpc" field, like
// codex-cli 0.172.0. FAKE_* env vars control it:
//   FAKE_INIT_FAIL     answer `initialize` with an error
//   FAKE_PARAMS_FILE   append {method, cwd, sandbox, approvalPolicy, model} of thread/start and thread/resume here
//   FAKE_APPROVAL      command | file | command-null | network | network-null: each turn asks the matching approval
//                      (a command approval with command null; a network approval with or without its command) and
//                      waits for the reply
//   FAKE_SERVER_REQ    comma-separated server request methods sent in each turn; each reply goes to FAKE_REPLY_FILE
//   FAKE_ITEM_MS       each turn runs a command item for this long; steers arriving meanwhile join the turn
//   FAKE_ITEM_TURNS    FAKE_ITEM_MS applies to the first n turns only (default: all)
//   FAKE_STEER_FAIL    answer every turn/steer with the error "no active turn"
//   FAKE_START_FAIL_FROM  answer the n-th turn/start request and every later one with the error "turn refused"
//   FAKE_START_EXIT_FROM  on the n-th turn/start request, write "boom" to stderr and exit 1 without answering
//   FAKE_EXIT_IN_TURN  after turn/started, write "boom" to stderr and exit 1
//   FAKE_IGNORE_INTERRUPT  answer turn/interrupt with {} but keep the turn running
//   FAKE_FORK_FILE     append {method:'thread/fork', ...params} of each thread/fork, and {method:'turn/start', threadId} of each
//                      turn/start, to this file; thread/fork answers {thread:{id:'fork-1'}}
//   FAKE_FORK_FAIL     answer thread/fork with an error (the text of the variable)
//   FAKE_LOG           append {"pid","line"} to this file for every stdin line
import fs from 'node:fs';
import readline from 'node:readline';

const env = process.env;
const itemMs = Number(env.FAKE_ITEM_MS ?? 0);
const itemTurns = env.FAKE_ITEM_TURNS === undefined ? Infinity : Number(env.FAKE_ITEM_TURNS);
const startFailFrom = env.FAKE_START_FAIL_FROM === undefined ? Infinity : Number(env.FAKE_START_FAIL_FROM);
const startExitFrom = env.FAKE_START_EXIT_FROM === undefined ? Infinity : Number(env.FAKE_START_EXIT_FROM);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const note = (method, params) => out({ method, params });

let initialized = false;
let serverIds = 0;
const waiting = new Map(); // server request id -> resolve(reply message)
let starts = 0; // turn/start requests received
let turnNo = 0;
let active = null; // { id, threadId, joined: string[], interrupted, wake }
const totals = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };

const textOf = (input) => (Array.isArray(input) ? input.map((i) => (typeof i?.text === 'string' ? i.text : '')).join('') : '');

function serverRequest(method, params) {
  const id = `srv-${++serverIds}`;
  out({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

function sleep(turn, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { turn.wake = null; resolve(); }, ms);
    turn.wake = () => { clearTimeout(timer); turn.wake = null; resolve(); };
  });
}

function userMessage(turn, text, clientId) {
  const item = { type: 'userMessage', id: `um-${turn.id}-${turn.joined.length}`, content: [{ type: 'text', text, text_elements: [] }],
    clientId };
  note('item/started', { threadId: turn.threadId, turnId: turn.id, item, startedAtMs: Date.now() });
  note('item/completed', { threadId: turn.threadId, turnId: turn.id, item });
}

function usage(turn) {
  const last = { inputTokens: 10, cachedInputTokens: 4, outputTokens: 5, reasoningOutputTokens: 0, totalTokens: 15 };
  for (const k of Object.keys(totals)) totals[k] += last[k];
  note('thread/tokenUsage/updated', { threadId: turn.threadId, turnId: turn.id, tokenUsage: { total: { ...totals }, last } });
}

async function runTurn(reqId, params) {
  const turn = { id: `turn-${++turnNo}`, threadId: params.threadId, joined: [], interrupted: false, wake: null };
  active = turn;
  out({ id: reqId, result: { turn: { id: turn.id, status: 'inProgress', items: [] } } });
  note('turn/started', { threadId: turn.threadId, turn: { id: turn.id, status: 'inProgress', items: [] } });
  const text = textOf(params.input);
  turn.joined.push(text);
  userMessage(turn, text, null);
  if (env.FAKE_EXIT_IN_TURN) {
    process.stderr.write('boom', () => process.exit(1));
    return;
  }
  for (const method of (env.FAKE_SERVER_REQ ?? '').split(',').filter((m) => m.length > 0)) {
    const reply = await serverRequest(method, { threadId: turn.threadId, turnId: turn.id, itemId: 'x-1' });
    if (env.FAKE_REPLY_FILE) fs.appendFileSync(env.FAKE_REPLY_FILE, JSON.stringify({ method, reply }) + '\n');
  }
  let decision = 'none';
  const approval = env.FAKE_APPROVAL;
  if (approval === 'file') {
    const reply = await serverRequest('item/fileChange/requestApproval',
      { threadId: turn.threadId, turnId: turn.id, startedAtMs: Date.now(), itemId: 'fc-a', reason: 'write outside', grantRoot: '/outside' });
    decision = reply.result?.decision ?? 'error';
  } else if (approval === 'command' || approval === 'command-null' || approval === 'network' || approval === 'network-null') {
    const params = { threadId: turn.threadId, turnId: turn.id, startedAtMs: Date.now(), itemId: 'cmd-a',
      command: approval === 'command' ? 'npm publish' : approval === 'network' ? 'npm install' : null, cwd: '/repo',
      reason: 'needs network' };
    if (approval.startsWith('network')) params.networkApprovalContext = { host: 'registry.npmjs.org', protocol: 'https' };
    const reply = await serverRequest('item/commandExecution/requestApproval', params);
    decision = reply.result?.decision ?? 'error';
  }
  if (decision === 'cancel') turn.interrupted = true; // like Codex: cancel also interrupts the turn
  if (!turn.interrupted && itemMs > 0 && turnNo <= itemTurns) {
    const item = { type: 'commandExecution', id: `cmd-${turn.id}`, command: 'npm test', cwd: '/repo', status: 'inProgress' };
    note('item/started', { threadId: turn.threadId, turnId: turn.id, item, startedAtMs: Date.now() });
    await sleep(turn, itemMs);
    note('item/completed', { threadId: turn.threadId, turnId: turn.id,
      item: { ...item, status: turn.interrupted ? 'failed' : 'completed', exitCode: turn.interrupted ? null : 0, aggregatedOutput: 'ok' } });
  }
  if (turn.interrupted) {
    note('turn/completed', { threadId: turn.threadId, turn: { id: turn.id, status: 'interrupted', items: [], error: null } });
  } else {
    note('item/completed', { threadId: turn.threadId, turnId: turn.id,
      item: { type: 'agentMessage', id: `am-${turn.id}`, text: `got: ${turn.joined.join(' + ')}; approval=${decision}` } });
    usage(turn);
    usage(turn);
    note('turn/completed', { threadId: turn.threadId, turn: { id: turn.id, status: 'completed', items: [], error: null } });
  }
  if (active === turn) active = null;
}

function onRequest(msg) {
  const { id, method } = msg;
  const params = msg.params ?? {};
  const error = (message) => out({ id, error: { code: -32600, message } });
  if (method === 'initialize') {
    if (env.FAKE_INIT_FAIL) { error('init refused'); return; }
    initialized = true;
    out({ id, result: { userAgent: 'fake-codex/0.0.0', codexHome: '/home/u/fake-codex-home-7d1e', platformFamily: 'windows' } });
    return;
  }
  if (!initialized) { error('Not initialized'); return; }
  switch (method) {
    case 'thread/start':
    case 'thread/resume': {
      if (env.FAKE_PARAMS_FILE) {
        fs.appendFileSync(env.FAKE_PARAMS_FILE, JSON.stringify({ method, cwd: params.cwd, sandbox: params.sandbox,
          approvalPolicy: params.approvalPolicy, model: params.model }) + '\n');
      }
      const threadId = method === 'thread/start' ? 'thr-1' : params.threadId;
      note('thread/started', { thread: { id: threadId } });
      note('mcpServer/startupStatus/updated', { name: 'x', status: 'ready' });
      out({ id, result: { thread: { id: threadId, turns: [] }, model: 'fake-model', modelProvider: 'openai', cwd: params.cwd,
        approvalPolicy: params.approvalPolicy, approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite' } } });
      return;
    }
    case 'thread/fork':
      if (env.FAKE_FORK_FILE) fs.appendFileSync(env.FAKE_FORK_FILE, JSON.stringify({ method, ...params }) + '\n');
      if (env.FAKE_FORK_FAIL) { error(env.FAKE_FORK_FAIL); return; }
      out({ id, result: { thread: { id: 'fork-1', turns: [] }, model: 'fake-model', cwd: params.cwd } });
      return;
    case 'turn/start':
      if (env.FAKE_FORK_FILE) fs.appendFileSync(env.FAKE_FORK_FILE, JSON.stringify({ method, threadId: params.threadId }) + '\n');
      starts += 1;
      if (starts >= startExitFrom) { process.stderr.write('boom', () => process.exit(1)); return; }
      if (starts >= startFailFrom) { error('turn refused'); return; }
      if (active) { error('a turn is already active'); return; }
      void runTurn(id, params);
      return;
    case 'turn/steer': {
      const turn = active;
      if (env.FAKE_STEER_FAIL || !turn || turn.interrupted || params.expectedTurnId !== turn.id) { error('no active turn'); return; }
      const text = textOf(params.input);
      turn.joined.push(text);
      userMessage(turn, text, params.clientUserMessageId ?? null);
      out({ id, result: { turnId: turn.id } });
      return;
    }
    case 'turn/interrupt': {
      out({ id, result: {} });
      const turn = active;
      if (turn && turn.id === params.turnId && !env.FAKE_IGNORE_INTERRUPT) { turn.interrupted = true; turn.wake?.(); }
      return;
    }
    default:
      out({ id, error: { code: -32601, message: `unknown method ${method}` } });
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (env.FAKE_LOG) fs.appendFileSync(env.FAKE_LOG, JSON.stringify({ pid: process.pid, line }) + '\n');
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (typeof msg.method === 'string') {
    if (msg.id !== undefined) onRequest(msg);
    return; // notifications (`initialized`) need no answer
  }
  const resolve = waiting.get(msg.id);
  if (resolve) { waiting.delete(msg.id); resolve(msg); }
});
// Once stdin closes the process exits by itself after the turn in progress (no timers or listeners remain).

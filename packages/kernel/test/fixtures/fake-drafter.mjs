// Fake `claude -p` one-shot for test/memory/drafter.test.ts: reads the prompt from stdin, then answers with Claude-style
// stream-json (system/init, assistant text, result). FAKE_DRAFT_* env vars control it:
//   FAKE_DRAFT_TEXT   the answer text (default: a JSON "not a correction" object)
//   FAKE_DRAFT_ECHO   answer with the stdin prompt itself (proves the prompt arrived on stdin)
//   FAKE_DRAFT_COST   total_cost_usd of the result (default none)
//   FAKE_DRAFT_MS     wait this long before answering
//   FAKE_DRAFT_MODE   'fail' writes "boom" to stderr and exits 1; 'hang' never answers
import fs from 'node:fs';

const env = process.env;
const prompt = fs.readFileSync(0, 'utf8');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

if (env.FAKE_DRAFT_MODE === 'fail') {
  process.stderr.write('boom\n');
  process.exit(1);
}
if (env.FAKE_DRAFT_MODE === 'hang') setInterval(() => undefined, 1000);
else setTimeout(() => {
  const text = env.FAKE_DRAFT_ECHO ? prompt : (env.FAKE_DRAFT_TEXT ?? '{"isCorrection":false,"wrong":"","right":"","paths":[],"symbols":[],"keywords":[]}');
  out({ type: 'system', subtype: 'init', session_id: 'drafter-1', model: 'fake' });
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const result = { type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 10, output_tokens: 5 } };
  if (env.FAKE_DRAFT_COST !== undefined) result.total_cost_usd = Number(env.FAKE_DRAFT_COST);
  out(result);
}, Number(env.FAKE_DRAFT_MS ?? 0));

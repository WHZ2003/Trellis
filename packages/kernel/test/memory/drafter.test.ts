import { afterEach, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCliDrafter, DEFAULT_DRAFTER_MODEL, extractJson, parseMemoryModel } from '../../src/memory/drafter.js';

const FAKE = { file: process.execPath, args: [path.resolve('test/fixtures/fake-drafter.mjs')] };
const dirs: string[] = [];
const scratch = (): string => { const d = mkdtempSync(path.join(tmpdir(), 'ga-drafter-')); dirs.push(d); return path.join(d, 'nested', 'scratch'); };
const KEYS = ['FAKE_DRAFT_TEXT', 'FAKE_DRAFT_ECHO', 'FAKE_DRAFT_COST', 'FAKE_DRAFT_MS', 'FAKE_DRAFT_MODE'];
afterEach(() => {
  for (const k of KEYS) delete process.env[k];
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test('createCliDrafter sends the prompt on stdin and returns the final text and cost', async () => {
  process.env.FAKE_DRAFT_ECHO = '1';
  process.env.FAKE_DRAFT_COST = '0.0042';
  const draft = createCliDrafter({ model: DEFAULT_DRAFTER_MODEL, scratchDir: scratch(), command: FAKE });
  const r = await draft('PROMPT-ON-STDIN 你好');
  expect(r.text).toContain('PROMPT-ON-STDIN 你好'); // the CLI reads it as a stream-json user message
  expect(r.costUsd).toBeCloseTo(0.0042);
});

test('the cost is null when the CLI reports none', async () => {
  process.env.FAKE_DRAFT_TEXT = 'x';
  const r = await createCliDrafter({ model: DEFAULT_DRAFTER_MODEL, scratchDir: scratch(), command: FAKE })('p');
  expect(r).toEqual({ text: 'x', costUsd: null });
});

test('a missing CLI or a timeout rejects', async () => {
  await expect(createCliDrafter({ model: DEFAULT_DRAFTER_MODEL, scratchDir: scratch(), command: { file: 'no-such-cli-xyz', args: [] } })('p'))
    .rejects.toThrow();
  process.env.FAKE_DRAFT_MODE = 'hang';
  await expect(createCliDrafter({ model: DEFAULT_DRAFTER_MODEL, scratchDir: scratch(), timeoutMs: 400, command: FAKE })('p'))
    .rejects.toThrow(/timed out/);
  process.env.FAKE_DRAFT_MODE = 'fail';
  await expect(createCliDrafter({ model: DEFAULT_DRAFTER_MODEL, scratchDir: scratch(), command: FAKE })('p')).rejects.toThrow(/boom/);
}, 20_000);

test('extractJson finds the object inside prose and code fences', () => {
  expect(extractJson('{"a":1}')).toEqual({ a: 1 });
  expect(extractJson('Sure! Here it is:\n```json\n{"a":{"b":"}"},"c":[1]}\n```\nDone.')).toEqual({ a: { b: '}' }, c: [1] });
  expect(extractJson('not {json} but {"ok":true}')).toEqual({ ok: true });
  expect(extractJson('no object here')).toBeNull();
  expect(extractJson('{"unterminated":')).toBeNull();
});

test('parseMemoryModel accepts claude, claude:haiku, codex:gpt-x and rejects others', () => {
  expect(parseMemoryModel('claude')).toEqual({ vendor: 'claude' });
  expect(parseMemoryModel('claude:haiku')).toEqual({ vendor: 'claude', model: 'haiku' });
  expect(parseMemoryModel('codex')).toEqual({ vendor: 'codex' });
  expect(parseMemoryModel('codex:gpt-x')).toEqual({ vendor: 'codex', model: 'gpt-x' });
  for (const bad of ['', 'gpt', 'claude:', ':haiku', 'claude:a:b', 'fake']) expect(() => parseMemoryModel(bad)).toThrow(Error);
});

import { afterEach, expect, test } from 'vitest';
import { api, raw, startHarness, type Harness } from './harness.js';

let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

test('GET /api/models returns the catalog; other methods are 405', async () => {
  h = await startHarness();
  const r = await api(h, '/api/models');
  expect(r.status).toBe(200);
  const body = r.json as { claude: { models: { value: string }[] }; codex: unknown };
  expect(body.claude.models.map((m) => m.value)).toEqual(['fable', 'opus', 'sonnet', 'haiku']);
  expect(body.codex).toEqual({ models: [], efforts: ['low', 'medium', 'high'], source: 'fallback' });
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const x = await raw(h, method, '/api/models', { 'X-Trellis-Token': h.token });
    expect(x.status).toBe(405);
  }
});

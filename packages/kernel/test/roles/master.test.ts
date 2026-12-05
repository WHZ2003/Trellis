import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { defaultMasterVendor, masterChoiceProblem, masterSettings } from '../../src/roles/master.js';
import { setRoute } from '../../src/roles/store.js';
import type { Route } from '../../src/roles/types.js';
import { openDb, type Db } from '../../src/store/db.js';
import { FALLBACK as CATALOG } from '../helpers/catalog.js';

let db: Db;
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis-master-')); db = openDb(path.join(dir, 'x.db')); });
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('the master takes the card route on its vendor, else the task default', () => {
  const routes = [{ role: 'orchestrator', vendor: 'claude', model: 'opus', effort: 'high' }] as Route[];
  const base = { vendors: ['claude', 'codex'] as const, models: { claude: 'sonnet', codex: 'gpt-x' }, efforts: {} };
  expect(masterSettings(routes, { ...base, masterVendor: 'claude' })).toMatchObject({ vendor: 'claude', model: 'opus', effort: 'high' });
  expect(masterSettings(routes, { ...base, masterVendor: 'codex' })).toMatchObject({ vendor: 'codex', model: 'gpt-x', effort: null });
  expect(masterSettings(routes, { ...base, masterVendor: 'claude', masterModel: 'haiku', masterEffort: 'low' })).toMatchObject({ model: 'haiku', effort: 'low' });
});

test('the default master vendor is the card route vendor only when the task uses it', () => {
  setRoute(db, { role: 'orchestrator', vendor: 'codex', model: null, effort: null }, CATALOG);
  expect(defaultMasterVendor(db, ['claude', 'codex'])).toBe('codex');
  expect(defaultMasterVendor(db, ['claude'])).toBe('claude');
});

test("a master effort is judged against the card route's model when no master model is chosen", () => {
  const catalog = structuredClone(CATALOG);
  catalog.claude.models.find((m) => m.value === 'haiku')!.efforts = ['low', 'medium', 'high'];
  const routes = [{ role: 'orchestrator', vendor: 'claude', model: 'haiku', effort: null }] as Route[];
  const base = { masterVendor: 'claude' as const, vendors: ['claude'] as const, models: {}, efforts: {} };
  expect(masterChoiceProblem(catalog, routes, { ...base, masterEffort: 'max' })).toMatch(/^master effort: /);
  expect(masterChoiceProblem(catalog, routes, { ...base, masterEffort: 'high' })).toBeNull();
});

test('a master choice the catalog does not offer is named', () => {
  expect(masterChoiceProblem(CATALOG, [], { masterVendor: 'claude', masterModel: 'gpt-x', vendors: ['claude'], models: {}, efforts: {} })).toMatch(/^master model: /);
  expect(masterChoiceProblem(CATALOG, [], { masterVendor: 'claude', masterModel: 'haiku', masterEffort: 'nope', vendors: ['claude'], models: {}, efforts: {} })).toMatch(/^master effort: /);
  expect(masterChoiceProblem(CATALOG, [], { masterVendor: 'claude', masterModel: 'haiku', masterEffort: 'low', vendors: ['claude'], models: {}, efforts: {} })).toBeNull();
});

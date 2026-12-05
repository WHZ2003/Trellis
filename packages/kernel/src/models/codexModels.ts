// The models `codex app-server` offers: `model/list {limit, cursor?}` returns {data: Model[], nextCursor: string | null}
// (protocol types of codex-cli 0.172.0). Only a model's `model`, `displayName`, `hidden`, `supportedReasoningEfforts[].reasoningEffort`
// and `defaultReasoningEffort`, and `isDefault` are read. Nothing from `initialize` is kept (it names the Codex home directory).
import { tmpdir } from 'node:os';
import { AppServerClient } from '../adapters/codex/appServer.js';
import { buildCodexAppServerCommand } from '../adapters/codex/command.js';
import { kernelVersion } from '../adapters/codex/session.js';
import { startSessionProcess } from '../proc/sessionProcess.js';
import type { ModelOption, VendorModels } from '../server/apiTypes.js';

const MAX_PAGES = 10;
const PAGE_SIZE = 100;
const CLOSE_GRACE_MS = 2_000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** The unique values of `xs`, in first-seen order. */
const unique = (xs: string[]): string[] => [...new Set(xs)];

/** Pure: the catalog entry for Codex from the `model/list` responses (one per page). Throws when no model is usable. */
export function codexModelsFromPages(pages: unknown[]): VendorModels {
  const models: ModelOption[] = [];
  let defaultModel: ModelOption | undefined;
  for (const page of pages) {
    const data = isObj(page) && Array.isArray(page.data) ? page.data : [];
    for (const m of data) {
      if (!isObj(m) || m.hidden === true || !nonEmpty(m.model) || !Array.isArray(m.supportedReasoningEfforts)) continue;
      const efforts = unique(m.supportedReasoningEfforts.flatMap((e) =>
        (isObj(e) && nonEmpty(e.reasoningEffort) ? [e.reasoningEffort] : [])));
      const option: ModelOption = { value: m.model, label: nonEmpty(m.displayName) ? m.displayName : m.model, efforts,
        defaultEffort: nonEmpty(m.defaultReasoningEffort) ? m.defaultReasoningEffort : null };
      models.push(option);
      if (m.isDefault === true && !defaultModel) defaultModel = option;
    }
  }
  if (models.length === 0) throw new Error('codex app-server listed no usable model');
  const efforts = defaultModel ? defaultModel.efforts : unique(models.flatMap((m) => m.efforts));
  return { models, efforts, source: 'cli' };
}

/** Asks a short-lived `codex app-server` for its models. Any failure or timeout rejects; the process never outlives the call. */
export async function loadCodexModels(opts: { timeoutMs?: number } = {}): Promise<VendorModels> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  const left = (): number => Math.max(1, deadline - Date.now());
  let client: AppServerClient | undefined;
  const proc = startSessionProcess(buildCodexAppServerCommand({ autonomy: 'read' }, {}), {
    cwd: tmpdir(), // never the service's directory, which may be the user's repository
    onLine: (line) => { client?.handleLine(line); },
  });
  client = new AppServerClient((line) => {
    if (proc.writeLine(line)) return true;
    throw new Error('codex app-server is not running');
  }, {
    onNotification: () => undefined,
    onServerRequest: () => Promise.reject(new Error('not supported')),
  });
  const c = client;
  void proc.exited.then((e) => c.failAll(e.spawnError ?? `codex app-server exited${e.code !== null ? ` with code ${e.code}` : ''}${
    e.stderrTail ? `: ${e.stderrTail}` : ''}`));
  try {
    await c.request('initialize', { clientInfo: { name: 'trellis', title: 'Trellis', version: kernelVersion() } }, left()); // result dropped
    c.notify('initialized');
    const pages: unknown[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < MAX_PAGES; i += 1) {
      const page: unknown = await c.request('model/list', { limit: PAGE_SIZE, ...(cursor !== null ? { cursor } : {}) }, left());
      pages.push(page);
      cursor = isObj(page) && nonEmpty(page.nextCursor) ? page.nextCursor : null;
      if (cursor === null) break;
    }
    const result = codexModelsFromPages(pages);
    await proc.close(CLOSE_GRACE_MS);
    return result;
  } catch (e) {
    c.failAll('model list abandoned');
    proc.kill();
    await proc.exited;
    throw e;
  }
}

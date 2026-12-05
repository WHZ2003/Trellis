import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { catalogWith, FALLBACK } from '../helpers/catalog.js';
import { headlessHuman } from '../../src/graph/human.js';
import type { TurnInput } from '../../src/graph/nodeRunner.js';
import { runGraphTask, type GraphRunInput } from '../../src/graph/orchestrator.js';
import { applyRoleDefaults, type PlanNodeSpec, type PlanSpec } from '../../src/graph/plan.js';
import { DEFAULT_LIMITS, type GraphLimits } from '../../src/graph/scheduler.js';
import type { ToolHandlers, ToolReply } from '../../src/mcp/toolServer.js';
import { BUILTIN_ROLES, type Role } from '../../src/roles/types.js';
import { deleteRole, saveRole, setRoute } from '../../src/roles/store.js';
import { openDb, type Db } from '../../src/store/db.js';
import { listNodes } from '../../src/store/repo.js';
import { cleanupTempRepos, makeTempRepo } from '../helpers/gitRepo.js';
import { memoryToolHost, scriptedExecutor, type ScriptResult } from '../helpers/graphHarness.js';
import type { ControlReply, GraphControl } from '../../src/graph/control.js';

const T = 30_000;
let db: Db;
let repo: { dir: string; head: string };
let dataDir: string;

beforeEach(async () => {
  const r = await makeTempRepo();
  repo = { dir: r.dir, head: r.head! };
  dataDir = path.join(path.dirname(r.dir), 'data 数据');
  db = openDb(path.join(dataDir, 'trellis.db'));
});
afterEach(() => { db.close(); cleanupTempRepos(); });

const exists = (...files: string[]): string =>
  `node -e "process.exit(${files.map((f) => `require('fs').existsSync('${f}')`).join('&&')}?0:1)"`;
const spec = (key: string, over: Partial<PlanNodeSpec> = {}): PlanNodeSpec => ({
  key, title: `Title ${key}`, goal: `Goal of ${key}`, deliverables: `${key}.txt`, doneCommands: [exists(`${key}.txt`)], ...over,
});
const isPlanning = (p: string): boolean => p.startsWith('[from: kernel]\nYou are the master agent');
const isWake = (p: string): boolean => p.startsWith('[from: kernel]\nChild nodes have finished');
const writeOwnFile = async (i: TurnInput): Promise<ScriptResult> =>
  ({ writes: { [`${i.node.key}.txt`]: `${i.node.key}\n` }, finalText: `wrote ${i.node.key}.txt` });
const role = (name: string, over: Partial<Role> = {}): Role => ({ ...BUILTIN_ROLES[0]!, name, title: name, ...over });

type MasterScript = (i: TurnInput, tools: ToolHandlers, control: () => GraphControl) => Promise<ScriptResult>;

function harness(master: MasterScript, child: (i: TurnInput) => Promise<ScriptResult>,
  over: Partial<Omit<GraphRunInput, 'limits'>> & { limits?: Partial<GraphLimits> } = {}) {
  const host = memoryToolHost();
  let control: GraphControl | undefined;
  const exec = scriptedExecutor((i) => (i.node.key === 'master' ? master(i, host.handlers(), () => control!) : child(i)));
  const { limits, ...rest } = over;
  const notices: string[] = [];
  const input: GraphRunInput = {
    db, repoPath: repo.dir, dataDir, taskTitle: 'Demo task', taskText: 'Build the demo.', masterVendor: 'claude',
    vendors: ['claude', 'codex'], models: {}, efforts: {}, catalog: FALLBACK, autonomy: 'edits', review: false, exec, startTools: host.start, human: headlessHuman(),
    limits: { ...DEFAULT_LIMITS, gateFixMax: 0, checkTimeoutMs: 20_000, ...limits },
    turnTimeoutMs: 20_000, taskTimeoutMs: 60_000, signal: new AbortController().signal,
    onControl: (c) => { control = c; }, onNotice: (t) => { notices.push(t); }, ...rest,
  };
  return { exec, input, notices, childCalls: (key: string) => exec.calls.filter((c) => c.node.key === key) };
}

const submitThenFinish = (plan: PlanSpec, replies: ToolReply[]): MasterScript => async (i, tools) => {
  if (isPlanning(i.prompt)) replies.push(await tools.planSubmit(i.node.id, plan));
  else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
  return {};
};

test('a plan node with an unknown role is rejected with the list of roles', async () => {
  const replies: ToolReply[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      replies.push(await tools.planSubmit(i.node.id, { nodes: [spec('x', { role: 'ghost' })] }));
      await tools.taskFinish(i.node.id, { outcome: 'failed', summary: 'x' });
    }
    return {};
  }, writeOwnFile);
  await runGraphTask(h.input);
  expect(replies[0]!.ok).toBe(false);
  expect(replies[0]!.text).toContain('Node "x" uses role "ghost", which does not exist; use one of: general-engineer, reviewer');
}, T);

test('a node without a role gets general-engineer', async () => {
  const replies: ToolReply[] = [];
  const h = harness(submitThenFinish({ nodes: [spec('alpha')] }, replies), writeOwnFile);
  const r = await runGraphTask(h.input);
  expect(replies[0]!.ok).toBe(true);
  expect(listNodes(db, r.taskId).find((n) => n.key === 'alpha')!.role).toBe('general-engineer');
}, T);

test('applyRoleDefaults fills done commands of writing nodes that give none', () => {
  const roles = new Map([['qa', role('qa', { doneCommands: ['npm test'] })], ['general-engineer', role('general-engineer')]]);
  const plan: PlanSpec = {
    nodes: [
      spec('a', { role: 'qa', doneCommands: [] }),
      spec('b', { role: 'qa', readOnly: true, doneCommands: [] }),
      spec('c', { role: 'qa', doneCommands: ['make'] }),
      spec('d', { doneCommands: [] }),
    ],
  };
  const out = applyRoleDefaults(plan, roles);
  expect(out.nodes.map((n) => n.doneCommands)).toEqual([['npm test'], [], ['make'], []]);
  expect(plan.nodes[0]!.doneCommands).toEqual([]); // the input is not changed
});

test('the role default commands are in the plan the node is created with', async () => {
  saveRole(db, role('qa', { doneCommands: [exists('alpha.txt')] }));
  const replies: ToolReply[] = [];
  const h = harness(submitThenFinish({ nodes: [spec('alpha', { role: 'qa', doneCommands: [] })] }, replies), writeOwnFile);
  const r = await runGraphTask(h.input);
  expect(replies[0]!.ok).toBe(true);
  expect(listNodes(db, r.taskId).find((n) => n.key === 'alpha')!.doneCommands).toEqual([exists('alpha.txt')]);
}, T);

test("the route of a node's role picks its vendor and model", async () => {
  saveRole(db, role('qa'));
  setRoute(db, { role: 'qa', vendor: 'codex', model: 'gpt-x' }, catalogWith(['gpt-x']));
  const replies: ToolReply[] = [];
  const h = harness(submitThenFinish({ nodes: [spec('alpha', { role: 'qa' }), spec('beta')] }, replies), writeOwnFile);
  const r = await runGraphTask(h.input);
  const nodes = listNodes(db, r.taskId);
  expect(nodes.find((n) => n.key === 'alpha')).toMatchObject({ vendor: 'codex', model: 'gpt-x' });
  expect(nodes.find((n) => n.key === 'beta')).toMatchObject({ vendor: 'claude' });
}, T);

test('a route to a vendor this task does not use is ignored with one notice', async () => {
  saveRole(db, role('qa'));
  setRoute(db, { role: 'qa', vendor: 'codex', model: 'gpt-x' }, catalogWith(['gpt-x']));
  const replies: ToolReply[] = [];
  const h = harness(submitThenFinish({ nodes: [spec('alpha', { role: 'qa' }), spec('beta', { role: 'qa' })] }, replies), writeOwnFile,
    { vendors: ['claude'] });
  const r = await runGraphTask(h.input);
  expect(listNodes(db, r.taskId).filter((n) => n.role === 'qa').map((n) => n.vendor)).toEqual(['claude', 'claude']);
  const told = h.notices.filter((n) => n.includes('route') && n.includes('"qa"'));
  expect(told).toHaveLength(1);
  expect(told[0]).toContain('codex');
}, T);

test('a role capped at edits runs its node with edits in a full-autonomy task', async () => {
  saveRole(db, role('careful', { maxAutonomy: 'edits' }));
  const replies: ToolReply[] = [];
  const h = harness(submitThenFinish({ nodes: [spec('alpha', { role: 'careful' }), spec('beta')] }, replies), writeOwnFile,
    { autonomy: 'full' });
  await runGraphTask(h.input);
  expect(h.childCalls('alpha')[0]!.autonomy).toBe('edits');
  expect(h.childCalls('beta')[0]!.autonomy).toBe('full');
}, T);

test('a node whose role was deleted runs with general-engineer permissions and a notice', async () => {
  saveRole(db, role('careful', { maxAutonomy: 'edits' }));
  const replies: ToolReply[] = [];
  const h = harness(async (i, tools) => {
    if (isPlanning(i.prompt)) {
      replies.push(await tools.planSubmit(i.node.id, { nodes: [spec('alpha', { role: 'careful' })] }));
      deleteRole(db, 'careful'); // before the node starts: it starts after this turn
    } else if (isWake(i.prompt)) await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    return {};
  }, writeOwnFile, { autonomy: 'full' });
  const r = await runGraphTask(h.input);
  expect(h.childCalls('alpha')[0]!.autonomy).toBe('full');
  expect(listNodes(db, r.taskId).find((n) => n.key === 'alpha')!.role).toBe('careful');
  expect(h.notices).toContain('node alpha uses role "careful", which no longer exists; it runs with the general-engineer permissions');
}, T);

test('the user cannot rerun a node with a role that does not exist', async () => {
  saveRole(db, role('qa'));
  const replies: ControlReply[] = [];
  let woke = 0;
  const h = harness(async (i, tools, control) => {
    if (isPlanning(i.prompt)) await tools.planSubmit(i.node.id, { nodes: [spec('alpha')] });
    else if (isWake(i.prompt)) {
      if (++woke === 1) {
        const alpha = listNodes(db, i.node.taskId).find((n) => n.key === 'alpha')!.id;
        replies.push(await control().rerun(alpha, { role: 'ghost' }));
        replies.push(await control().rerun(alpha, { role: 'qa' }));
      } else await tools.taskFinish(i.node.id, { outcome: 'done', summary: 'ok' });
    }
    return {};
  }, writeOwnFile);
  const r = await runGraphTask(h.input);
  expect(replies[0]).toEqual({ ok: false, text: 'role "ghost" does not exist' });
  expect(replies[1]!.ok).toBe(true);
  const v2 = listNodes(db, r.taskId).find((n) => n.key === 'alpha' && n.version === 2)!;
  expect(v2.role).toBe('qa');
  expect(v2.brief).toContain('[from: kernel]\nYour role is now qa: ');
}, T);

# Plan 1：内核地基（单节点运行 + 无头命令行）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 搭好编排内核的地基：能用官方 `claude` 或 `codex` 跑一个单节点任务，把事件流统一、存进 SQLite，算出指标，并通过无头命令行 `graph-agent run --mode single-claude|single-codex` 驱动——这正是设计文档 §15.2 的"单 agent 基线"。

**Architecture:** npm workspaces 单仓库，第一个包 `packages/kernel`（TypeScript、ESM、Node ≥ 22）。每一轮对话 = 启动一次官方 CLI 进程（提示词走 stdin，用会话 id 续接），通用的进程运行器负责逐行读 JSONL、超时、取消、杀进程树；每个厂商只提供"拼命令"和"解析一行"两个函数。节点状态机在第一个任务里就按设计文档的完整状态集实现，后续计划直接复用。

**Tech Stack:** Node.js ≥ 22、TypeScript 5（strict）、Vitest、better-sqlite3、cross-spawn、tree-kill、`node:util` 的 `parseArgs`。

**Spec:** `docs/superpowers/specs/2026-12-01-graph-agent-design.md`（执行者需同时阅读）

## Global Constraints

- Node.js `>=22`；TypeScript `strict: true`；ESM（`"type": "module"`，`module: NodeNext`）。
- 必须在 Windows 11 原生和 Linux（WSL2）上都能运行；路径一律用 `node:path` / `node:os`，不写死分隔符或盘符（设计文档 §3.1）。
- 只启动官方、未修改的 `claude` / `codex` 可执行文件；**绝不读取、复制、记录凭据文件或令牌**；API key 只在启动子进程时通过环境变量传入，不写进数据库、事件、日志或指标（§1.3、§13）。
- 不往用户仓库里写本系统的文件（不写 CLAUDE.md / AGENTS.md / 数据库）；内核数据放在 `~/.graph-agent/` 下（§8.4）。
- 依赖只能是 MIT / Apache-2.0 / BSD / ISC 许可（§1.3）。
- 产品和命令名用 `graph-agent`，不含任何厂商名（§1.3）。
- 提示词一律通过 stdin 传给 CLI，绝不放进命令行参数（Windows 命令行有约 32k 字符上限）。
- 调用真实 CLI 的测试只在环境变量 `GA_LIVE=1` 时运行；默认测试不联网、不花额度。
- `full` 自主级别（跳过权限确认）只用于 WSL2 跑分；在 Windows 上使用时打印警告。

## Review Focus

1. **CLI 没装或没登录** → 节点以 `failed` 结束，错误信息能看懂（"CLI not found: claude" / CLI 自己的登录提示），不挂起、不抛堆栈。钉在 Task 3（找不到可执行文件）和 Task 4、Task 5 的 live 测试（空配置目录）。
2. **超长提示词**（任务描述 > 32k 字符）→ 完整送达 CLI。钉在 Task 3（10 万字符 stdin 测试）和 Task 4、Task 5 的命令测试（提示词不出现在 argv 里）。
3. **路径含空格和中文**（用户自己的文件夹就有中文名）→ 启动进程、工作目录、数据库文件都正常。钉在 Task 2、Task 3、Task 7。
4. **CLI 卡住或超时** → 整个进程树被杀掉（包括 CLI 派生的孙进程），节点 `failed` 并注明超时。钉在 Task 3 和 Task 6。
5. **运行中按 Ctrl+C** → 子进程全部结束，节点和任务标为 `canceled`，退出码 130。钉在 Task 6（AbortSignal）和 Task 7（退出码映射）。

---

## 文件结构

```
package.json                      # npm workspaces 根，private
tsconfig.base.json
.gitattributes                    # *.jsonl 保持 LF（夹具逐行解析）
packages/kernel/
  package.json                    # name @graph-agent/kernel，bin graph-agent
  tsconfig.json  tsconfig.build.json  vitest.config.ts
  src/
    core/types.ts                 # 所有共享类型（状态、事件、适配器接口、记录）
    core/stateMachine.ts          # 节点状态迁移表
    store/db.ts                   # 打开数据库 + 迁移
    store/repo.ts                 # 任务/节点/事件的读写
    proc/runTurn.ts               # 通用进程运行器
    adapters/claude/command.ts    # 拼 claude 命令
    adapters/claude/parse.ts      # 解析 stream-json 一行
    adapters/claude/index.ts      # claudeAdapter
    adapters/codex/command.ts
    adapters/codex/parse.ts
    adapters/codex/index.ts       # codexAdapter
    adapters/registry.ts          # getAdapter(vendor)
    run/metrics.ts                # 从事件算指标
    run/singleNode.ts             # 跑一个单节点任务
    cli/args.ts                   # 参数解析
    cli/dataDir.ts                # 项目数据目录
    cli/output.ts                 # 指标 JSON、退出码、警告
    cli/main.ts                   # 入口：run / doctor
  test/
    core/  store/  proc/  adapters/claude/  adapters/codex/  run/  cli/
    helpers/fakeAdapter.ts
    fixtures/fake-cli.mjs         # 测试用假 CLI
    fixtures/claude/*.jsonl  fixtures/codex/*.jsonl   # 真实 CLI 录下的输出
    live/claude.live.test.ts  live/codex.live.test.ts
```

---

### Task 1：仓库脚手架、共享类型、节点状态机

**Files:**
- Create: `package.json`, `tsconfig.base.json`, `.gitattributes`, `packages/kernel/package.json`, `packages/kernel/tsconfig.json`, `packages/kernel/tsconfig.build.json`, `packages/kernel/vitest.config.ts`
- Create: `packages/kernel/src/core/types.ts`, `packages/kernel/src/core/stateMachine.ts`
- Test: `packages/kernel/test/core/stateMachine.test.ts`

**Interfaces:**
- Consumes: 无
- Produces（`src/core/types.ts`，后续所有任务使用）：

```ts
export type Vendor = 'claude' | 'codex';
export type Autonomy = 'edits' | 'full';
export type RunMode = 'single-claude' | 'single-codex';

export const NODE_STATUSES = ['pending','approved','queued','running','paused','waiting_input',
  'stalled','verifying','needs_attention','done','failed','canceled'] as const;
export type NodeStatus = typeof NODE_STATUSES[number];
export type TaskStatus = 'running' | 'done' | 'failed' | 'canceled';

export type AgentEvent =
  | { kind: 'session_started'; sessionId: string; model?: string }
  | { kind: 'assistant_text'; text: string; parentToolUseId?: string }
  | { kind: 'tool_call'; id: string; name: string; input: unknown; parentToolUseId?: string }
  | { kind: 'tool_result'; toolCallId: string; isError: boolean; output: string; parentToolUseId?: string }
  | { kind: 'file_change'; path: string; op: 'create_or_overwrite' | 'edit' | 'delete' }
  | { kind: 'usage'; inputTokens: number; outputTokens: number; cachedInputTokens: number; costUsd: number | null }
  | { kind: 'notice'; level: 'warning' | 'error'; message: string }
  | { kind: 'turn_completed'; ok: boolean; resultText?: string; error?: string }
  | { kind: 'raw_unparsed'; line: string };

export interface TurnRequest { prompt: string; resumeSessionId?: string; model?: string; autonomy: Autonomy }
export interface AdapterContext { configDir?: string; extraEnv?: Record<string, string | undefined> }
export interface CommandSpec { file: string; args: string[]; env: Record<string, string | undefined>; stdin: string }
export interface AgentAdapter {
  vendor: Vendor | 'fake';
  buildCommand(req: TurnRequest, ctx: AdapterContext): CommandSpec;
  parseLine(line: string): AgentEvent[];          // 绝不抛异常
  versionCommand(): { file: string; args: string[] };
}
export interface TurnOutcome {
  ok: boolean; sessionId?: string; finalText?: string; error?: string;
  exitCode: number | null; timedOut: boolean; canceled: boolean;
}
export interface TaskRecord { id: string; title: string; description: string; repoPath: string; mode: RunMode;
  status: TaskStatus; error: string | null; createdAt: string; finishedAt: string | null }
export interface NodeRecord { id: string; taskId: string; parentId: string | null; version: number; role: string;
  vendor: Vendor | 'fake'; model: string | null; status: NodeStatus; brief: string; cwd: string;
  sessionId: string | null; error: string | null; createdAt: string; finishedAt: string | null }
export interface StoredEvent { seq: number; at: string; event: AgentEvent }
export interface NodeMetrics { durationMs: number; turns: number; inputTokens: number; outputTokens: number;
  cachedInputTokens: number; costUsd: number | null; toolCalls: number; fileChanges: number }
```

- Produces（`src/core/stateMachine.ts`）：`canTransition(from: NodeStatus, to: NodeStatus): boolean`、`assertTransition(from, to): void`（非法时抛 `IllegalTransitionError`）、`isTerminal(s: NodeStatus): boolean`、`class IllegalTransitionError extends Error`。

迁移表（来自设计文档 §6.2，按此实现，不要增减）：

| from | 允许的 to |
|---|---|
| pending | approved, canceled, needs_attention |
| approved | queued, canceled, needs_attention |
| queued | running, canceled, needs_attention |
| running | paused, waiting_input, stalled, verifying, failed, canceled, needs_attention |
| paused | running, canceled, needs_attention |
| waiting_input | running, canceled, needs_attention |
| stalled | running, failed, canceled, needs_attention |
| verifying | done, running, failed, canceled, needs_attention |
| needs_attention | running, failed, canceled |
| done / failed / canceled | （终态，无） |

- [ ] **Step 1：建脚手架**

根 `package.json`：`private: true`、`workspaces: ["packages/*"]`、`engines.node: ">=22"`、脚本 `build` / `test` / `typecheck` 分别转发给 `-w @graph-agent/kernel`。`packages/kernel/package.json`：`type: module`、`bin: { "graph-agent": "dist/cli/main.js" }`、脚本 `build: tsc -p tsconfig.build.json`、`test: vitest run`、`typecheck: tsc --noEmit`。开发依赖：`typescript`、`vitest`、`@types/node`、`@types/better-sqlite3`、`@types/cross-spawn`；运行依赖：`better-sqlite3`、`cross-spawn`、`tree-kill`。`vitest.config.ts`：只有当 `process.env.GA_LIVE === '1'` 时才包含 `test/live/**`，否则排除。`.gitattributes`：`*.jsonl text eol=lf`。运行 `npm install`。

- [ ] **Step 2：写失败的测试** `test/core/stateMachine.test.ts`

```ts
test('happy path pending→approved→queued→running→verifying→done', () => {
  const path: NodeStatus[] = ['pending','approved','queued','running','verifying','done'];
  for (let i = 0; i < path.length - 1; i++) expect(() => assertTransition(path[i], path[i+1])).not.toThrow();
});
test('gate failure loops verifying→running', () => expect(canTransition('verifying','running')).toBe(true));
test('terminal states cannot move', () => {
  for (const s of ['done','failed','canceled'] as const) {
    expect(isTerminal(s)).toBe(true);
    expect(() => assertTransition(s, 'running')).toThrow(IllegalTransitionError);
  }
});
test('every non-terminal status can go to needs_attention and canceled', () => {
  for (const s of NODE_STATUSES.filter(s => !isTerminal(s) && s !== 'needs_attention')) {
    expect(canTransition(s, 'needs_attention')).toBe(true);
    expect(canTransition(s, 'canceled')).toBe(true);
  }
});
test('cannot skip approval', () => expect(canTransition('pending','running')).toBe(false));
test('done only via verifying', () => expect(canTransition('running','done')).toBe(false));
```

- [ ] **Step 3：运行确认失败**

Run: `npm test -w @graph-agent/kernel -- test/core`
Expected: FAIL（模块不存在）

- [ ] **Step 4：实现 `types.ts` 和 `stateMachine.ts`**（迁移表写成 `Record<NodeStatus, readonly NodeStatus[]>` 常量）

- [ ] **Step 5：运行测试和类型检查**

Run: `npm test -w @graph-agent/kernel -- test/core` 和 `npm run typecheck`
Expected: 6 个测试 PASS；类型检查无错误

- [ ] **Step 6：提交**

```bash
git add package.json package-lock.json tsconfig.base.json .gitattributes packages/kernel
git commit -m "feat(kernel): scaffold workspace, shared types, node state machine"
```

---

### Task 2：SQLite 存储

**Files:**
- Create: `packages/kernel/src/store/db.ts`, `packages/kernel/src/store/repo.ts`
- Test: `packages/kernel/test/store/repo.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `TaskRecord`、`NodeRecord`、`StoredEvent`、`AgentEvent`、`NodeStatus`、`TaskStatus`、`RunMode`、`Vendor`、`assertTransition`、`isTerminal`
- Produces：

```ts
// db.ts
export type Db = import('better-sqlite3').Database;
export function openDb(file: string): Db;   // 自动建父目录；开 WAL、foreign_keys；按 PRAGMA user_version 迁移，可重复调用
// repo.ts
export function createTask(db: Db, input: { title: string; description: string; repoPath: string; mode: RunMode }): TaskRecord; // status 'running'
export function setTaskStatus(db: Db, taskId: string, status: TaskStatus, error?: string): void; // 终态时写 finishedAt
export function getTask(db: Db, id: string): TaskRecord | undefined;
export function createNode(db: Db, input: { taskId: string; parentId: string | null; role: string;
  vendor: Vendor | 'fake'; model: string | null; brief: string; cwd: string }): NodeRecord; // status 'pending', version 1
export function getNode(db: Db, id: string): NodeRecord | undefined;
export function transitionNode(db: Db, nodeId: string, to: NodeStatus, opts?: { error?: string }): NodeRecord;
export function setNodeSession(db: Db, nodeId: string, sessionId: string): void;
export function appendEvent(db: Db, nodeId: string, event: AgentEvent): number; // 返回 seq，每个节点从 1 递增
export function listEvents(db: Db, nodeId: string): StoredEvent[];
```

表：`tasks`、`nodes`（外键到 tasks）、`events`（`node_id`、`seq`、`at`、`kind`、`payload_json`，`UNIQUE(node_id, seq)`）。id 用 `crypto.randomUUID()`，时间用 ISO 字符串。`transitionNode` 在一个事务里读当前状态、调用 `assertTransition`、更新；进入终态时写 `finished_at`。

- [ ] **Step 1：写失败的测试** `test/store/repo.test.ts`（每个测试在 `os.tmpdir()` 下新建 `测试 目录 <随机>` 目录放数据库）

```ts
test('opens db in a directory whose name has spaces and Chinese', () => {
  const db = openDb(path.join(tmp, '测试 目录', 'ga.db'));
  expect(fs.existsSync(path.join(tmp, '测试 目录', 'ga.db'))).toBe(true);
});
test('openDb is idempotent on the same file', () => { openDb(f).close(); expect(() => openDb(f)).not.toThrow(); });
test('task and node round-trip with Chinese text', () => {
  const t = createTask(db, { title: '登录功能', description: '给 todo 应用加登录', repoPath: 'D:/仓库', mode: 'single-claude' });
  const n = createNode(db, { taskId: t.id, parentId: null, role: 'general-engineer', vendor: 'claude', model: null, brief: '实现登录页', cwd: 'D:/仓库' });
  expect(getTask(db, t.id)?.title).toBe('登录功能');
  expect(getNode(db, n.id)).toMatchObject({ status: 'pending', version: 1, brief: '实现登录页' });
});
test('transitionNode applies legal transitions and sets finishedAt on terminal', () => {
  for (const s of ['approved','queued','running','failed'] as const) transitionNode(db, n.id, s, s === 'failed' ? { error: 'boom' } : undefined);
  expect(getNode(db, n.id)).toMatchObject({ status: 'failed', error: 'boom' });
  expect(getNode(db, n.id)?.finishedAt).not.toBeNull();
});
test('transitionNode rejects illegal transition and leaves row unchanged', () => {
  expect(() => transitionNode(db, n.id, 'running')).toThrow(IllegalTransitionError); // from pending
  expect(getNode(db, n.id)?.status).toBe('pending');
});
test('appendEvent assigns per-node seq starting at 1', () => {
  expect(appendEvent(db, n.id, { kind: 'assistant_text', text: 'a' })).toBe(1);
  expect(appendEvent(db, n.id, { kind: 'assistant_text', text: 'b' })).toBe(2);
  expect(appendEvent(db, other.id, { kind: 'assistant_text', text: 'c' })).toBe(1);
  expect(listEvents(db, n.id).map(e => e.event)).toEqual([{ kind: 'assistant_text', text: 'a' }, { kind: 'assistant_text', text: 'b' }]);
});
```

- [ ] **Step 2：运行确认失败**

Run: `npm test -w @graph-agent/kernel -- test/store`
Expected: FAIL

- [ ] **Step 3：实现 `db.ts` 和 `repo.ts`**

- [ ] **Step 4：运行确认通过**

Run: `npm test -w @graph-agent/kernel -- test/store`
Expected: 6 个测试 PASS

- [ ] **Step 5：提交**

```bash
git add packages/kernel/src/store packages/kernel/test/store
git commit -m "feat(kernel): sqlite store for tasks, nodes and events"
```

---

### Task 3：通用进程运行器 `runTurn`

**Files:**
- Create: `packages/kernel/src/proc/runTurn.ts`, `packages/kernel/test/fixtures/fake-cli.mjs`
- Test: `packages/kernel/test/proc/runTurn.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `CommandSpec`、`AgentEvent`、`TurnOutcome`
- Produces：

```ts
export function runTurn(spec: CommandSpec, parseLine: (line: string) => AgentEvent[], opts: {
  cwd: string; timeoutMs: number; signal?: AbortSignal; onEvent: (e: AgentEvent) => void;
}): Promise<TurnOutcome>;
```

行为（逐条都有测试）：
- 用 `cross-spawn` 启动（`windowsHide: true`，`shell: false`），环境变量 = `process.env` 合并 `spec.env`（值为 `undefined` 的键表示删除）；把 `spec.stdin` 写入后关闭 stdin。
- stdout 按行切分（兼容 `\r\n` 和跨数据块的半行），跳过空行；每行交给 `parseLine`，`parseLine` 抛异常时改为发出 `{ kind: 'raw_unparsed', line }` 并继续。
- 保留 stderr 最后 8 KB。
- 超时或 `signal` 中止时用 `tree-kill` 杀整个进程树（`SIGKILL`），分别置 `timedOut` / `canceled`。
- 启动失败且错误码是 `ENOENT` 时，返回 `ok: false, error: 'CLI not found: <spec.file>'`。
- `sessionId` 取最后一个 `session_started`；`finalText` 取最后一个 `turn_completed.resultText`，没有则取最后一个 `assistant_text`。
- `ok = exitCode === 0 && 最后一个 turn_completed.ok === true && !timedOut && !canceled`。不 ok 时 `error` 依次取：超时说明 `timed out after <ms>ms` / `canceled` / `turn_completed.error` / stderr 尾部 / `exited with code <n>`。

假 CLI `test/fixtures/fake-cli.mjs`（用 `process.execPath` 运行）由环境变量控制：

| 变量 | 作用 |
|---|---|
| `FAKE_LINES` | JSONL 文件路径，逐行输出到 stdout |
| `FAKE_CRLF=1` | 用 `\r\n` 换行，并把每行拆成 3 字节一块分多次写出 |
| `FAKE_ECHO_STDIN_LEN=1` | 读完 stdin 后输出 `{"type":"stdin_len","n":<字符数>}` |
| `FAKE_SLEEP_MS` | 输出完后等待的毫秒数 |
| `FAKE_SPAWN_CHILD` | 派生一个睡眠 60 秒的孙进程，并把它的 pid 写进这个文件 |
| `FAKE_STDERR` | 写到 stderr 的文本 |
| `FAKE_EXIT_CODE` | 退出码（默认 0） |

测试里用的解析函数：`{"type":"text","text":X}` → `assistant_text`；`{"type":"done","ok":B,"session":S}` → `session_started` + `turn_completed`；`{"type":"stdin_len","n":N}` → `assistant_text`，内容为 `String(N)`；内容为 `garbage` 的行抛异常。

- [ ] **Step 1：写失败的测试** `test/proc/runTurn.test.ts`

```ts
test('streams events in order, handling CRLF and split chunks', async () => {
  // FAKE_LINES: text "一", text "two", done ok session "s1"; FAKE_CRLF=1
  expect(events.map(e => e.kind)).toEqual(['assistant_text','assistant_text','session_started','turn_completed']);
  expect(out).toMatchObject({ ok: true, sessionId: 's1', finalText: 'two', exitCode: 0 });
});
test('a throwing parse becomes raw_unparsed and the run continues', async () => {
  // FAKE_LINES: garbage, text "after", done ok
  expect(events[0]).toEqual({ kind: 'raw_unparsed', line: 'garbage' });
  expect(out.ok).toBe(true);
});
test('delivers a 100k-character prompt via stdin intact', async () => {
  // spec.stdin = 'x'.repeat(100_000); FAKE_ECHO_STDIN_LEN=1
  expect(events).toContainEqual({ kind: 'assistant_text', text: '100000' });
});
test('missing executable reports CLI not found', async () => {
  const out = await runTurn({ file: 'definitely-not-a-real-cli-ga', args: [], env: {}, stdin: '' }, parse, opts);
  expect(out).toMatchObject({ ok: false, error: 'CLI not found: definitely-not-a-real-cli-ga' });
});
test('timeout kills the whole process tree', async () => {
  // FAKE_SPAWN_CHILD=<pidfile>, FAKE_SLEEP_MS=60000, timeoutMs 1500
  expect(out).toMatchObject({ ok: false, timedOut: true });
  await waitFor(() => !isAlive(readPid(pidfile)), 5000);   // 孙进程也被杀掉
});
test('abort signal cancels the run', async () => {
  // FAKE_SLEEP_MS=60000; abort after 300ms
  expect(out).toMatchObject({ ok: false, canceled: true, error: 'canceled' });
});
test('non-zero exit reports stderr tail', async () => {
  // FAKE_STDERR=boom, FAKE_EXIT_CODE=3
  expect(out.ok).toBe(false); expect(out.exitCode).toBe(3); expect(out.error).toContain('boom');
});
test('works when cwd has spaces and Chinese characters', async () => {
  // cwd = path.join(tmp, '带 空格 的 目录')
  expect(out.ok).toBe(true);
});
```

- [ ] **Step 2：运行确认失败**

Run: `npm test -w @graph-agent/kernel -- test/proc`
Expected: FAIL

- [ ] **Step 3：实现 `fake-cli.mjs` 和 `runTurn.ts`**

- [ ] **Step 4：运行确认通过**（Windows 上运行一次；如果手边有 WSL2，再在 WSL2 里运行一次）

Run: `npm test -w @graph-agent/kernel -- test/proc`
Expected: 8 个测试 PASS

- [ ] **Step 5：提交**

```bash
git add packages/kernel/src/proc packages/kernel/test/proc packages/kernel/test/fixtures/fake-cli.mjs
git commit -m "feat(kernel): process runner with JSONL streaming, timeout, cancel and tree kill"
```

---

### Task 4：Claude Code 适配器

**Files:**
- Create: `packages/kernel/src/adapters/claude/command.ts`, `parse.ts`, `index.ts`
- Create: `packages/kernel/test/fixtures/claude/tool-run.jsonl`（真实 CLI 录制）
- Test: `packages/kernel/test/adapters/claude/command.test.ts`, `packages/kernel/test/adapters/claude/parse.test.ts`, `packages/kernel/test/live/claude.live.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `AgentAdapter`、`TurnRequest`、`AdapterContext`、`CommandSpec`、`AgentEvent`；Task 3 的 `runTurn`（只在 live 测试里用）
- Produces：`buildClaudeCommand(req: TurnRequest, ctx: AdapterContext): CommandSpec`、`parseClaudeLine(line: string): AgentEvent[]`、`export const claudeAdapter: AgentAdapter`（`vendor: 'claude'`，`versionCommand()` 返回 `{ file: 'claude', args: ['--version'] }`）

计划中的命令（Step 1 核实后以实际为准）：

- 参数：`['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-mode', <edits→'acceptEdits' | full→'bypassPermissions'>]`，有 `resumeSessionId` 时追加 `['--resume', id]`，有 `model` 时追加 `['--model', m]`。
- stdin：一行 `{"type":"user","message":{"role":"user","content":[{"type":"text","text":<prompt>}]}}` 加 `\n`。
- 环境变量：有 `ctx.configDir` 时设 `CLAUDE_CONFIG_DIR`，否则**不设**（继承用户默认配置，设计文档 §13）；合并 `ctx.extraEnv`。

解析映射（以录到的夹具为准）：

| 输入行 | 输出事件 |
|---|---|
| `type: system, subtype: init` | `session_started { sessionId: session_id, model }` |
| `type: assistant`，content 里的 `text` 块 | `assistant_text`（带 `parent_tool_use_id`） |
| `type: assistant`，content 里的 `tool_use` 块 | `tool_call { id, name, input }`；`name` 是 `Write` 时另发 `file_change { op: 'create_or_overwrite', path: input.file_path }`，`Edit` / `MultiEdit` / `NotebookEdit` 时发 `op: 'edit'` |
| `type: user`，content 里的 `tool_result` 块 | `tool_result { toolCallId: tool_use_id, isError: is_error ?? false, output: 内容拼成的字符串 }` |
| `type: result` | `usage { inputTokens, outputTokens, cachedInputTokens: cache_read_input_tokens ?? 0, costUsd: total_cost_usd ?? null }` + `turn_completed { ok: subtype === 'success' && !is_error, resultText: result, error: 失败时为 subtype 或 result }` |
| 非 JSON 或未知 `type` | `raw_unparsed` |

（只有 `result` 行产生 `usage`，避免和 assistant 消息里的用量重复计数。）

- [ ] **Step 1：核实命令并录制夹具**

在临时目录（不在本仓库内）里 `git init`，写好 `input.jsonl`，内容为一条用户消息："Create a file named hello.txt containing the word hi, then reply with exactly DONE."。然后运行：

```
claude -p --input-format stream-json --output-format stream-json --verbose --permission-mode acceptEdits < input.jsonl > tool-run.jsonl
```

Expected：`tool-run.jsonl` 里依次有 `system/init`、带 `tool_use`（`Write`）的 `assistant`、带 `tool_result` 的 `user`、`subtype: success` 的 `result`；进程退出码为 0。如果参数被拒（例如不再需要 `--verbose`，或 stdin 关闭后进程不退出），先用 `claude --help` 找到能用的组合，然后同步改上面的参数和 Step 2 的断言，并在 `command.ts` 顶部注释里写明核实日期和 CLI 版本。把文件里的用户主目录路径替换成 `<HOME>`，再拷到 `test/fixtures/claude/tool-run.jsonl`。

- [ ] **Step 2：写失败的测试**

`command.test.ts`：

```ts
test('edits autonomy: stream-json in/out, prompt only on stdin', () => {
  const spec = buildClaudeCommand({ prompt: '实现登录页', autonomy: 'edits' }, {});
  expect(spec.file).toBe('claude');
  expect(spec.args).toEqual(['-p','--input-format','stream-json','--output-format','stream-json','--verbose','--permission-mode','acceptEdits']);
  expect(spec.args.join(' ')).not.toContain('实现登录页');
  expect(JSON.parse(spec.stdin.trimEnd())).toEqual({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '实现登录页' }] } });
});
test('resume, model and full autonomy', () => {
  const spec = buildClaudeCommand({ prompt: 'p', autonomy: 'full', resumeSessionId: 's1', model: 'm1' }, {});
  expect(spec.args).toEqual(expect.arrayContaining(['--permission-mode','bypassPermissions','--resume','s1','--model','m1']));
});
test('configDir sets CLAUDE_CONFIG_DIR, otherwise inherits', () => {
  expect(buildClaudeCommand({ prompt: 'p', autonomy: 'edits' }, { configDir: 'C:/acc/b' }).env.CLAUDE_CONFIG_DIR).toBe('C:/acc/b');
  expect('CLAUDE_CONFIG_DIR' in buildClaudeCommand({ prompt: 'p', autonomy: 'edits' }, {}).env).toBe(false);
});
test('extraEnv is merged into env', () => {
  expect(buildClaudeCommand({ prompt: 'p', autonomy: 'edits' }, { extraEnv: { ANTHROPIC_API_KEY: 'k' } }).env.ANTHROPIC_API_KEY).toBe('k');
});
```

`parse.test.ts`（读取夹具，把每一行的解析结果拼起来）：

```ts
test('fixture starts with a session and ends with a successful turn', () => {
  expect(events[0]).toMatchObject({ kind: 'session_started' });
  expect((events[0] as any).sessionId).toMatch(/\S+/);
  expect(events.at(-1)).toMatchObject({ kind: 'turn_completed', ok: true });
});
test('fixture contains Write tool call, file change and its result', () => {
  const call = events.find(e => e.kind === 'tool_call' && e.name === 'Write') as any;
  expect(call).toBeDefined();
  expect(events).toContainEqual(expect.objectContaining({ kind: 'file_change', op: 'create_or_overwrite', path: expect.stringMatching(/hello\.txt$/) }));
  expect(events).toContainEqual(expect.objectContaining({ kind: 'tool_result', toolCallId: call.id }));
});
test('exactly one usage event with cost', () => {
  const u = events.filter(e => e.kind === 'usage');
  expect(u).toHaveLength(1); expect((u[0] as any).outputTokens).toBeGreaterThan(0); expect(typeof (u[0] as any).costUsd).toBe('number');
});
test('error result maps to failed turn', () => {
  expect(parseClaudeLine(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, usage: {} })).at(-1))
    .toMatchObject({ kind: 'turn_completed', ok: false, error: expect.stringContaining('error_during_execution') });
});
test('subagent messages keep parent_tool_use_id', () => {
  const line = JSON.stringify({ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { content: [{ type: 'text', text: 'hi' }] } });
  expect(parseClaudeLine(line)).toEqual([{ kind: 'assistant_text', text: 'hi', parentToolUseId: 'toolu_1' }]);
});
test('never throws on junk', () => {
  expect(parseClaudeLine('not json')).toEqual([{ kind: 'raw_unparsed', line: 'not json' }]);
  expect(parseClaudeLine('{}')).toEqual([{ kind: 'raw_unparsed', line: '{}' }]);
});
```

- [ ] **Step 3：运行确认失败**

Run: `npm test -w @graph-agent/kernel -- test/adapters/claude`
Expected: FAIL

- [ ] **Step 4：实现 `command.ts`、`parse.ts`、`index.ts`**

- [ ] **Step 5：运行确认通过**

Run: `npm test -w @graph-agent/kernel -- test/adapters/claude`
Expected: 10 个测试 PASS

- [ ] **Step 6：写 live 测试** `test/live/claude.live.test.ts`（每个测试超时 120 秒，`cwd` 为新建的临时 git 目录）

```ts
test('replies PONG, then resume remembers it', async () => {
  const a = await runTurn(claudeAdapter.buildCommand({ prompt: 'Reply with exactly: PONG', autonomy: 'edits' }, {}), claudeAdapter.parseLine, opts);
  expect(a.ok).toBe(true); expect(a.finalText).toContain('PONG'); expect(a.sessionId).toBeTruthy();
  const b = await runTurn(claudeAdapter.buildCommand({ prompt: 'What exact word did you just reply? One word.', autonomy: 'edits', resumeSessionId: a.sessionId }, {}), claudeAdapter.parseLine, opts);
  expect(b.ok).toBe(true); expect(b.finalText).toContain('PONG');
});
test('not logged in fails fast instead of hanging', async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-noauth-'));
  const out = await runTurn(claudeAdapter.buildCommand({ prompt: 'hi', autonomy: 'edits' }, { configDir: empty, extraEnv: { ANTHROPIC_API_KEY: undefined } }), claudeAdapter.parseLine, { ...opts, timeoutMs: 60_000 });
  expect(out.ok).toBe(false); expect(out.timedOut).toBe(false); expect(out.error).toBeTruthy();
});
```

- [ ] **Step 7：运行 live 测试**

Run（PowerShell）：`$env:GA_LIVE='1'; npm test -w @graph-agent/kernel -- test/live/claude.live.test.ts`
Expected: 2 个测试 PASS。第二个测试会用空配置目录启动，不会动到用户的登录。

- [ ] **Step 8：提交**

```bash
git add packages/kernel/src/adapters/claude packages/kernel/test/adapters/claude packages/kernel/test/fixtures/claude packages/kernel/test/live/claude.live.test.ts
git commit -m "feat(kernel): Claude Code adapter (stream-json, resume, permission modes)"
```

---

### Task 5：Codex 适配器（`codex exec --json`）

本计划先用 `exec --json` 后备方案（设计文档 §12.3），因为第一版的无头单节点运行用不到插话和中断；app-server 适配器放在 Plan 3，那时节点面板才需要这些能力。

**Files:**
- Create: `packages/kernel/src/adapters/codex/command.ts`, `parse.ts`, `index.ts`
- Create: `packages/kernel/test/fixtures/codex/tool-run.jsonl`（真实 CLI 录制）
- Test: `packages/kernel/test/adapters/codex/command.test.ts`, `packages/kernel/test/adapters/codex/parse.test.ts`, `packages/kernel/test/live/codex.live.test.ts`

**Interfaces:**
- Consumes: 同 Task 4
- Produces：`buildCodexCommand(req, ctx): CommandSpec`、`parseCodexLine(line): AgentEvent[]`、`export const codexAdapter: AgentAdapter`（`vendor: 'codex'`，`versionCommand()` 返回 `{ file: 'codex', args: ['--version'] }`）

计划中的命令（Step 1 核实后以实际为准）：

- 新会话：`['exec', '--json', ...自主级别参数, ...(model ? ['-m', model] : []), '-']`
- 续接：`['exec', 'resume', <id>, '--json', ...自主级别参数, ...(model ? ['-m', model] : []), '-']`
- 自主级别参数：`edits` → `['--sandbox', 'workspace-write']`；`full` → `['--dangerously-bypass-approvals-and-sandbox']`
- stdin：提示词原文（`-` 表示从 stdin 读取）
- 环境变量：有 `ctx.configDir` 时设 `CODEX_HOME`，否则不设；合并 `ctx.extraEnv`

解析映射（以录到的夹具为准）：

| 输入行 | 输出事件 |
|---|---|
| `thread.started` | `session_started { sessionId: thread_id }` |
| `item.completed`，`item.type: agent_message` | `assistant_text { text }` |
| `item.started`，`command_execution` | `tool_call { id: item.id, name: 'shell', input: { command } }` |
| `item.completed`，`command_execution` | `tool_result { toolCallId: item.id, isError: exit_code !== 0, output: aggregated_output ?? '' }` |
| `item.completed`，`file_change` | 每个改动一条 `file_change`，`kind` 映射：`add` → `create_or_overwrite`，`update` → `edit`，`delete` → `delete` |
| `item.started` / `item.completed`，`mcp_tool_call` | `tool_call { name: 'mcp:<server>/<tool>' }` / `tool_result` |
| `reasoning`、`todo_list`、`web_search` 等其他 item | `[]`（忽略） |
| `turn.completed` | `usage { inputTokens: input_tokens, outputTokens: output_tokens, cachedInputTokens: cached_input_tokens ?? 0, costUsd: null }` + `turn_completed { ok: true }` |
| `turn.failed` | `turn_completed { ok: false, error: error.message }` |
| 顶层 `error` | `notice { level: 'error', message }`（不一定致命，不结束回合） |
| 非 JSON 或未知类型 | `raw_unparsed` |

- [ ] **Step 1：核实命令并录制夹具**

先运行 `codex exec --help` 和 `codex exec resume --help`，确认 `--json`、`--sandbox`、`-m`、用 `-` 从 stdin 读取提示词、以及 resume 的写法。在临时 git 目录里运行：

```
echo "Create a file named hello.txt containing the word hi, then run 'cat hello.txt' (or 'type hello.txt' on Windows), then reply with exactly DONE." | codex exec --json --sandbox workspace-write - > tool-run.jsonl
```

Expected：依次出现 `thread.started`、一个 `file_change` 项、一个 `command_execution` 项、一个 `agent_message` 项、`turn.completed`；退出码为 0。凡是参数或事件名与上面不同的，同步改映射表、Step 2 的断言，以及 `command.ts` 顶部注释（写明核实日期和 CLI 版本）。把用户主目录路径替换成 `<HOME>`，再拷到 `test/fixtures/codex/tool-run.jsonl`。

- [ ] **Step 2：写失败的测试**

`command.test.ts`：

```ts
test('new session: exec --json, workspace-write, prompt on stdin', () => {
  const spec = buildCodexCommand({ prompt: '实现登录页', autonomy: 'edits' }, {});
  expect(spec.file).toBe('codex');
  expect(spec.args).toEqual(['exec','--json','--sandbox','workspace-write','-']);
  expect(spec.stdin).toBe('实现登录页');
});
test('resume and model', () => {
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'edits', resumeSessionId: 't1', model: 'm1' }, {}).args)
    .toEqual(['exec','resume','t1','--json','--sandbox','workspace-write','-m','m1','-']);
});
test('full autonomy bypasses sandbox', () => {
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'full' }, {}).args).toContain('--dangerously-bypass-approvals-and-sandbox');
});
test('configDir sets CODEX_HOME, otherwise inherits', () => {
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'edits' }, { configDir: '/acc/b' }).env.CODEX_HOME).toBe('/acc/b');
  expect('CODEX_HOME' in buildCodexCommand({ prompt: 'p', autonomy: 'edits' }, {}).env).toBe(false);
});
```

`parse.test.ts`：

```ts
test('fixture: session, file change, shell call+result, message, successful turn with usage', () => {
  expect(events[0]).toMatchObject({ kind: 'session_started', sessionId: expect.stringMatching(/\S+/) });
  expect(events).toContainEqual(expect.objectContaining({ kind: 'file_change', path: expect.stringMatching(/hello\.txt$/) }));
  const call = events.find(e => e.kind === 'tool_call' && e.name === 'shell') as any;
  expect(events).toContainEqual(expect.objectContaining({ kind: 'tool_result', toolCallId: call.id, isError: false }));
  expect(events).toContainEqual(expect.objectContaining({ kind: 'usage', costUsd: null }));
  expect(events.at(-1)).toMatchObject({ kind: 'turn_completed', ok: true });
});
test('turn.failed maps to failed turn', () => {
  expect(parseCodexLine(JSON.stringify({ type: 'turn.failed', error: { message: 'rate limited' } })))
    .toEqual([{ kind: 'turn_completed', ok: false, error: 'rate limited' }]);
});
test('top-level error is a notice, not the end of the turn', () => {
  expect(parseCodexLine(JSON.stringify({ type: 'error', message: 'reconnecting' })))
    .toEqual([{ kind: 'notice', level: 'error', message: 'reconnecting' }]);
});
test('file_change kinds map to ops', () => {
  const line = JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'file_change', changes: [{ path: 'a', kind: 'add' }, { path: 'b', kind: 'update' }, { path: 'c', kind: 'delete' }] } });
  expect(parseCodexLine(line).map((e: any) => e.op)).toEqual(['create_or_overwrite','edit','delete']);
});
test('never throws on junk', () => {
  expect(parseCodexLine('not json')).toEqual([{ kind: 'raw_unparsed', line: 'not json' }]);
});
```

- [ ] **Step 3：运行确认失败**

Run: `npm test -w @graph-agent/kernel -- test/adapters/codex`
Expected: FAIL

- [ ] **Step 4：实现 `command.ts`、`parse.ts`、`index.ts`**

- [ ] **Step 5：运行确认通过**

Run: `npm test -w @graph-agent/kernel -- test/adapters/codex`
Expected: 9 个测试 PASS

- [ ] **Step 6：写 live 测试** `test/live/codex.live.test.ts`

和 Task 4 的两个 live 测试相同，换成 `codexAdapter`；未登录测试用空的 `CODEX_HOME`，并设 `extraEnv: { OPENAI_API_KEY: undefined, CODEX_API_KEY: undefined }`。

- [ ] **Step 7：运行 live 测试**

Run（PowerShell）：`$env:GA_LIVE='1'; npm test -w @graph-agent/kernel -- test/live/codex.live.test.ts`
Expected: 2 个测试 PASS

- [ ] **Step 8：提交**

```bash
git add packages/kernel/src/adapters/codex packages/kernel/test/adapters/codex packages/kernel/test/fixtures/codex packages/kernel/test/live/codex.live.test.ts
git commit -m "feat(kernel): Codex adapter (exec --json, resume, sandbox levels)"
```

---

### Task 6：单节点运行与指标

**Files:**
- Create: `packages/kernel/src/run/metrics.ts`, `packages/kernel/src/run/singleNode.ts`, `packages/kernel/src/adapters/registry.ts`, `packages/kernel/test/helpers/fakeAdapter.ts`
- Test: `packages/kernel/test/run/metrics.test.ts`, `packages/kernel/test/run/singleNode.test.ts`

**Interfaces:**
- Consumes: Task 2 的存储函数；Task 3 的 `runTurn`；Task 4、Task 5 的适配器
- Produces：

```ts
// metrics.ts
export function computeNodeMetrics(events: AgentEvent[], startedAtMs: number, endedAtMs: number): NodeMetrics;
// 按 usage 事件求和；没有任何事件带 costUsd 时 costUsd 为 null；turns = turn_completed 的条数
// registry.ts
export function getAdapter(vendor: Vendor): AgentAdapter;
// singleNode.ts
export interface SingleRunInput {
  db: Db; adapter: AgentAdapter; repoPath: string; taskTitle: string; taskText: string; mode: RunMode;
  model?: string; autonomy: Autonomy; configDir?: string; extraEnv?: Record<string, string | undefined>;
  timeoutMs: number; signal?: AbortSignal; onEvent?: (e: AgentEvent) => void;
}
export interface SingleRunResult { taskId: string; nodeId: string; status: 'done' | 'failed' | 'canceled';
  metrics: NodeMetrics; finalText?: string; error?: string }
export function runSingleNode(input: SingleRunInput): Promise<SingleRunResult>;
// test/helpers/fakeAdapter.ts
export function makeFakeAdapter(env: Record<string, string>): AgentAdapter; // 用 process.execPath 运行 fake-cli.mjs，parseLine 同 Task 3 的测试解析函数
```

`runSingleNode` 的流程：
1. `createTask`；`createNode`，其中 `role: 'general-engineer'`（设计文档 §11 的内置角色），`brief = taskText`，`cwd = repoPath`，`model = model ?? null`。
2. 节点依次迁移 `pending → approved → queued → running`。单节点运行没有计划审批，所以自动批准，和设计文档 §15.1 无头模式一致。
3. 调用 `runTurn`。每个事件先 `appendEvent`，再转发给 `onEvent`；收到 `session_started` 时 `setNodeSession`。
4. 结果：`ok` 时依次迁移 `verifying → done`（本计划的完成闸门为空操作，真正的闸门在 Plan 2）；`canceled` 时迁移到 `canceled`；其余情况迁移到 `failed`，并写入 `error`。任务状态与节点一致。
5. 指标用 `listEvents` 取回的事件计算，耗时为调用 `runTurn` 前后的时间差。

- [ ] **Step 1：写失败的测试**

`metrics.test.ts`：

```ts
test('sums usage across turns and counts tools and file changes', () => {
  const ev: AgentEvent[] = [
    { kind: 'tool_call', id: '1', name: 'Write', input: {} }, { kind: 'file_change', path: 'a', op: 'edit' },
    { kind: 'usage', inputTokens: 10, outputTokens: 5, cachedInputTokens: 2, costUsd: 0.5 },
    { kind: 'turn_completed', ok: true },
    { kind: 'usage', inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd: 0.25 },
    { kind: 'turn_completed', ok: true }];
  expect(computeNodeMetrics(ev, 1000, 4000)).toEqual({ durationMs: 3000, turns: 2, inputTokens: 11, outputTokens: 6,
    cachedInputTokens: 2, costUsd: 0.75, toolCalls: 1, fileChanges: 1 });
});
test('costUsd is null when no usage carries cost', () => {
  expect(computeNodeMetrics([{ kind: 'usage', inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd: null }], 0, 1).costUsd).toBeNull();
});
```

`singleNode.test.ts`（用 `makeFakeAdapter`，数据库放在临时目录里；`okLines` 是一个夹具文件，内容为 text "一"、text "two"、done ok session "s1"，解析后正好 4 个事件）：

```ts
test('successful run ends done, stores events and session', async () => {
  const r = await runSingleNode({ ...base, adapter: makeFakeAdapter({ FAKE_LINES: okLines }) });
  expect(r.status).toBe('done');
  expect(getNode(db, r.nodeId)).toMatchObject({ status: 'done', sessionId: 's1', role: 'general-engineer' });
  expect(getTask(db, r.taskId)?.status).toBe('done');
  expect(listEvents(db, r.nodeId).map(e => e.seq)).toEqual([1, 2, 3, 4]);
});
test('non-zero exit ends failed with stderr in error', async () => {
  const r = await runSingleNode({ ...base, adapter: makeFakeAdapter({ FAKE_STDERR: 'boom', FAKE_EXIT_CODE: '1' }) });
  expect(r.status).toBe('failed'); expect(getNode(db, r.nodeId)?.error).toContain('boom'); expect(getTask(db, r.taskId)?.status).toBe('failed');
});
test('timeout ends failed and kills the process tree', async () => {
  const r = await runSingleNode({ ...base, timeoutMs: 1500, adapter: makeFakeAdapter({ FAKE_SLEEP_MS: '60000', FAKE_SPAWN_CHILD: pidfile }) });
  expect(r.status).toBe('failed'); expect(r.error).toMatch(/timed out/);
  await waitFor(() => !isAlive(readPid(pidfile)), 5000);
});
test('abort ends canceled for node and task', async () => {
  const ac = new AbortController(); setTimeout(() => ac.abort(), 300);
  const r = await runSingleNode({ ...base, signal: ac.signal, adapter: makeFakeAdapter({ FAKE_SLEEP_MS: '60000' }) });
  expect(r.status).toBe('canceled'); expect(getTask(db, r.taskId)?.status).toBe('canceled');
});
```

- [ ] **Step 2：运行确认失败**

Run: `npm test -w @graph-agent/kernel -- test/run`
Expected: FAIL

- [ ] **Step 3：实现 `metrics.ts`、`registry.ts`、`singleNode.ts` 和 `test/helpers/fakeAdapter.ts`**

- [ ] **Step 4：运行确认通过**

Run: `npm test -w @graph-agent/kernel -- test/run`
Expected: 6 个测试 PASS

- [ ] **Step 5：提交**

```bash
git add packages/kernel/src/run packages/kernel/src/adapters/registry.ts packages/kernel/test/run packages/kernel/test/helpers
git commit -m "feat(kernel): single-node run with event persistence and metrics"
```

---

### Task 7：无头命令行 `graph-agent`

**Files:**
- Create: `packages/kernel/src/cli/args.ts`, `packages/kernel/src/cli/dataDir.ts`, `packages/kernel/src/cli/output.ts`, `packages/kernel/src/cli/main.ts`
- Test: `packages/kernel/test/cli/args.test.ts`, `packages/kernel/test/cli/dataDir.test.ts`, `packages/kernel/test/cli/output.test.ts`

**Interfaces:**
- Consumes: Task 6 的 `runSingleNode`、`getAdapter`；Task 2 的 `openDb`
- Produces：

```ts
// args.ts
export interface RunArgs { task: string; repo: string; mode: RunMode; model?: string; autonomy: Autonomy;
  configDir?: string; timeoutMin: number; dataDir?: string; out?: string }
export function parseRunArgs(argv: string[]): RunArgs;   // 参数不合法时抛 UsageError(message)
export class UsageError extends Error {}
// dataDir.ts
export function projectDataDir(repoPath: string, home?: string): string;
// = <home>/.graph-agent/projects/<sha256(规范化后的绝对路径).slice(0,12)>
// 规范化：path.resolve，去掉末尾分隔符；Windows 上统一转小写
// output.ts
export interface MetricsJson { taskId: string; nodeId: string; mode: RunMode; status: 'done'|'failed'|'canceled';
  durationMs: number; inputTokens: number; outputTokens: number; cachedInputTokens: number; costUsd: number | null;
  toolCalls: number; fileChanges: number; humanNudges: number; error: string | null }
export function toMetricsJson(r: SingleRunResult, mode: RunMode): MetricsJson;   // humanNudges 固定为 0
export function exitCodeFor(status: 'done'|'failed'|'canceled'): number;        // 0 / 1 / 130
export function autonomyWarning(a: Autonomy, platform: NodeJS.Platform): string | undefined;
```

`main.ts` 的命令：
- `graph-agent run --task <文件> --repo <目录> --mode single-claude|single-codex [--model M] [--autonomy edits|full] [--config-dir D] [--timeout-min N] [--data-dir D] [--out 文件]`：读任务文件（UTF-8），任务标题取文件的第一行。数据库路径为 `<data-dir 或 projectDataDir(repo)>/graph-agent.db`。收到 `SIGINT` 时中止运行。事件以一行一个的简短文本打印到 stderr。结束时把 `MetricsJson` 写到 `--out` 指定的文件（没有指定就打印到 stdout），再按 `exitCodeFor` 退出。`UsageError` 打印用法，退出码 2。
- `graph-agent doctor`：对两个适配器各跑一次 `versionCommand()`，每行打印 `claude: <版本>` 或 `claude: not found`；两个都找到时退出码为 0，否则为 1。

- [ ] **Step 1：写失败的测试**

```ts
// args.test.ts
test('parses required args with defaults', () => {
  expect(parseRunArgs(['--task','t.md','--repo','D:/仓库 一','--mode','single-codex'])).toEqual(
    { task: 't.md', repo: 'D:/仓库 一', mode: 'single-codex', autonomy: 'edits', timeoutMin: 120 });
});
test('rejects bad mode and missing args', () => {
  expect(() => parseRunArgs(['--task','t','--repo','r','--mode','graph'])).toThrow('mode must be one of single-claude, single-codex');
  expect(() => parseRunArgs(['--repo','r','--mode','single-claude'])).toThrow(UsageError);
});
test('parses numbers and autonomy', () => {
  expect(parseRunArgs(['--task','t','--repo','r','--mode','single-claude','--timeout-min','5','--autonomy','full'])).toMatchObject({ timeoutMin: 5, autonomy: 'full' });
  expect(() => parseRunArgs(['--task','t','--repo','r','--mode','single-claude','--timeout-min','x'])).toThrow(UsageError);
});
// dataDir.test.ts
test('same repo, different spelling → same dir under home', () => {
  const a = projectDataDir('/tmp/仓库/', '/home/u'); const b = projectDataDir('/tmp/仓库', '/home/u');
  expect(a).toBe(b); expect(a).toMatch(/[\\/]\.graph-agent[\\/]projects[\\/][0-9a-f]{12}$/);
});
// output.test.ts
test('metrics json shape', () => {
  expect(Object.keys(toMetricsJson(result, 'single-claude')).sort()).toEqual(['cachedInputTokens','costUsd','durationMs','error',
    'fileChanges','humanNudges','inputTokens','mode','nodeId','outputTokens','status','taskId','toolCalls']);
  expect(toMetricsJson(result, 'single-claude').humanNudges).toBe(0);
});
test('exit codes', () => { expect([exitCodeFor('done'), exitCodeFor('failed'), exitCodeFor('canceled')]).toEqual([0, 1, 130]); });
test('full autonomy warns on Windows only', () => {
  expect(autonomyWarning('full','win32')).toMatch(/WSL2/); expect(autonomyWarning('full','linux')).toBeUndefined(); expect(autonomyWarning('edits','win32')).toBeUndefined();
});
```

- [ ] **Step 2：运行确认失败**

Run: `npm test -w @graph-agent/kernel -- test/cli`
Expected: FAIL

- [ ] **Step 3：实现 `args.ts`（用 `node:util` 的 `parseArgs`）、`dataDir.ts`、`output.ts`、`main.ts`**

- [ ] **Step 4：运行全部测试、类型检查和构建**

Run: `npm test` 然后 `npm run typecheck` 然后 `npm run build`
Expected: 全部 PASS；`packages/kernel/dist/cli/main.js` 存在

- [ ] **Step 5：端到端冒烟**（真实 CLI，会用到少量额度）

在临时目录 `C:\Temp\ga 冒烟\仓库`（git init 后提交一个空的 README）里，写 `task.md`："Create a Python file add.py with a function add(a, b) returning a+b, and a test test_add.py using plain asserts; run it with python."。然后运行：

```
node packages/kernel/dist/cli/main.js doctor
node packages/kernel/dist/cli/main.js run --task "C:\Temp\ga 冒烟\task.md" --repo "C:\Temp\ga 冒烟\仓库" --mode single-claude --out "C:\Temp\ga 冒烟\claude.json"
node packages/kernel/dist/cli/main.js run --task "C:\Temp\ga 冒烟\task.md" --repo "C:\Temp\ga 冒烟\仓库" --mode single-codex --out "C:\Temp\ga 冒烟\codex.json"
```

Expected：`doctor` 打印两个版本号，退出码 0；两次 `run` 退出码均为 0；两个 JSON 文件里 `status` 都是 `"done"`，`toolCalls > 0`；`claude.json` 的 `costUsd` 是数字，`codex.json` 的是 `null`；仓库里出现 `add.py`，且没有出现任何 `graph-agent` 自己的文件。再运行一次 `run`，在它跑到一半时按 Ctrl+C：退出码为 130，任务管理器里没有残留的 `claude` 或 `node` 子进程。

- [ ] **Step 6：提交**

```bash
git add packages/kernel/src/cli packages/kernel/test/cli
git commit -m "feat(kernel): headless graph-agent CLI (run, doctor) with metrics output"
```

---

## 路线图：后续计划（每个计划在前一个交付后再写）

| 计划 | 内容（对应设计文档） | 交付后能做什么 |
|---|---|---|
| Plan 2：图编排 | 计划草案与批准（API 层）、派活与任务简报模板、自动唤醒与屏障、完成闸门与就地修复（§7.3）、worktree 与合并（§7.9）、进度账本与停滞检测（§7.7）、`ask_human`、节点工具 MCP 服务的基础部分（§5）、深度策略（§7.8）、`--mode graph` | 无头图模式能跑基准任务，和单 agent 基线对比 |
| Plan 3：界面 | 本地 HTTP + WebSocket 服务、React + React Flow 的图、节点面板、计划审批视图、用户下场的全部操作（§7.5、§14）；Codex app-server 适配器，以及 Claude 持久 stream-json 会话（插话、中断、权限审批） | 在浏览器里看图、点节点、下场纠错 |
| Plan 4：共享记忆 | 存储与信任规则、纠正卡片、触发注入（Claude 的 hooks、Codex 在打包时解析）、决策条目、两层寿命与升级、隔离、整理员（§8） | 纠正不复发，有机制实验数据 |
| Plan 5：管理器与审查 | 注册表（能力卡 + 带租约的状态记录）、转交问答、所有权租约与重叠提示、等待环检测（§9）；跨厂商审查节点（§10）；角色库与路由表（§11） | 跨分支问答、带证据的审查 |
| Plan 6：账户与评估 | 账户页（官方登录、多账户配置目录、非凭据设置同步、凭据管理器、额度显示，§13）；WSL2 跑分流程、NL2Repo-Bench / ProgramBench 胶水、黄金测试集脚本、指标页、机制实验（§15） | 跑第一版的成功标准 |

依赖关系：Plan 2 依赖 Plan 1；Plan 3、4、5 都依赖 Plan 2，彼此之间基本独立；Plan 6 的账户页依赖 Plan 3。跑分胶水在 Plan 2 交付后就可以提前做。

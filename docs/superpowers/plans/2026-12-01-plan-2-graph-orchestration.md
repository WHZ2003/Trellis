# Plan 2：图编排 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 `trellis run --mode graph --no-human` 能无头跑完一张"主 agent + 一层子节点"的图：主 agent 出计划，子节点各在自己的 worktree 里干活、过完成闸门、合并回主分支，主 agent 被自动唤醒，最后合并回用户的目标分支，并输出图模式指标。

**Architecture:** 在 Plan 1 的内核上加四块：git/worktree 工具、完成闸门（内核自己跑检查命令）、节点工具 MCP 服务（本机回环地址上的 streamable HTTP，每个节点一个带随机令牌的 URL）、编排器（单线程事件循环，负责派活、闸门、合并、唤醒、停滞检测、收尾）。编排器通过 `TurnExecutor` 接口跑每一轮对话：生产实现用 Plan 1 的适配器 + `runTurn`，测试用脚本化的执行器直接调用工具处理函数，所以编排逻辑的测试不花额度、结果确定。

**Tech Stack:** 沿用 Plan 1（Node ≥ 22、TypeScript strict、ESM、Vitest、better-sqlite3、cross-spawn、tree-kill），新增 `@modelcontextprotocol/sdk`（MIT，当前 1.32.x）和它要求的 `zod`（MIT）。

**Spec:** `docs/superpowers/specs/2026-12-01-trellis-design.md`（执行者需同时阅读 §5、§6、§7、§12、§15）

## 本计划替用户做的决定（请核对）

| # | 决定 | 依据 |
|---|---|---|
| D1 | **`edits` 模式下 Claude 不能跑命令的问题**：完成闸门由内核自己在节点的 worktree 里跑检查命令（权威结果）；同时给每个节点放行"它自己的完成标准里那几条命令"（Claude 用 `--allowedTools` 白名单），让它交差前能自测。其他命令仍然不放行。 | §7.3、Plan 1 冒烟发现 |
| D2 | Plan 2 的图模式只支持无头（必须带 `--no-human`）。人工批准、`ask_human` 的人工回答走 `HumanChannel` 接口，界面实现放在 Plan 3。 | §15.1、路线图 |
| D3 | 深度上限默认 1（主 agent + 一层子节点）。本计划只实现深度 1；子节点再往下拆（深度 ≥ 2）放到 Plan 5。叶子节点关闭 CLI 自带的子 agent。 | §7.8 |
| D4 | 节点工具 MCP 服务只监听 `127.0.0.1`，每个节点一个随机令牌放在 URL 路径里；Plan 2 只实现 `plan_submit`、`node_add`、`node_message`、`node_rerun`、`task_finish`、`ask_human`、`report_progress`。记忆、注册表、通道工具分别在 Plan 4、Plan 5。 | §5、§18 |
| D5 | 节点不自己提交；内核在闸门通过后替它提交（`trellis(<key>): <title>`），再 `--no-ff` 合并进父分支。仓库没配 git 身份时用 `Trellis <trellis@localhost>`。 | §7.9 |
| D6 | 无头模式下，最终合并回目标分支自动批准并计入指标；成功后删掉本任务的 worktree 和 `trellis/*` 分支，失败或取消时全部保留以便查看。 | §7.3 第 4 条、§15.1 |
| D7 | 屏障默认开：一个父节点的所有在跑子节点都结束（或无事可做）后才唤醒一次。 | §7.3 第 5 条 |
| D8 | 阈值默认值见 Task 5 的 `DEFAULT_LIMITS`（并行 2、就地修复 2 次、停滞 3 轮、重新规划 2 次、扇出 8、总节点 16、主 agent 最多 30 轮）。 | §18 |

## Global Constraints

- Node.js `>=22`；TypeScript `strict: true`；ESM（`"type": "module"`，`module: NodeNext`）。
- 必须在 Windows 11 原生和 Linux（WSL2）上都能运行；路径一律用 `node:path` / `node:os`，不写死分隔符或盘符（设计文档 §3.1）。
- 只启动官方、未修改的 `claude` / `codex` 可执行文件；**绝不读取、复制、记录凭据文件或令牌**；API key 只在启动子进程时通过环境变量传入，不写进数据库、事件、日志或指标（§1.3、§13）。
- 不往用户仓库的工作目录里写本系统的文件（不写 CLAUDE.md / AGENTS.md / 数据库 / worktree）；内核数据和 worktree 都放在 `~/.trellis/` 下（§8.4）。仓库里只会多出 `trellis/` 前缀的分支和 git 自己的 worktree 登记信息。
- 依赖只能是 MIT / Apache-2.0 / BSD / ISC 许可（§1.3）。
- 产品和命令名用 `trellis`，不含任何厂商名（§1.3）。
- 提示词一律通过 stdin 传给 CLI，绝不放进命令行参数。
- 调用真实 CLI 的测试只在环境变量 `TRELLIS_LIVE=1` 时运行；默认测试不联网、不花额度。
- `full` 自主级别只用于 WSL2 跑分；在 Windows 上使用时打印警告。
- 子进程环境一律经过 `buildChildEnv`（去掉宿主会话变量）。
- 发给节点的每条消息都带来源标签（`[from: user]` / `[from: parent]` / `[from: kernel]` / `[from: node <key>]`），父节点的话绝不能当成用户批准（§7.5）。
- 未经用户批准，绝不改动用户的目标分支；无头模式的"自动批准"必须记一条 `auto_approval` 指标（§7.3、§19 第 8、9 条）。

## Review Focus

1. **仓库没准备好**（不是 git 仓库、没有提交、HEAD 游离、已跟踪文件有未提交改动）→ 在任何节点启动前给出看得懂的错误，不建任务、不建分支。钉在 Task 2（`inspectRepo`）和 Task 9（编排器先检查）。
2. **路径含空格和中文**（仓库和数据目录）→ worktree、闸门命令、合并都正常。Task 2、3、8、9 的测试仓库一律放在这种路径下。
3. **两个子节点改了同一个文件** → 合并冲突不会弄坏主分支：要么父节点解决后提交，要么干净地放弃合并（`git status` 干净），并记 `merge_conflict` 指标。钉在 Task 9 和 Task 10。
4. **运行中 Ctrl+C 或整体超时** → 所有 CLI 进程树被杀、所有未结束的节点标为 `canceled`、用户的目标分支一个字节都不变、worktree 保留。Ctrl+C → 退出码 130（任务 `canceled`）；整体超时 → 任务 `failed`，错误为 `task timed out`，退出码 1。钉在 Task 9 和 Task 11。
5. **模型不按规矩用工具**（计划缺字段、依赖成环、引用不存在的 key、节点太多；或者一直不调用 `plan_submit` / `task_finish`）→ 工具返回看得懂的错误让它改；内核催促有上限，超过就让任务失败，绝不死循环。钉在 Task 4（`validatePlan`）、Task 9（催促上限）、Task 10（轮数上限）。

---

## 文件结构

```
packages/kernel/
  src/
    core/types.ts            # 改：RunMode 加 graph、Autonomy 加 read、NodeRecord/TaskRecord 新字段、McpEndpoint、MetricKind
    core/stateMachine.ts     # 改：failed → running（父节点给新指示时重开），isTerminal 显式列出
    store/db.ts              # 改：迁移 v2（新列 + edges / ledger / metric_events 表）
    store/repo.ts            # 改：新字段读写、listNodes、updateNode、边、账本、指标事件
    git/git.ts               # 新：inspectRepo、worktree、提交、合并、冲突处理、清理
    gate/runCheck.ts         # 新：跑一条检查命令（shell、超时杀进程树、保留输出尾部）
    gate/doneGate.ts         # 新：按顺序跑完成标准、生成证据文本
    graph/plan.ts            # 新：PlanSpec 类型 + validatePlan
    graph/prompts.ts         # 新：来源标签、主 agent 提示、任务简报、唤醒/修复/冲突/重新规划提示
    graph/summary.ts         # 新：子节点上交给父节点的报告
    graph/scheduler.ts       # 新：纯函数——谁能启动、何时唤醒、停滞计数、是否需要批准、DEFAULT_LIMITS
    graph/human.ts           # 新：HumanChannel 接口 + 无头实现
    graph/nodeRunner.ts      # 新：TurnExecutor 接口、CLI 执行器、跑一个节点直到过闸门
    graph/merge.ts           # 新：把子分支合并进父分支（含冲突处理）
    graph/toolHandlers.ts    # 新：节点工具的处理函数（实现 ToolHandlers）
    graph/orchestrator.ts    # 新：runGraphTask 主循环
    graph/metrics.ts         # 新：图模式指标 JSON
    mcp/toolServer.ts        # 新：节点工具 MCP 服务（SDK，127.0.0.1，按令牌区分节点）
    adapters/claude/command.ts  adapters/codex/command.ts   # 改：MCP、命令白名单、只读、关子 agent
    cli/args.ts  cli/main.ts  cli/output.ts                 # 改：--mode graph 及其参数
  test/
    helpers/gitRepo.ts       # 新：在"带空格和中文"的临时目录里建仓库
    helpers/graphHarness.ts  # 新：内存工具宿主 + 脚本化执行器
    git/  gate/  graph/  mcp/   # 新测试目录
    live/mcpTools.live.test.ts  live/graph.live.test.ts
```

数据目录：`<dataDir>/trellis.db`；worktree 在 `<dataDir>/wt/<taskId 前 8 位>/<key>-v<版本>`。

---

### Task 1：类型、状态机与存储 v2

**Files:**
- Modify: `src/core/types.ts`、`src/core/stateMachine.ts`、`src/store/db.ts`、`src/store/repo.ts`
- Test: `test/core/stateMachine.test.ts`、`test/store/repo.test.ts`、`test/store/migrate.test.ts`

**Interfaces:**
- Consumes: Plan 1 的 `Db`、`openDb`、`createTask`、`createNode`、`transitionNode` 等。
- Produces:
  - `RunMode = 'single-claude' | 'single-codex' | 'graph'`
  - `interface McpEndpoint { name: string; url: string }`
  - `MetricKind = 'auto_approval' | 'ask_human' | 'kernel_nudge' | 'gate_fail' | 'merge_conflict' | 'stall' | 'replan' | 'rerun' | 'reopen' | 'node_added'`，以及 `METRIC_KINDS` 常量数组
  - `TaskRecord` 新增 `targetBranch: string | null; baseCommit: string | null; planJson: string | null`
  - `NodeRecord` 新增 `key: string | null; title: string; depth: number; readOnly: boolean; doneCommands: string[]; branch: string | null; baseCommit: string | null; gateAttempts: number; summary: string | null; supersedes: string | null`
  - `createNode(db, input)` 的 input 新增可选 `key, title, depth, readOnly, doneCommands, version, supersedes`（默认值与 Plan 1 行为一致：`title ''`、`depth 0`、`readOnly false`、`doneCommands []`、`version 1`）
  - `updateNode(db, id, patch: NodePatch): NodeRecord`，`NodePatch = Partial<Pick<NodeRecord, 'cwd'|'branch'|'baseCommit'|'gateAttempts'|'summary'|'brief'|'vendor'|'model'|'error'>>`（`error: null` 清空错误，重开节点时用）
  - `listNodes(db, taskId): NodeRecord[]`（按创建顺序）
  - `setTaskGitInfo(db, taskId, { targetBranch, baseCommit })`、`setTaskPlan(db, taskId, planJson: string)`
  - `addEdge(db, { taskId, from, to, kind: 'dispatch' | 'depends_on' })`、`listEdges(db, taskId): { from: string; to: string; kind: 'dispatch' | 'depends_on' }[]`、`repointDependencies(db, oldId, newId): number`（只改"依赖方还没启动"的 `depends_on` 边，返回改了几条）。约定：`depends_on` 边的 `from` 依赖 `to`。
  - `appendLedger(db, { taskId, parentNodeId, round, source: 'agent' | 'kernel', entry: LedgerEntry })`、`listLedger(db, taskId, parentNodeId)`；`LedgerEntry`（放在 `core/types.ts`）`= { satisfied: boolean; looping: boolean; progressing: boolean; next: string; knownFacts?: string[]; openQuestions?: string[]; note?: string }`——前四项是 §7.7 的进度账本，`knownFacts` / `openQuestions` 加上 `setTaskPlan` 存的计划就是任务账本
  - `recordMetric(db, { taskId, nodeId?, kind: MetricKind, detail?: unknown })`、`countMetrics(db, taskId): Record<MetricKind, number>`（所有种类都有键，没有记录的为 0）
  - `db.ts` 导出 `MIGRATIONS`

- [ ] **Step 1：写失败的测试**

```ts
// test/core/stateMachine.test.ts（新增）
test('a failed node can be reopened by its parent, done cannot', () => {
  expect(canTransition('failed', 'running')).toBe(true);
  expect(isTerminal('failed')).toBe(true);
  expect(canTransition('done', 'running')).toBe(false);
  expect(isTerminal('done')).toBe(true);
  expect(isTerminal('canceled')).toBe(true);
});

// test/store/migrate.test.ts
test('migrates a version-1 database without losing rows', () => {
  // 用 MIGRATIONS[0] 手工建 v1 库，插一条任务，user_version = 1，关闭
  const db = openDb(file);
  expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
  expect(getTask(db, id)).toMatchObject({ title: 't', targetBranch: null, planJson: null });
});

// test/store/repo.test.ts（新增）
test('graph nodes round-trip plan fields', () => {
  const n = createNode(db, { taskId, parentId: m.id, role: 'general-engineer', vendor: 'codex', model: null,
    brief: 'b', cwd: dir, key: 'api', title: 'API', depth: 1, doneCommands: ['npm test'] });
  expect(getNode(db, n.id)).toMatchObject({ key: 'api', title: 'API', depth: 1, readOnly: false,
    doneCommands: ['npm test'], gateAttempts: 0, branch: null, supersedes: null, version: 1 });
});
test('updateNode patches only the given fields', () => {
  const u = updateNode(db, n.id, { branch: 'trellis/x/api-v1', gateAttempts: 2 });
  expect(u).toMatchObject({ branch: 'trellis/x/api-v1', gateAttempts: 2, brief: 'b', key: 'api' });
});
test('edges, ledger and metrics are stored per task', () => {
  addEdge(db, { taskId, from: b.id, to: a.id, kind: 'depends_on' });
  expect(listEdges(db, taskId)).toEqual([{ from: b.id, to: a.id, kind: 'depends_on' }]);
  recordMetric(db, { taskId, kind: 'gate_fail' }); recordMetric(db, { taskId, nodeId: a.id, kind: 'gate_fail' });
  const c = countMetrics(db, taskId);
  expect(c.gate_fail).toBe(2); expect(c.stall).toBe(0);
  appendLedger(db, { taskId, parentNodeId: m.id, round: 1, source: 'kernel',
    entry: { satisfied: false, looping: false, progressing: true, next: 'wait' } });
  expect(listLedger(db, taskId, m.id)).toHaveLength(1);
});
test('repointDependencies only moves edges of nodes that have not started', () => { /* queued 依赖方被改，running 依赖方不改 */ });
test('createTask accepts graph mode; git info and plan are stored', () => { /* setTaskGitInfo / setTaskPlan 后 getTask 能读回 */ });
```

- [ ] **Step 2：运行确认失败**

Run: `npm test -w @trellis/kernel -- test/core test/store`
Expected: FAIL（`canTransition('failed','running')` 为 false、`MIGRATIONS` 未导出、新函数不存在）

- [ ] **Step 3：实现**
  - 状态机：`failed: ['running']`；`isTerminal` 改为"属于 `done`、`failed`、`canceled`"，不再由"没有出边"推出。
  - 迁移 v2（追加到 `MIGRATIONS`，不改 v1）：`tasks` 加 `target_branch`、`base_commit`、`plan_json`；`nodes` 加 `node_key`、`title TEXT NOT NULL DEFAULT ''`、`depth INTEGER NOT NULL DEFAULT 0`、`read_only INTEGER NOT NULL DEFAULT 0`、`done_commands_json TEXT NOT NULL DEFAULT '[]'`、`branch`、`base_commit`、`gate_attempts INTEGER NOT NULL DEFAULT 0`、`summary`、`supersedes`；新表 `edges(task_id, from_node, to_node, kind, UNIQUE(from_node, to_node, kind))`、`ledger(task_id, parent_node_id, round, source, payload_json, at)`、`metric_events(task_id, node_id, kind, detail_json, at)`，外键指向 `tasks` / `nodes`。

- [ ] **Step 4：运行全部测试确认通过**

Run: `npm test -w @trellis/kernel`
Expected: 全部 PASS（Plan 1 的 97 个测试不受影响）

- [ ] **Step 5：提交**

```bash
git add packages/kernel/src/core packages/kernel/src/store packages/kernel/test/core packages/kernel/test/store
git commit -m "feat(kernel): graph data model — reopenable failed nodes, schema v2, edges, ledger, metric events"
```

---

### Task 2：git 与 worktree 工具

**Files:**
- Create: `src/git/git.ts`、`test/helpers/gitRepo.ts`
- Test: `test/git/git.test.ts`

**Interfaces:**
- Consumes: `buildChildEnv`（Plan 1）。
- Produces（全部 async，失败时抛 `GitError`，`message` 是给人看的句子）：
  - `class GitError extends Error`
  - `inspectRepo(repo: string): Promise<{ branch: string; head: string }>`
  - `addWorktree(repo: string, dir: string, at: { branch: string; base: string } | { detachedAt: string }): Promise<void>`
  - `headCommit(dir: string): Promise<string>`
  - `commitAll(dir: string, message: string): Promise<string | null>`（没有改动返回 `null`）
  - `mergeBranch(dir: string, branch: string, message: string): Promise<MergeResult>`，`MergeResult = { ok: true; commit: string } | { ok: false; conflicts: string[] }`（`--no-ff`）
  - `finishMerge(dir: string, message: string): Promise<MergeResult>`（冲突文件里还有冲突标记就返回 `ok: false`，否则 `add -A` + 提交）
  - `abortMerge(dir: string): Promise<void>`
  - `changedFiles(dir: string, base: string, head?: string): Promise<string[]>`（排好序）
  - `removeWorktree(repo: string, dir: string): Promise<void>`（`--force`，只用于本系统自己建的 worktree）
  - `deleteBranch(repo: string, branch: string): Promise<void>`
  - `branchName(taskId: string, key: string, version: number): string` → `trellis/<taskId 前 8 位>/<key>-v<version>`
- 测试辅助：`makeTempRepo(opts?: { commit?: boolean }): Promise<{ dir: string; head: string | null }>`，目录名形如 `trellis 测试 <随机>`，`git init -b main`，本地配置测试用身份，默认带一个初始提交（含 `README.md`）。

- [ ] **Step 1：写失败的测试**（所有仓库都由 `makeTempRepo` 建在带空格和中文的路径下）

```ts
test('inspectRepo reports branch and head of a clean repo', async () => {
  const r = await makeTempRepo();
  expect(await inspectRepo(r.dir)).toEqual({ branch: 'main', head: r.head });
});
test.each([
  ['not a git repository'], ['repository has no commits'], ['HEAD is detached'],
  ['working tree has uncommitted changes to tracked files'],
])('inspectRepo refuses: %s', async (msg) => {
  await expect(inspectRepo(await setupFor(msg))).rejects.toThrow(msg);
});
test('untracked files do not make the repo dirty', async () => { /* 写一个未跟踪文件后 inspectRepo 仍成功 */ });
test('worktree on a new branch: commit, merge back, list changed files', async () => {
  await addWorktree(r.dir, wtA, { branch: 'trellis/t1/a-v1', base: r.head! });
  fs.writeFileSync(path.join(wtA, 'a.txt'), 'A');
  expect(await commitAll(wtA, 'trellis(a): A')).toMatch(/^[0-9a-f]{40}$/);
  expect(await commitAll(wtA, 'again')).toBeNull();
  const m = await mergeBranch(r.dir, 'trellis/t1/a-v1', 'trellis: merge a');
  expect(m.ok).toBe(true);
  expect(await changedFiles(r.dir, r.head!)).toEqual(['a.txt']);
});
test('a conflicting merge lists the files and abortMerge leaves a clean tree', async () => {
  // 两个分支都改 same.txt → conflicts === ['same.txt']；abortMerge 后 `git status --porcelain` 为空
});
test('finishMerge refuses while conflict markers remain, then commits once resolved', async () => {});
test('commitAll falls back to the Trellis identity when none is configured', async () => {
  // beforeEach：GIT_CONFIG_GLOBAL 指向空文件、GIT_CONFIG_NOSYSTEM=1，仓库本地不配身份
  // 断言 `git log -1 --format=%an <%ae>` === 'Trellis <trellis@localhost>'
});
test('removeWorktree and deleteBranch clean up', async () => {});
test('branchName', () => {
  expect(branchName('0f3a9c2e-1111-2222-3333-444444444444', 'api', 2)).toBe('trellis/0f3a9c2e/api-v2');
});
```

- [ ] **Step 2：运行确认失败**

Run: `npm test -w @trellis/kernel -- test/git`
Expected: FAIL（模块不存在）

- [ ] **Step 3：实现 `src/git/git.ts`**

内部用一个 `git(cwd, args)`：`execFile('git', args, { cwd, env: buildChildEnv(process.env, { GIT_TERMINAL_PROMPT: '0' }, process.platform), maxBuffer: 16 MiB })`，返回 `{ code, stdout, stderr }`。只解析机器可读的输出（`rev-parse`、`status --porcelain --untracked-files=no`、`diff --name-only`、`diff --name-only --diff-filter=U`），不解析会被本地化的文字。身份：`git config --get user.email` 为空时，提交命令前加 `-c user.name=Trellis -c user.email=trellis@localhost`。冲突标记判定：冲突文件里有行匹配 `/^(<{7}|={7}|>{7})( |$)/m`。

- [ ] **Step 4：运行确认通过**

Run: `npm test -w @trellis/kernel -- test/git`
Expected: PASS

- [ ] **Step 5：提交**

```bash
git add packages/kernel/src/git packages/kernel/test/git packages/kernel/test/helpers/gitRepo.ts
git commit -m "feat(kernel): git helpers for worktrees, commits and merges"
```

---

### Task 3：完成闸门

**Files:**
- Create: `src/gate/runCheck.ts`、`src/gate/doneGate.ts`
- Test: `test/gate/runCheck.test.ts`、`test/gate/doneGate.test.ts`

**Interfaces:**
- Consumes: `buildChildEnv`；测试用 Plan 1 的 `test/fixtures/fake-cli.mjs`（`FAKE_SPAWN_CHILD`、`FAKE_SLEEP_MS`）和 `test/helpers/proc.ts` 的 `isAlive`、`waitFor`。
- Produces:
  - `interface CheckResult { command: string; exitCode: number | null; timedOut: boolean; canceled: boolean; durationMs: number; outputTail: string }`
  - `runCheck(command: string, cwd: string, opts: { timeoutMs: number; signal?: AbortSignal; env?: Record<string, string | undefined>; tailChars?: number }): Promise<CheckResult>`。从不 reject；`tailChars` 默认 4000；stdout 和 stderr 合并后只保留尾部。
  - `interface GateResult { kind: 'commands' | 'none'; passed: boolean; checks: CheckResult[] }`
  - `runGate(commands: string[], cwd: string, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<GateResult>`：按顺序跑，第一条失败就停；没有命令时 `{ kind: 'none', passed: true, checks: [] }`；每条命令的环境额外带 `CI=1`（避免测试框架进入监听模式）。
  - `gateEvidence(r: GateResult, maxChars?: number): string`（默认 6000）：每条命令一段，含命令、退出码或"timed out"、输出尾部；超长从前面截断并标注 `[truncated]`。

- [ ] **Step 1：写失败的测试**（`cwd` 一律用带空格和中文的临时目录）

```ts
const nodeCmd = (code: string) => `node -e "${code}"`;   // 代码里只用单引号，cmd.exe 和 sh 都能用
test('a passing command', async () => {
  expect(await runCheck(nodeCmd('process.exit(0)'), dir, { timeoutMs: 10_000 }))
    .toMatchObject({ exitCode: 0, timedOut: false, canceled: false });
});
test('a failing command keeps the tail of combined output', async () => {
  const r = await runCheck(nodeCmd("console.log('x'.repeat(10000)); console.error('BOOM'); process.exit(3)"), dir, { timeoutMs: 10_000 });
  expect(r.exitCode).toBe(3); expect(r.outputTail).toContain('BOOM'); expect(r.outputTail.length).toBeLessThanOrEqual(4000);
});
test('timeout kills the whole process tree', async () => { /* fake-cli + FAKE_SPAWN_CHILD + FAKE_SLEEP_MS=60000，timeoutMs 500 → timedOut true，孙进程 5 秒内消失 */ });
test('abort signal cancels a running check', async () => {});
test('checks see CI=1', async () => {
  expect((await runCheck(nodeCmd("process.exit(process.env.CI==='1'?0:1)"), dir, { timeoutMs: 10_000, env: { CI: '1' } })).exitCode).toBe(0);
});
test('runGate stops at the first failure', async () => {
  const g = await runGate([nodeCmd('process.exit(1)'), nodeCmd('process.exit(0)')], dir, { timeoutMs: 10_000 });
  expect(g).toMatchObject({ kind: 'commands', passed: false }); expect(g.checks).toHaveLength(1);
});
test('no commands means a passing gate of kind none', async () => {
  expect(await runGate([], dir, { timeoutMs: 1000 })).toEqual({ kind: 'none', passed: true, checks: [] });
});
test('gateEvidence names each command and its exit code, capped', () => {});
```

- [ ] **Step 2：运行确认失败** — Run: `npm test -w @trellis/kernel -- test/gate`；Expected: FAIL（模块不存在）

- [ ] **Step 3：实现**：`child_process.spawn(command, { cwd, shell: true, env: buildChildEnv(process.env, opts.env ?? {}, process.platform), windowsHide: true })`；超时和取消用 tree-kill `SIGKILL`，与 `runTurn` 同样的"退出后短暂排空再结束"做法；`runGate` 给每条命令传 `env: { CI: '1' }`。

- [ ] **Step 4：运行确认通过** — Run: `npm test -w @trellis/kernel -- test/gate`；Expected: PASS

- [ ] **Step 5：提交**

```bash
git add packages/kernel/src/gate packages/kernel/test/gate
git commit -m "feat(kernel): done gate runs check commands with timeout and evidence"
```

---

### Task 4：计划校验、提示模板与子节点报告

**Files:**
- Create: `src/graph/plan.ts`、`src/graph/prompts.ts`、`src/graph/summary.ts`
- Test: `test/graph/plan.test.ts`、`test/graph/prompts.test.ts`、`test/graph/summary.test.ts`

**Interfaces:**
- Consumes: `Vendor`、`NodeRecord`（Task 1）、`GateResult`、`gateEvidence`（Task 3）。
- Produces:
  - `interface PlanNodeSpec { key: string; title: string; goal: string; deliverables: string; resources?: string; boundaries?: string; doneCommands: string[]; dependsOn?: string[]; readOnly?: boolean; vendor?: Vendor; model?: string; role?: string }`
  - `interface PlanSpec { nodes: PlanNodeSpec[]; notes?: string }`
  - `interface PlanLimits { maxDepth: number; maxFanout: number; maxTotalNodes: number; vendors: Vendor[] }`
  - `validatePlan(plan: PlanSpec, ctx: { parentDepth: number; existingKeys: string[]; existingChildCount: number; existingNodeCount: number; limits: PlanLimits }): { ok: true } | { ok: false; errors: string[] }`
  - `type Source = 'user' | 'parent' | 'kernel' | { node: string }`；`tag(source: Source, text: string): string` → 第一行是 `[from: user]` / `[from: parent]` / `[from: kernel]` / `[from: node <key>]`，后面是正文
  - `renderPlannerPrompt(input: { taskText: string; limits: PlanLimits }): string`
  - `renderBrief(spec: PlanNodeSpec, siblings: { key: string; title: string; goal: string }[]): string`
  - `renderWake(input: { reports: ChildReport[]; nodes: { key: string; title: string; status: NodeStatus }[]; note?: string }): string`
  - `renderFixPrompt(evidence: string, attempt: number, max: number): string`
  - `renderConflictPrompt(childKey: string, files: string[]): string`
  - `renderReplanPrompt(stallCount: number, replansLeft: number): string`
  - `renderFinishNudge(): string`、`renderPlanNudge(): string`
  - `HEADLESS_ANSWER = 'No human is available in this run. Decide yourself, state the assumption in your final summary, and continue.'`
  - `interface ChildReport { nodeId: string; key: string; title: string; status: 'done' | 'failed' | 'canceled'; summary: string; changedFiles: string[]; gate: GateResult | null; error?: string }`
  - `buildChildReport(input: { node: NodeRecord; finalText?: string; changedFiles: string[]; gate: GateResult | null; error?: string; status: ChildReport['status'] }): ChildReport`
  - 常量 `SUMMARY_MAX_CHARS = 6000`、`FILES_MAX = 50`

`validatePlan` 的规则（每条错误都是一句能让模型照着改的英文）：至少 1 个节点；`key` 匹配 `/^[a-z][a-z0-9-]{0,31}$/`、在本计划内唯一、不与 `existingKeys` 重复；`dependsOn` 只能引用本计划或 `existingKeys` 里的 key，且无环；`existingChildCount + nodes.length ≤ maxFanout`；`existingNodeCount + nodes.length ≤ maxTotalNodes`；`parentDepth + 1 ≤ maxDepth`；`vendor` 必须在 `vendors` 里；非只读节点至少 1 条 `doneCommands`；只读节点 `doneCommands` 必须为空；`title`、`goal`、`deliverables` 非空。

主 agent 提示（`renderPlannerPrompt`）必须包含：任务原文（`tag('user', …)`）；"用 `plan_submit` 提交计划，被接受后结束这一轮，子节点结果出来后你会被唤醒"；可用厂商列表；规则——默认只拆一层、同一功能的界面和逻辑归同一个节点、兄弟节点共享接口时让一个节点先写接口其余依赖它、每个写代码的节点必须给出非交互且 10 分钟内结束的检查命令（内核会在该节点的 worktree 里运行，退出码 0 为通过）、调研用只读节点；"除非被要求解决合并冲突，否则不要自己写代码"；被唤醒后先调用 `report_progress`（附上已知事实 `knownFacts` 和待查问题 `openQuestions`），再从 `task_finish`、`node_message`、`node_rerun`、`node_add` 中选择行动。

任务简报（`renderBrief`）按 §7.2 顺序输出这些标题，顺序和文字固定：`## Goal`、`## Deliverables`、`## Tools and resources`、`## Boundaries and non-goals`、`## Done criteria`（逐条列出命令，并说明"内核会运行这些命令；你也可以自己运行它们"）、`## Siblings`、`## Relevant memory`（Plan 2 固定写 `None yet.`）；最后是工作守则："只在当前目录工作；不要运行 git commit / merge / branch，内核会替你提交；缺信息时调用 `ask_human`；结束时用 300 词以内总结做了什么、改了哪些文件、怎么验证的"。整份简报用 `tag('parent', …)` 包起来。

- [ ] **Step 1：写失败的测试**

```ts
// plan.test.ts
const base = { key: 'api', title: 'API', goal: 'g', deliverables: 'd', doneCommands: ['npm test'] };
const ctx = { parentDepth: 0, existingKeys: [], existingChildCount: 0, existingNodeCount: 1,
  limits: { maxDepth: 1, maxFanout: 8, maxTotalNodes: 16, vendors: ['claude', 'codex'] as const } };
test('accepts a minimal valid plan', () => { expect(validatePlan({ nodes: [base] }, ctx)).toEqual({ ok: true }); });
test.each([
  ['empty plan', { nodes: [] }, /at least one node/],
  ['bad key', { nodes: [{ ...base, key: 'API!' }] }, /key/],
  ['duplicate key', { nodes: [base, base] }, /duplicate/],
  ['unknown dependency', { nodes: [{ ...base, dependsOn: ['nope'] }] }, /unknown dependency "nope"/],
  ['cycle', { nodes: [{ ...base, key: 'a', dependsOn: ['b'] }, { ...base, key: 'b', dependsOn: ['a'] }] }, /cycle/],
  ['writing node without checks', { nodes: [{ ...base, doneCommands: [] }] }, /doneCommands/],
  ['read-only node with checks', { nodes: [{ ...base, readOnly: true }] }, /read-only/],
  ['vendor not allowed', { nodes: [{ ...base, vendor: 'gemini' }] }, /vendor/],
])('rejects %s', (_n, plan, re) => {
  const r = validatePlan(plan as PlanSpec, ctx);
  expect(r.ok).toBe(false); if (!r.ok) expect(r.errors.join('\n')).toMatch(re);
});
test('rejects too many nodes and too deep', () => { /* maxFanout / maxTotalNodes / parentDepth 1 且 maxDepth 1 */ });
// prompts.test.ts
test('tag puts the source on the first line', () => {
  expect(tag('parent', 'hi')).toBe('[from: parent]\nhi');
  expect(tag({ node: 'api' }, 'x').split('\n')[0]).toBe('[from: node api]');
});
test('brief has the §7.2 sections in order and is tagged as coming from the parent', () => {
  const b = renderBrief(base, [{ key: 'ui', title: 'UI', goal: 'g2' }]);
  const order = ['## Goal', '## Deliverables', '## Tools and resources', '## Boundaries and non-goals',
    '## Done criteria', '## Siblings', '## Relevant memory'].map((h) => b.indexOf(h));
  expect(order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1]!))).toBe(true);
  expect(b.startsWith('[from: parent]')).toBe(true); expect(b).toContain('npm test'); expect(b).toContain('ui');
});
test('planner prompt names the tools and the rules', () => {
  const p = renderPlannerPrompt({ taskText: 'Build X', limits: ctx.limits });
  for (const s of ['plan_submit', 'report_progress', 'task_finish', 'node_message', 'node_rerun', 'node_add', 'claude', 'codex', '[from: user]', 'Build X']) expect(p).toContain(s);
});
test('wake message lists each report and the node table', () => {});
// summary.test.ts
test('long summaries are truncated with a marker and file lists are capped', () => {
  const r = buildChildReport({ node, finalText: 'y'.repeat(10_000), changedFiles: Array.from({ length: 60 }, (_, i) => `f${i}`), gate: null, status: 'done' });
  expect(r.summary.length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS + 20); expect(r.summary).toContain('[truncated]');
  expect(r.changedFiles).toHaveLength(FILES_MAX + 1); expect(r.changedFiles.at(-1)).toBe('… and 10 more');
});
```

- [ ] **Step 2：运行确认失败** — Run: `npm test -w @trellis/kernel -- test/graph`；Expected: FAIL

- [ ] **Step 3：实现三个文件**（纯函数，无 I/O；环检测用 DFS）

- [ ] **Step 4：运行确认通过** — Run: `npm test -w @trellis/kernel -- test/graph`；Expected: PASS

- [ ] **Step 5：提交**

```bash
git add packages/kernel/src/graph/plan.ts packages/kernel/src/graph/prompts.ts packages/kernel/src/graph/summary.ts packages/kernel/test/graph
git commit -m "feat(kernel): plan validation, brief and wake templates, child reports"
```

---

### Task 5：调度决策（纯函数）

**Files:**
- Create: `src/graph/scheduler.ts`
- Test: `test/graph/scheduler.test.ts`

**Interfaces:**
- Consumes: `NodeStatus`（Task 1）。
- Produces:
  - `interface GraphLimits { maxDepth: number; maxFanout: number; maxTotalNodes: number; autoMaxFanout: number; autoMaxTotal: number; maxParallel: number; gateFixMax: number; stallThreshold: number; maxReplans: number; maxMasterRounds: number; planNudges: number; finishNudges: number; checkTimeoutMs: number; barrier: boolean }`
  - `DEFAULT_LIMITS: GraphLimits = { maxDepth: 1, maxFanout: 8, maxTotalNodes: 16, autoMaxFanout: 4, autoMaxTotal: 8, maxParallel: 2, gateFixMax: 2, stallThreshold: 3, maxReplans: 2, maxMasterRounds: 30, planNudges: 2, finishNudges: 2, checkTimeoutMs: 600_000, barrier: true }`
  - `interface SchedNode { id: string; parentId: string | null; status: NodeStatus; dependsOn: string[]; superseded: boolean }`
  - `readyToStart(nodes: SchedNode[], maxParallel: number): string[]`：状态为 `queued`、未被取代、所有依赖都是 `done` 的节点，按数组顺序，最多填满 `maxParallel - 正在占用的名额`（占用 = `running`、`verifying`、`waiting_input`、`paused` 的非根节点）
  - `wakeReason(parentId: string, nodes: SchedNode[], pendingReports: number, barrier: boolean): 'reports' | 'idle' | null`：有待交报告时，屏障关 → `'reports'`；屏障开 → 该父节点没有活跃子节点、也没有可启动子节点时才 `'reports'`；没有待交报告、没有活跃子节点、没有可启动子节点 → `'idle'`；否则 `null`
  - `interface StallState { count: number; replans: number }`
  - `nextStall(s: StallState, round: { childrenFinishedDone: number; mergedCommits: number; agentLooping: boolean }): StallState`：本轮有子节点完成或有合并、且模型没报告"在循环"→ `count` 归零，否则加 1
  - `isStalled(s: StallState, threshold: number): boolean`（`count >= threshold`）
  - `afterReplan(s: StallState): StallState` → `{ count: 0, replans: s.replans + 1 }`
  - `needsApproval(add: { readOnly: boolean }, ctx: { fanoutAfter: number; totalAfter: number; limits: GraphLimits }): boolean`：只读节点不需要；否则 `fanoutAfter > autoMaxFanout` 或 `totalAfter > autoMaxTotal` 时需要

- [ ] **Step 1：写失败的测试**

```ts
const n = (id: string, status: NodeStatus, dependsOn: string[] = [], parentId: string | null = 'm'): SchedNode =>
  ({ id, parentId, status, dependsOn, superseded: false });
test('starts queued nodes whose dependencies are done, up to the parallel cap', () => {
  const nodes = [n('m', 'running', [], null), n('a', 'queued'), n('b', 'queued', ['a']), n('c', 'queued'), n('d', 'queued')];
  expect(readyToStart(nodes, 2)).toEqual(['a', 'c']);
  expect(readyToStart([...nodes.slice(0, 1), n('a', 'running'), ...nodes.slice(2)], 2)).toEqual(['c']);
});
test('a node depending on a failed node never becomes ready', () => {
  expect(readyToStart([n('m', 'running', [], null), n('a', 'failed'), n('b', 'queued', ['a'])], 2)).toEqual([]);
});
test('barrier: wake only when no child is active or startable', () => {
  const nodes = [n('m', 'running', [], null), n('a', 'done'), n('b', 'running')];
  expect(wakeReason('m', nodes, 1, true)).toBeNull();
  expect(wakeReason('m', nodes, 1, false)).toBe('reports');
  expect(wakeReason('m', [nodes[0]!, n('a', 'done'), n('b', 'failed')], 2, true)).toBe('reports');
  expect(wakeReason('m', [nodes[0]!, n('a', 'done')], 0, true)).toBe('idle');
});
test('stall counter', () => {
  let s = { count: 0, replans: 0 };
  s = nextStall(s, { childrenFinishedDone: 0, mergedCommits: 0, agentLooping: false }); expect(s.count).toBe(1);
  s = nextStall(s, { childrenFinishedDone: 1, mergedCommits: 1, agentLooping: false }); expect(s.count).toBe(0);
  s = nextStall(s, { childrenFinishedDone: 1, mergedCommits: 1, agentLooping: true }); expect(s.count).toBe(1);
  expect(isStalled({ count: 3, replans: 0 }, 3)).toBe(true);
  expect(afterReplan({ count: 3, replans: 1 })).toEqual({ count: 0, replans: 2 });
});
test('approval guard', () => {
  expect(needsApproval({ readOnly: true }, { fanoutAfter: 9, totalAfter: 20, limits: DEFAULT_LIMITS })).toBe(false);
  expect(needsApproval({ readOnly: false }, { fanoutAfter: 4, totalAfter: 8, limits: DEFAULT_LIMITS })).toBe(false);
  expect(needsApproval({ readOnly: false }, { fanoutAfter: 5, totalAfter: 6, limits: DEFAULT_LIMITS })).toBe(true);
});
```

- [ ] **Step 2：运行确认失败** — Run: `npm test -w @trellis/kernel -- test/graph/scheduler.test.ts`；Expected: FAIL
- [ ] **Step 3：实现 `src/graph/scheduler.ts`**
- [ ] **Step 4：运行确认通过** — 同上命令；Expected: PASS
- [ ] **Step 5：提交**

```bash
git add packages/kernel/src/graph/scheduler.ts packages/kernel/test/graph/scheduler.test.ts
git commit -m "feat(kernel): scheduling decisions — readiness, barrier wake, stall counter, approval guard"
```

---

### Task 6：节点工具 MCP 服务

**Files:**
- Modify: `packages/kernel/package.json`（加依赖 `@modelcontextprotocol/sdk`、`zod`，版本用 `npm view` 查到的当前稳定版，`zod` 取 SDK 支持的主版本）
- Create: `src/mcp/toolServer.ts`
- Test: `test/mcp/toolServer.test.ts`

**Interfaces:**
- Consumes: `PlanSpec`（Task 4）、`Vendor`、`McpEndpoint`（Task 1）。
- Produces:
  - `type Toolset = 'planner' | 'worker'`（planner：`plan_submit`、`node_add`、`node_message`、`node_rerun`、`task_finish`、`ask_human`、`report_progress`；worker：`ask_human`、`report_progress`）
  - `interface ToolReply { ok: boolean; text: string }`（`ok: false` 时作为 MCP 结果的 `isError: true` 返回）
  - `interface ToolHandlers { planSubmit(nodeId: string, plan: PlanSpec): Promise<ToolReply>; nodeAdd(nodeId: string, plan: PlanSpec): Promise<ToolReply>; nodeMessage(nodeId: string, a: { key: string; message: string }): Promise<ToolReply>; nodeRerun(nodeId: string, a: { key: string; vendor?: Vendor; model?: string; note?: string }): Promise<ToolReply>; taskFinish(nodeId: string, a: { outcome: 'done' | 'failed'; summary: string }): Promise<ToolReply>; askHuman(nodeId: string, a: { question: string }): Promise<ToolReply>; reportProgress(nodeId: string, a: LedgerEntry): Promise<ToolReply> }`
  - `interface ToolHost { register(nodeId: string, toolset: Toolset): McpEndpoint; unregister(nodeId: string): void; close(): Promise<void> }`
  - `type StartTools = (h: ToolHandlers) => Promise<ToolHost>`
  - `startToolServer: StartTools`：在 `127.0.0.1` 的随机端口上起 HTTP 服务；`register` 生成 `crypto.randomBytes(24).toString('base64url')` 令牌，返回 `{ name: 'trellis', url: 'http://127.0.0.1:<port>/mcp/<token>' }`；无状态 streamable HTTP（每个 POST 新建 `McpServer` + 传输层，`sessionIdGenerator: undefined`，开启 JSON 响应）；未知令牌 → 404；GET / DELETE → 405。

- [ ] **Step 1：写失败的测试**（用 SDK 的 `Client` + `StreamableHTTPClientTransport` 真连）

```ts
test('planner and worker nodes see different tools', async () => {
  const host = await startToolServer(recordingHandlers());
  const p = await connect(host.register('n1', 'planner')); const w = await connect(host.register('n2', 'worker'));
  expect((await p.listTools()).tools.map((t) => t.name).sort()).toEqual(
    ['ask_human', 'node_add', 'node_message', 'node_rerun', 'plan_submit', 'report_progress', 'task_finish']);
  expect((await w.listTools()).tools.map((t) => t.name).sort()).toEqual(['ask_human', 'report_progress']);
});
test('a tool call reaches the handler with the caller node id and parsed arguments', async () => {
  await client.callTool({ name: 'plan_submit', arguments: { nodes: [base] } });
  expect(calls).toContainEqual(['planSubmit', 'n1', { nodes: [base] }]);
});
test('handler ok:false becomes an MCP error result with the text', async () => {});
test('arguments that fail the schema are rejected without calling the handler', async () => {});
test('unknown token gets 404; unregistered token stops working', async () => {});
test('server listens on 127.0.0.1 only and close() frees the port', async () => {});
```

- [ ] **Step 2：运行确认失败** — Run: `npm test -w @trellis/kernel -- test/mcp`；Expected: FAIL
- [ ] **Step 3：安装依赖并实现**；工具的输入 schema 用 zod 写，字段与 `PlanSpec`、`ToolHandlers` 一致；每个工具的 `description` 用一两句英文说明用途（模型靠它决定怎么调用）。
- [ ] **Step 4：运行确认通过** — Run: `npm test -w @trellis/kernel -- test/mcp`；Expected: PASS；`npm ls @modelcontextprotocol/sdk zod` 显示的许可证为 MIT
- [ ] **Step 5：提交**

```bash
git add packages/kernel/package.json package-lock.json packages/kernel/src/mcp packages/kernel/test/mcp
git commit -m "feat(kernel): node tools MCP server on loopback with per-node tokens"
```

---

### Task 7：适配器支持图节点（MCP、命令白名单、只读、关子 agent）

**Files:**
- Modify: `src/core/types.ts`（`Autonomy` 加 `'read'`；`TurnRequest` 加字段）、`src/adapters/claude/command.ts`、`src/adapters/codex/command.ts`、`src/cli/args.ts`（`--autonomy` 仍只接受 `edits|full`，`read` 只给内核内部用）
- Test: `test/adapters/claude/command.test.ts`、`test/adapters/codex/command.test.ts`
- Create: `test/live/mcpTools.live.test.ts`

**Interfaces:**
- Consumes: `McpEndpoint`（Task 1）、`startToolServer`（Task 6）。
- Produces：`TurnRequest` 新增 `mcp?: McpEndpoint; allowCommands?: string[]; noSubagents?: boolean`；`Autonomy = 'read' | 'edits' | 'full'`。

参数对照（核实后以实际为准，并更新两个 `command.ts` 顶部的核实注释）：

| 请求 | Claude | Codex |
|---|---|---|
| `autonomy: 'read'` | `--permission-mode default` + `--disallowedTools Write Edit MultiEdit NotebookEdit` | 新会话 `--sandbox read-only`；续接 `-c sandbox_mode="read-only"` |
| `mcp` | `--mcp-config '{"mcpServers":{"trellis":{"type":"http","url":"<url>"}}}'` + `--allowedTools mcp__trellis` | `-c mcp_servers.trellis.url="<url>"` |
| `allowCommands` | 每条命令加 `--allowedTools "Bash(<cmd>:*)"`；Windows 上 Claude 用 PowerShell 工具，核实它是否接受同样的前缀规则（如 `PowerShell(<cmd>:*)`），接受就一起加 | 无需参数（workspace-write 沙箱里本来就能跑命令），在注释里写明 |
| `noSubagents` | `--disallowedTools` 加上派生子 agent 的工具名（从 live 运行的 `system/init` 的 `tools` 列表核实是 `Task` 还是 `Agent`） | 核实 codex-cli 0.172 有没有关闭子 agent 的配置项；有就加 `-c`，没有就在注释里写明"无此设置" |

Claude 的 `--allowedTools` 和 `--disallowedTools` 各只出现一次，所有条目合并成一个列表跟在后面。

- [ ] **Step 1：写失败的单元测试**

```ts
test('claude: mcp endpoint, allow-listed commands, no subagents', () => {
  const s = buildClaudeCommand({ prompt: 'p', autonomy: 'edits', mcp: { name: 'trellis', url: 'http://127.0.0.1:5/mcp/t' },
    allowCommands: ['npm test'], noSubagents: true }, {});
  const cfg = JSON.parse(s.args[s.args.indexOf('--mcp-config') + 1]!);
  expect(cfg).toEqual({ mcpServers: { trellis: { type: 'http', url: 'http://127.0.0.1:5/mcp/t' } } });
  expect(s.args).toContain('mcp__trellis'); expect(s.args).toContain('Bash(npm test:*)');
  expect(s.args.join(' ')).not.toContain('p\n');           // 提示词仍只走 stdin
});
test('claude: read autonomy cannot edit', () => { /* --permission-mode default，disallowed 里有 Write 和 Edit */ });
test('codex: mcp endpoint via -c, read-only sandbox on new and resumed sessions', () => {
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'read', mcp }, {}).args).toEqual(expect.arrayContaining(['--sandbox', 'read-only', '-c', 'mcp_servers.trellis.url="http://127.0.0.1:5/mcp/t"']));
  expect(buildCodexCommand({ prompt: 'p', autonomy: 'read', resumeSessionId: 's' }, {}).args).toContain('sandbox_mode="read-only"');
});
test('requests without the new fields build exactly the Plan 1 commands', () => { /* 与原有断言一致 */ });
test('the CLI still accepts only edits|full for --autonomy', () => {
  expect(() => parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'single-claude', '--autonomy', 'read'])).toThrow(/autonomy/);
});
```

- [ ] **Step 2：运行确认失败** — Run: `npm test -w @trellis/kernel -- test/adapters`；Expected: FAIL
- [ ] **Step 3：实现**两个 `buildCommand`。
- [ ] **Step 4：运行确认通过** — 同上；Expected: PASS
- [ ] **Step 5：写 live 测试** `test/live/mcpTools.live.test.ts`（每个厂商一个用例，超时 180 秒，`cwd` 为 `git init` 过的临时目录）：起 `startToolServer`（记录调用的处理函数），`register('n1', 'worker')`，`autonomy: 'edits'`、`noSubagents: true`，提示词：`Call the report_progress tool from the trellis MCP server with satisfied=false, looping=false, progressing=true, next="done". Then reply with the single word OK.`。断言：处理函数收到一次 `reportProgress('n1', …)`、`turn_completed.ok` 为 true、没有 `notice` 提示"需要审批"。Claude 再加一个用例：`allowCommands: ['node --version']`，提示词要求运行 `node --version` 并回复版本号，断言 `tool_result.isError` 为 false。
- [ ] **Step 6：运行 live 测试**（会用到少量额度）

Run（PowerShell）：`$env:TRELLIS_LIVE='1'; npm test -w @trellis/kernel -- test/live/mcpTools.live.test.ts`
Expected：全部 PASS。如果 Codex 在 `exec` 模式下要求审批 MCP 调用、或 Claude 的 Windows PowerShell 工具不认前缀规则，找到能用的设置并同步改 `command.ts` 和单元测试；实在没有就在报告里写明，并保证闸门仍由内核运行（D1）。
- [ ] **Step 7：提交**

```bash
git add packages/kernel/src/core/types.ts packages/kernel/src/adapters packages/kernel/src/cli/args.ts packages/kernel/test/adapters packages/kernel/test/live/mcpTools.live.test.ts
git commit -m "feat(kernel): adapters pass MCP endpoint, command allow-list, read-only mode, no subagents"
```

---

### Task 8：节点运行器（跑到过闸门为止）

**Files:**
- Create: `src/graph/nodeRunner.ts`、`test/helpers/graphHarness.ts`（本任务先放脚本化执行器）
- Test: `test/graph/nodeRunner.test.ts`

**Interfaces:**
- Consumes: Task 1 的 repo 函数、Task 2 的 `commitAll`、Task 3 的 `runGate` / `gateEvidence`、Task 4 的 `renderFixPrompt`、Task 7 的 `TurnRequest`、Plan 1 的 `runTurn`、`getAdapter`。
- Produces:
  - `interface TurnInput { node: NodeRecord; prompt: string; resume: boolean; autonomy: Autonomy; mcp?: McpEndpoint; allowCommands: string[]; noSubagents: boolean; timeoutMs: number; signal: AbortSignal }`
  - `interface TurnExecutor { run(input: TurnInput): Promise<TurnOutcome> }`（实现负责把事件写进 `events` 表、记下会话 id；绝不 reject）
  - `createCliExecutor(deps: { db: Db; adapterFor?: (v: Vendor) => AgentAdapter; onEvent?: (nodeId: string, e: AgentEvent) => void }): TurnExecutor`（`resume: true` 时用 `node.sessionId`；`cwd` 用 `node.cwd`；`adapterFor` 默认 `getAdapter`）
  - `type NodeRunResult = { status: 'passed'; finalText: string; gate: GateResult; commit: string | null } | { status: 'failed'; finalText?: string; gate: GateResult | null; error: string } | { status: 'canceled' }`
  - `runNodeUntilGate(deps: { db: Db; exec: TurnExecutor }, node: NodeRecord, first: { prompt: string; resume: boolean }, cfg: { autonomy: Autonomy; mcp?: McpEndpoint; noSubagents: boolean; gateFixMax: number; checkTimeoutMs: number; turnTimeoutMs: number; signal: AbortSignal }): Promise<NodeRunResult>`
- 测试辅助：`scriptedExecutor(script: (input: TurnInput) => Promise<Partial<TurnOutcome> & { writes?: Record<string, string> }>): TurnExecutor & { calls: TurnInput[] }`——按脚本往 `input.node.cwd` 写文件，返回结果（默认 `ok: true`、`finalText: 'did it'`、`sessionId: 's-<key>'`），并记下每次调用。

行为约定：进入时节点必须是 `running`。一轮对话 `ok` → `verifying` → `runGate(node.doneCommands, node.cwd)`；通过 → 非只读节点 `commitAll(node.cwd, 'trellis(<key>): <title>')` → 返回 `passed`，节点**停在 `verifying`**（等编排器合并后再标 `done`）。未通过且 `gateAttempts < gateFixMax` → 记 `gate_fail` 指标、`gateAttempts + 1`、`verifying → running`、用 `tag('kernel', renderFixPrompt(证据, 第几次, 上限))` 续接同一会话，再来一遍。次数用完 → 记 `gate_fail`、节点 `failed`（错误写 `gate failed after N fix attempts`）、返回 `failed` 和最后一次闸门结果。对话失败 → 节点 `failed`，错误用 `TurnOutcome.error`；取消 → 节点 `canceled`。`allowCommands` 取 `node.doneCommands`；只读节点用 `autonomy: 'read'`。

- [ ] **Step 1：写失败的测试**（真实临时仓库 + worktree + 真实检查命令 `node -e "process.exit(require('fs').existsSync('ok.txt')?0:1)"`）

```ts
test('passes the gate on the first try and commits', async () => {
  const exec = scriptedExecutor(async () => ({ writes: { 'ok.txt': 'ok' } }));
  const r = await runNodeUntilGate({ db, exec }, node, { prompt: 'brief', resume: false }, cfg);
  expect(r).toMatchObject({ status: 'passed', commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
  expect(getNode(db, node.id)!.status).toBe('verifying');
  expect(exec.calls[0]!.allowCommands).toEqual(node.doneCommands);
});
test('a failed gate sends the evidence back to the same session and passes on the fix', async () => {
  // 第 1 次不写 ok.txt，第 2 次写 → passed；calls[1].resume === true；calls[1].prompt 以 '[from: kernel]' 开头且含检查命令
  // getNode().gateAttempts === 1；countMetrics().gate_fail === 1
});
test('fails after gateFixMax fix attempts', async () => {
  // 从不写 ok.txt，gateFixMax 2 → status failed，共 3 次调用，节点 failed，gate_fail === 3
});
test('a failed turn fails the node with the CLI error', async () => {});
test('abort cancels the node', async () => {});
test('a read-only node runs with read autonomy, passes a gate of kind none and commits nothing', async () => {});
```

- [ ] **Step 2：运行确认失败** — Run: `npm test -w @trellis/kernel -- test/graph/nodeRunner.test.ts`；Expected: FAIL
- [ ] **Step 3：实现 `src/graph/nodeRunner.ts` 和测试辅助**
- [ ] **Step 4：运行确认通过** — 同上；Expected: PASS
- [ ] **Step 5：提交**

```bash
git add packages/kernel/src/graph/nodeRunner.ts packages/kernel/test/graph/nodeRunner.test.ts packages/kernel/test/helpers/graphHarness.ts
git commit -m "feat(kernel): node runner with done gate and in-place fix loop"
```

---

### Task 9：编排器主干

**Files:**
- Create: `src/graph/human.ts`、`src/graph/merge.ts`、`src/graph/toolHandlers.ts`、`src/graph/orchestrator.ts`
- Modify: `test/helpers/graphHarness.ts`（加内存工具宿主）
- Test: `test/graph/orchestrator.test.ts`

**Interfaces:**
- Consumes: Task 1–8 的全部产出。
- Produces:
  - `type ApprovalKind = 'plan' | 'node_add' | 'rerun' | 'replan' | 'final_merge'`
  - `interface HumanChannel { readonly headless: boolean; ask(nodeId: string, question: string, signal: AbortSignal): Promise<string>; approve(kind: ApprovalKind, detail: string): Promise<boolean> }`
  - `headlessHuman(): HumanChannel`（`ask` 返回 `HEADLESS_ANSWER`，`approve` 返回 `true`；编排器在 `headless` 为 true 时为每次批准记 `auto_approval`、每次提问记 `ask_human`）
  - `mergeChild(ctx, parent: NodeRecord, child: NodeRecord): Promise<{ ok: true; commit: string | null } | { ok: false; conflicts: string[] }>`（本任务：冲突就 `abortMerge`、记 `merge_conflict`；Task 10 加父节点解决）
  - `interface GraphRunInput { db: Db; repoPath: string; dataDir: string; taskTitle: string; taskText: string; masterVendor: Vendor; vendors: Vendor[]; models: Partial<Record<Vendor, string>>; autonomy: Exclude<Autonomy, 'read'>; exec: TurnExecutor; startTools: StartTools; human: HumanChannel; limits: GraphLimits; turnTimeoutMs: number; taskTimeoutMs: number; signal: AbortSignal; onNotice?: (text: string) => void }`
  - `interface GraphRunResult { taskId: string; masterNodeId: string; status: 'done' | 'failed' | 'canceled'; error?: string; summary?: string; mergedToTarget: boolean; keptWorktrees: boolean }`
  - `runGraphTask(input: GraphRunInput): Promise<GraphRunResult>`（从不 reject；仓库检查失败也返回 `failed` 并带 `GitError` 的消息，但此时不建任务——`taskId` 为空字符串）
- 测试辅助：`memoryToolHost(): { start: StartTools; handlers(): ToolHandlers }`（`register` 返回假地址 `{ name: 'trellis', url: 'memory://<nodeId>' }`），脚本化执行器的脚本通过它拿到处理函数，模拟模型调用工具。

主循环约定（`orchestrator.ts`）：
1. `inspectRepo` → 建任务（`mode: 'graph'`）→ `setTaskGitInfo` → 建主节点（`key: 'master'`、`depth 0`、`role 'orchestrator'`）→ 在 `branchName(task, 'master', 1)` 上建 worktree → 注册 `planner` 工具 → 主节点走 `pending → approved → queued → running`。
2. 第一轮：`renderPlannerPrompt`。`planSubmit` 处理函数：`validatePlan`（不通过就把错误列表返回给模型）→ 通过就建 `pending` 子节点和 `dispatch` / `depends_on` 边 → `human.approve('plan', …)` → 子节点 `approved → queued`、`setTaskPlan`。主节点这一轮结束仍没有被接受的计划 → 用 `renderPlanNudge` 再催（记 `kernel_nudge`），最多 `planNudges` 次，之后任务失败：`master produced no plan`。
3. **所有状态改动都在一个循环里串行处理**：节点运行和主节点的对话都是 promise，结束时往内部事件队列推一条事件；循环每次取一条处理，然后：启动 `readyToStart` 给出的节点（建 worktree：写代码的节点从父分支当前提交切新分支；只读节点在父分支当前提交建游离 worktree；`updateNode` 写入 `cwd`、`branch`、`baseCommit`；`queued → running`；注册 `worker` 工具；`runNodeUntilGate`，首条提示为 `renderBrief`）；处理合并队列（只在父节点没有对话在跑时合并；合并成功 → 子节点 `done`，生成 `ChildReport`、`summary` 写回节点；冲突 → 子节点 `failed`，错误为 `merge conflict: <files>`）；按 `wakeReason` 唤醒父节点（`renderWake`，附上待交报告和节点状态表），`idle` 唤醒用 `renderFinishNudge`（记 `kernel_nudge`，超过 `finishNudges` 次任务失败：`master did not finish`）。
4. 子节点只在"创建它的那一轮对话结束后"才启动；工具调用永远不会直接启动节点。主节点的对话直接用 `exec.run`（不过闸门）：`autonomy: 'edits'`、`mcp` 为 planner 端点、`allowCommands: []`、`noSubagents: false`；子节点 `noSubagents: true`。主节点在整个运行期间保持 `running`，收尾时 `done` 走 `running → verifying → done`，失败走 `running → failed`，取消走 `canceled`。
5. `taskFinish`：`outcome: 'done'` 要求除主节点外、所有未被取代的节点都是 `done`，否则返回 `ok: false` 并列出未完成的节点；`outcome: 'failed'` 随时可以。被接受后记下摘要，主节点这一轮结束后收尾。
6. 收尾：`done` → `human.approve('final_merge', …)` → 再次 `inspectRepo`，目标分支没变且干净 → 在用户仓库里 `mergeBranch(repoPath, masterBranch, 'trellis: <title>')` → 成功则删掉所有 worktree 和本任务分支，主节点 `verifying → done`，任务 `done`，`mergedToTarget: true`；目标分支变了或不干净 → 任务仍为 `done` 但 `mergedToTarget: false`，保留分支并 `onNotice` 告诉用户手动合并的命令。`failed` → 取消所有未结束的节点，任务 `failed`，保留 worktree。
7. 取消（`signal`）或整体超时（`taskTimeoutMs`）→ 中止所有在跑的对话和检查 → 所有未结束的节点 `canceled`（超时时任务为 `failed`，错误 `task timed out`；取消时任务为 `canceled`）→ 不碰目标分支、保留 worktree。
8. 主节点轮数超过 `maxMasterRounds` → 任务失败：`master exceeded <n> rounds`。

- [ ] **Step 1：写失败的测试**（真实临时仓库，带空格和中文路径；脚本化执行器 + 内存工具宿主；检查命令用 `node -e "process.exit(require('fs').existsSync('<file>')?0:1)"`）

```ts
test('happy path: plan, two dependent children, one barrier wake, finish, merged into main', async () => {
  // master 第 1 轮：planSubmit a、b（b dependsOn a，b 的检查要求 a.txt 和 b.txt 都在）
  // a 写 a.txt；b 写 b.txt；master 第 2 轮（唤醒）：taskFinish done
  const r = await runGraphTask(input);
  expect(r).toMatchObject({ status: 'done', mergedToTarget: true, keptWorktrees: false });
  expect(fs.existsSync(path.join(repo.dir, 'a.txt')) && fs.existsSync(path.join(repo.dir, 'b.txt'))).toBe(true);
  expect(masterCalls()).toHaveLength(2);                        // 屏障：只唤醒一次
  expect(masterCalls()[1]!.prompt).toContain('a') ; expect(masterCalls()[1]!.prompt).toContain('b');
  expect(await gitBranches(repo.dir, 'trellis/*')).toEqual([]);  // 分支已清理
  expect(countMetrics(db, r.taskId)).toMatchObject({ auto_approval: 2, kernel_nudge: 0 }); // plan + final_merge
});
test('never runs more than maxParallel children at once', async () => { /* 3 个独立节点、maxParallel 2，执行器里记录并发峰值 === 2 */ });
test('a child that fails its gate wakes the master with the evidence; finishing as failed leaves main untouched', async () => {
  // main 的提交在运行前后不变；r.status === 'failed'；r.keptWorktrees === true
});
test('task_finish done is refused while a child is not done', async () => { /* 处理函数返回 ok:false，文本里有该节点的 key */ });
test('a master that never submits a plan is nudged twice, then the task fails', async () => {
  // r.error === 'master produced no plan'；kernel_nudge === 2；主节点被调用 3 次
});
test('an invalid plan gets readable errors back and can be resubmitted in the same turn', async () => {});
test('two children editing the same file: the second merge is aborted cleanly', async () => {
  // 第二个子节点 failed，错误以 'merge conflict' 开头；主 worktree `git status --porcelain` 为空；merge_conflict === 1
});
test('abort mid-run cancels every unfinished node and leaves main untouched', async () => {});
test('task timeout fails the task and cancels running nodes', async () => {});
test('a dirty repo is refused before anything is created', async () => {
  // r.status === 'failed'，r.error 含 'uncommitted changes'，数据库里没有任务，仓库里没有 trellis/* 分支
});
```

- [ ] **Step 2：运行确认失败** — Run: `npm test -w @trellis/kernel -- test/graph/orchestrator.test.ts`；Expected: FAIL
- [ ] **Step 3：实现四个文件**（`orchestrator.ts` 只放主循环和生命周期；工具处理逻辑放 `toolHandlers.ts`；合并放 `merge.ts`）
- [ ] **Step 4：运行全部测试确认通过** — Run: `npm test -w @trellis/kernel`；Expected: PASS
- [ ] **Step 5：提交**

```bash
git add packages/kernel/src/graph packages/kernel/test/graph packages/kernel/test/helpers/graphHarness.ts
git commit -m "feat(kernel): graph orchestrator — plan, dispatch, gate, merge, barrier wake, finish"
```

---

### Task 10：编排器扩展——冲突由父节点解决、重开、重跑、加节点、求助、停滞

**Files:**
- Modify: `src/graph/merge.ts`、`src/graph/toolHandlers.ts`、`src/graph/orchestrator.ts`
- Test: `test/graph/orchestratorExtras.test.ts`

**Interfaces:**
- Consumes: Task 9 的全部；`repointDependencies`、`appendLedger`（Task 1）；`nextStall`、`isStalled`、`needsApproval`（Task 5）；`renderConflictPrompt`、`renderReplanPrompt`（Task 4）。
- Produces（行为，不新增导出）：
  - **合并冲突**：先让父节点解决——父节点用 `tag('kernel', renderConflictPrompt(key, files))` 续接一轮（只在它没有对话在跑时），结束后 `finishMerge`；成功 → 子节点 `done`；仍有冲突 → `abortMerge`，子节点 `failed`（`merge conflict unresolved: <files>`）。每次冲突记一次 `merge_conflict`。
  - **`node_message(key, message)`**：只能发给自己的子节点。子节点 `failed` → 重开（`failed → running`，记 `reopen`，`gateAttempts` 归零，用 `tag('parent', message)` 续接同一会话，worktree 不变）。子节点 `done` → 返回 `ok: false`："node is done; use node_rerun"。在跑或排队 → 返回 `ok: false`："node is busy; wait for its report"。
  - **`node_rerun(key, vendor?, model?, note?)`**：`human.approve('rerun', …)`；建同 key、`version + 1`、`supersedes` 指向旧节点的新节点（可换厂商和模型），新分支从父分支当前提交切出；简报 = 旧简报 + `tag('parent', note)` + 上一版的摘要或错误；`repointDependencies(old, new)`；已经开始或完成的依赖方 → `onNotice` 提示"可能已失效"；记 `rerun`。只能对 `failed` 或 `done` 的子节点用。
  - **`node_add(plan)`**：用现有 key 和计数调用 `validatePlan`；`needsApproval` 为 true 时 `human.approve('node_add', …)`；新节点直接 `approved → queued`，在本轮结束后启动；记 `node_added`（每个节点一次）。
  - **`ask_human(question)`**：节点 `running → waiting_input`，`await human.ask(...)`，回到 `running`，把回答作为工具结果返回（回答前加 `[from: user]`；无头时就是 `HEADLESS_ANSWER`）。
  - **`report_progress(entry)`**：`appendLedger(source 'agent')`；本轮的 `looping` 进入停滞计算。
  - **停滞**：主节点每轮唤醒对话结束后，用"本轮新完成的子节点数、合并提交数、模型是否报告在循环"计算 `nextStall`，并 `appendLedger(source 'kernel')`；`isStalled` → 主节点 `running → stalled`（记 `stall`）→ 若 `replans < maxReplans`：`human.approve('replan', …)`，`stalled → running`（记 `replan`），状态改为 `afterReplan(s)`，用 `tag('kernel', renderReplanPrompt(…))` 续接；否则任务失败：`stalled after <n> replans`（`n` 为已做的重新规划次数）。

- [ ] **Step 1：写失败的测试**

```ts
test('the master resolves a merge conflict and the child is done', async () => {
  // 两个子节点改同一行；冲突时主节点脚本写入合并结果（去掉冲突标记）
  // 断言：主节点收到的提示以 '[from: kernel]' 开头且含冲突文件名；两个子节点都 done；merge_conflict === 1；任务 done
});
test('an unresolved conflict is aborted and the child fails', async () => {});
test('node_message reopens a failed child in the same session and worktree', async () => {
  // 子节点第一次闸门次数用完 → failed → 主节点 node_message → 子节点再次运行时 resume === true、cwd 不变、prompt 以 '[from: parent]' 开头 → done
  // reopen === 1
});
test('node_message to a done node is refused', async () => {});
test('node_rerun creates version 2 on a new branch and moves pending dependents', async () => {
  // a 失败、b 依赖 a 且在排队 → rerun a（换 vendor 为 codex）→ a v2 的 supersedes === a v1 的 id；b 的依赖指向 v2；最终 done
  // rerun === 1，auto_approval 计入
});
test('node_add beyond the auto limits asks for approval (auto-approved and counted when headless)', async () => {});
test('ask_human in headless mode returns the fixed answer and counts it', async () => {
  // 子节点脚本调用 askHuman → 收到 '[from: user]\n' + HEADLESS_ANSWER；调用期间节点状态为 waiting_input；ask_human === 1
});
test('a master that makes no progress is marked stalled, replanned up to the cap, then the task fails', async () => {
  // limits: { stallThreshold: 2, maxReplans: 1, gateFixMax: 0 }；子节点从不写 ok.txt（每次都闸门失败）；
  // 主节点每次被唤醒（含重新规划那一轮）都用 node_message 重开它 → 每轮都没有进展
  // 断言：stall === 2，replan === 1，r.status === 'failed'，r.error === 'stalled after 1 replans'；
  // listLedger(主节点) 里有 source 'kernel' 的记录；重新规划那一轮的提示以 '[from: kernel]' 开头
});
test('the master is stopped after maxMasterRounds', async () => {});
```

- [ ] **Step 2：运行确认失败** — Run: `npm test -w @trellis/kernel -- test/graph/orchestratorExtras.test.ts`；Expected: FAIL
- [ ] **Step 3：实现**
- [ ] **Step 4：运行全部测试确认通过** — Run: `npm test -w @trellis/kernel`；Expected: PASS
- [ ] **Step 5：提交**

```bash
git add packages/kernel/src/graph packages/kernel/test/graph/orchestratorExtras.test.ts
git commit -m "feat(kernel): conflict resolution by parent, reopen, rerun, node_add guard, ask_human, stall detection"
```

---

### Task 11：`--mode graph` 命令行、图模式指标、端到端冒烟

**Files:**
- Create: `src/graph/metrics.ts`
- Modify: `src/cli/args.ts`、`src/cli/main.ts`、`src/cli/output.ts`
- Test: `test/graph/metrics.test.ts`、`test/cli/args.test.ts`、`test/live/graph.live.test.ts`

**Interfaces:**
- Consumes: `runGraphTask`、`createCliExecutor`、`startToolServer`、`headlessHuman`、`DEFAULT_LIMITS`、`computeNodeMetrics`（Plan 1）、`countMetrics`、`listNodes`、`listEvents`。
- Produces:
  - `RunArgs` 新增 `graph?: GraphArgs`；`GraphArgs = { master: Vendor; vendors: Vendor[]; models: Partial<Record<Vendor, string>>; maxParallel: number; gateFixMax: number; taskTimeoutMin: number }`
  - 新参数（只在 `--mode graph` 下有效，在单节点模式下用就报 `UsageError`）：`--master claude|codex`（默认 `claude`）、`--vendors claude,codex`（默认两个都要，必须包含 master）、`--claude-model M`、`--codex-model M`、`--max-parallel N`（1–8，默认 2）、`--gate-fix-max N`（0–5，默认 2）、`--task-timeout-min N`（1–35791，默认 480）。`--timeout-min` 在图模式下表示每轮对话的超时。
  - `--mode graph` 必须带 `--no-human`，否则 `UsageError`：`graph mode currently needs --no-human (interactive approval arrives with the UI)`；图模式下用 `--model` 或 `--config-dir` → `UsageError`（分别提示用 `--claude-model` / `--codex-model`，以及"按厂商的配置目录随账户功能提供"）。
  - `computeGraphMetrics(db: Db, result: GraphRunResult, startedAtMs: number, endedAtMs: number): GraphMetricsJson`：

```ts
interface GraphMetricsJson {
  taskId: string; mode: 'graph'; status: 'done' | 'failed' | 'canceled'; durationMs: number; error: string | null;
  mergedToTarget: boolean; keptWorktrees: boolean; summary: string | null;
  totals: { turns: number; inputTokens: number; outputTokens: number; cachedInputTokens: number; costUsd: number | null; toolCalls: number; fileChanges: number };
  counters: { humanNudges: 0; kernelNudges: number; autoApprovals: number; askHuman: number; gateFailures: number;
    mergeConflicts: number; reworks: number; stalls: number; replans: number; nodesAdded: number };
  nodes: { nodeId: string; key: string | null; title: string; parentId: string | null; depth: number; vendor: string;
    model: string | null; version: number; status: NodeStatus; gateAttempts: number; metrics: NodeMetrics }[];
}
```
  `reworks = reopen + rerun`；`costUsd` 只要有一个节点有数就求和，否则 `null`；每个节点的 `metrics` 用它自己的事件算。

- [ ] **Step 1：写失败的测试**

```ts
// args.test.ts
test('graph mode parses its flags with defaults', () => {
  expect(parseRunArgs(['--task', 't', '--repo', 'r', '--mode', 'graph', '--no-human']).graph).toEqual(
    { master: 'claude', vendors: ['claude', 'codex'], models: {}, maxParallel: 2, gateFixMax: 2, taskTimeoutMin: 480 });
});
test.each([
  [['--mode', 'graph'], /--no-human/],
  [['--mode', 'graph', '--no-human', '--model', 'x'], /--claude-model/],
  [['--mode', 'graph', '--no-human', '--vendors', 'codex', '--master', 'claude'], /master/],
  [['--mode', 'graph', '--no-human', '--max-parallel', '9'], /max-parallel/],
  [['--mode', 'single-codex', '--max-parallel', '2'], /only for --mode graph/],
])('rejects %j', (extra, re) => { expect(() => parseRunArgs(['--task', 't', '--repo', 'r', ...extra])).toThrow(re); });
// metrics.test.ts
test('aggregates node metrics and counters', () => {
  // 造一个任务：master + 2 个子节点，各写几条 usage / tool_call 事件，记 reopen 1、rerun 1、auto_approval 2
  const m = computeGraphMetrics(db, result, 0, 1000);
  expect(m.totals.inputTokens).toBe(/* 三个节点之和 */);
  expect(m.counters).toMatchObject({ humanNudges: 0, reworks: 2, autoApprovals: 2 });
  expect(m.nodes.map((n) => n.key)).toEqual(['master', 'a', 'b']);
});
```

- [ ] **Step 2：运行确认失败** — Run: `npm test -w @trellis/kernel -- test/cli test/graph/metrics.test.ts`；Expected: FAIL
- [ ] **Step 3：实现**：`main.ts` 的图模式分支懒加载 `runGraphTask` 等模块，用 `createCliExecutor`（`onEvent` 打印 `[<key>] <summarize(e)>`）、`startToolServer`、`headlessHuman()`、`{ ...DEFAULT_LIMITS, maxParallel, gateFixMax }`；信号处理和退出码与单节点模式一致（`done` 0、`failed` 1、`canceled` 130）；任务结束时如果保留了 worktree，在 stderr 打印它们所在的目录。
- [ ] **Step 4：运行全部测试、类型检查和构建** — Run: `npm test` 然后 `npm run typecheck` 然后 `npm run build`；Expected: 全部 PASS
- [ ] **Step 5：写 live 冒烟测试** `test/live/graph.live.test.ts`（超时 40 分钟）：在 `makeTempRepo()` 建的仓库（带空格和中文路径、有初始提交）里跑 `runGraphTask`（真实执行器、真实工具服务、`headlessHuman()`、`masterVendor: 'claude'`、`vendors: ['claude', 'codex']`），任务：`Create a tiny Python project: calc.py with add(a, b) and sub(a, b); test_calc.py using unittest that covers both; main.py that prints add(2, 3). Split the work so that tests are written by a different node than calc.py.`。断言：`status === 'done'`、`mergedToTarget === true`、仓库 `main` 上有 `calc.py`、`test_calc.py`、`main.py`，`python -m unittest test_calc` 退出码 0，`git worktree list` 只剩主仓库，`git branch --list "trellis/*"` 为空，仓库工作目录里没有任何 trellis 自己的文件，`counters.humanNudges === 0`。
- [ ] **Step 6：运行 live 冒烟**（会用到额度）

Run（PowerShell）：`$env:TRELLIS_LIVE='1'; npm test -w @trellis/kernel -- test/live/graph.live.test.ts`
Expected：PASS。再用构建好的命令行手动跑一次同样的任务（`node packages/kernel/dist/cli/main.js run --mode graph --no-human --task <file> --repo <dir> --out <json>`），在第一个子节点开始后按 Ctrl+C：退出码 130，`git rev-parse main` 与运行前相同，没有残留的 `claude` / `codex` 进程，worktree 保留且 stderr 打印了位置。
- [ ] **Step 7：提交**

```bash
git add packages/kernel/src/cli packages/kernel/src/graph/metrics.ts packages/kernel/test/cli packages/kernel/test/graph/metrics.test.ts packages/kernel/test/live/graph.live.test.ts
git commit -m "feat(kernel): trellis run --mode graph with graph metrics and live smoke test"
```

---

## 不在本计划内

- 界面、人工批准和人工回答的界面实现、用户下场的全部操作（暂停、改角色、换模型重跑由用户发起、撤销分支、同步给父节点）、Codex app-server 和 Claude 持久会话 → Plan 3。
- 共享记忆（简报里的 `## Relevant memory` 暂时固定为 `None yet.`）、纠正卡片、触发注入 → Plan 4。
- 注册表、`channel.ask`、所有权租约、等待环检测、跨厂商审查节点、角色库与路由表、**深度 ≥ 2 的委派**（子节点再拆子节点）→ Plan 5。
- 按厂商的配置目录和账户、跑分胶水、黄金测试集 → Plan 6。

## 路线图更新

| 计划 | 变化 |
|---|---|
| Plan 3 | 实现 `HumanChannel` 的界面版本；图模式去掉"必须 `--no-human`"的限制 |
| Plan 5 | 增加深度 ≥ 2 的委派（D3）：子节点带 `mayDelegate` 时拿到 planner 工具，父节点逻辑按节点泛化 |
| Plan 6 | 图模式的 `--claude-config-dir` / `--codex-config-dir`；用本计划的指标 JSON 跑 NL2Repo-Bench / ProgramBench |

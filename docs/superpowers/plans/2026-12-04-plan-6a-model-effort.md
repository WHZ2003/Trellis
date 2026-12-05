# Plan 6a：模型与强度 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 凡是现在手动输入模型的地方，都换成按 CLI 分组的模型下拉框，再加一个强度下拉框。强度真正传给 CLI；主节点的计划可以填模型和强度；运行中修改时，用户可以选"重新跑"或"保留结果，接着做"。

**Architecture:**
- **内核（Task 1–4）：**
  - 新模块 `models/catalog.ts` 提供模型和强度的选项：Claude 用 CLI 的别名；Codex 向官方 `codex app-server` 请求 `model/list`，取不到时用后备值。
  - 强度沿用模型的整条路径：节点和路由的数据列、取值链、计划校验、传给 CLI 的参数、会话的 `spawnKey`。
  - 新的节点控制动作 `retune`，实现"保留结果"。
- **网页（Task 5–6）：**
  - 一组共用的下拉框组件；
  - 节点面板顶部的修改栏（重新跑 / 保留结果 / 撤销修改）；
  - 计划审批表、新建任务、角色库换成同一组下拉框。
- **端到端（Task 7）：**用真实 CLI 验证。

**Tech Stack:** 沿用 Plan 1–5b，不加新依赖。

**Spec:**
- 本计划实现的设计：`docs/superpowers/specs/2026-12-04-accounts-model-effort-design.md` 的 §5（第一步）。§6（账户）是 Plan 6b，不在本计划内。
- 总设计：`docs/superpowers/specs/2026-12-01-trellis-design.md` 的 §7.5、§13、§14。

**已核实的 CLI 事实**（2026-12-04，本机）：
- **Claude Code 2.1.325：**
  - `--effort <level>`，取值 `low, medium, high, xhigh, max`；
  - `--model` 接受别名（`fable`、`opus`、`sonnet`）或完整模型名。
- **codex-cli 0.172.0**（来自 `codex app-server generate-ts` 生成的协议类型）：
  - `model/list {cursor?, limit?, includeHidden?}` 返回 `{data: Model[], nextCursor: string | null}`。
  - `Model` 含 `model`（传给 CLI 的模型名）、`displayName`、`hidden`、`supportedReasoningEfforts: {reasoningEffort, description}[]`、`defaultReasoningEffort`、`isDefault`。`ReasoningEffort` 是字符串。
  - `turn/start` 有 `effort?` 和 `model?`；`thread/start` / `thread/resume` 有 `model?` 和 `config?`。
  - 配置项名是 `model_reasoning_effort`。

## 本计划替用户做的决定（请核对）

设计文档 §7 里已经定的不再重复，这里只列落到代码时新做的决定。

| # | 决定 | 依据 |
|---|---|---|
| D1 | **范围：**设计 §5 的全部内容。<br><br>**不在本计划：**<br>- 账户（6b）；<br>- 换 CLI 时的"保留结果"（要等 6b 的交接）；<br>- 单节点模式的 `--model` 和 `--memory-model`（照旧手写）。 | 设计 §5、§6.8 |
| D2 | **"默认"在各层的含义：**都表示"这一层不设"。<br>- 计划、路由、新建任务里：不设，按取值链往下找。<br>- 节点上：值是 `null`，运行时不传 `--model` / `--effort`，由 CLI 自己决定。<br><br>重跑和"保留结果"可以把模型或强度设回 `null`。 | 设计 §5.3 |
| D3 | **Codex 选项的来源：**<br>- 每个服务进程向 `codex app-server` 请求一次 `model/list`，翻完所有页，不含 `hidden` 的模型。<br>- 成功就一直用；失败就用后备值，并且最多每分钟重试一次。<br>- **后备值：**模型列表为空（只有"默认"），强度为 `low, medium, high`。<br>- 只有任务用到 Codex，或者网页请求 `/api/models` 时，才去取。 | 设计 §5.1 |
| D4 | **"不选模型"时可用的强度：**<br>- Claude：全部五档。<br>- Codex：`isDefault` 那个模型支持的档位；没有标默认的，取所有模型档位的并集；后备值见 D3。 | 设计 §5.1 |
| D5 | **数据库，迁移 13：**<br>- `nodes.effort`、`routes.effort`；<br>- `tasks.vendors_json`：记录任务用了哪些 CLI，网页的模型下拉框只列这些 CLI。旧任务为 null，按两个 CLI 都可用处理。 | 设计 §5.2 |
| D6 | **Codex 持续会话里强度的传法：**每次 `turn/start` 都带上会话打开时的强度。强度加进 `spawnKey`，所以强度一变，下一轮就起新进程并续接原会话，和换模型一样。`codex exec` 用 `-c model_reasoning_effort="<level>"`。 | 设计 §5.4 |
| D7 | **校验：**<br>- 新写入的值（计划、路由、新建任务、命令行、重跑、retune、`node_add` / `node_rerun`）都对照选项表严格校验。<br>- 已经存进数据库的旧值（手写的模型名）不校验、不改动，网页显示为"（自定义）"。<br>- 只改强度时，网页不把旧的模型名发回去。 | 设计 §5.5、§5.7 |
| D8 | **计划里没写厂商的节点：**它的强度按"它将用的厂商"校验，也就是取值链算出来的厂商：路由的厂商（这个任务用到它时），否则是主节点的厂商。 | 设计 §5.3 |
| D9 | **计划审批表里没选模型的行：**强度下拉框只有"默认"，并且禁用。要设强度，先选一个模型（或某个 CLI 的"默认"）。 | 设计 §5.5 |
| D10 | **`retune` 能用的状态：**节点未结束（不是完成、失败、取消），而且不是审查节点。主节点在任务运行期间一直可以用。改动对下一轮生效；正在跑的这一轮不打断。 | 设计 §5.6 |
| D11 | **命令行：**新增 `--claude-effort E` 和 `--codex-effort E`，写法和 `--claude-model M` 一样。这四个参数都在任务开始时对照选项表校验，不通过就报用法错误，并列出可用的值。 | 设计 §7 第 13 条 |
| D12 | **"保留结果"在节点上留记录：**`notice` 事件加一档 `level: 'info'`。retune 被接受时，在节点上追加一条 `info` 事件，显示在它的对话里（文字前缀 `说明`）。父节点也照常收到一条备注（`noteFor`）。 | 设计 §5.6 |

## Global Constraints

- **运行环境：**Node.js `>=22`；TypeScript `strict: true`，开 `noUncheckedIndexedAccess`；ESM（`"type": "module"`，`module: NodeNext`）。必须在 Windows 11 原生和 Linux（WSL2）上都能运行；路径一律用 `node:path` / `node:os`。
- **CLI 与凭据：**只启动官方、未修改的 `claude` / `codex`。**绝不读取、复制、记录凭据文件、令牌或 CLI 的会话记录**，也不读 `~/.claude`、`~/.codex`。`initialize` 结果里的 `codexHome` 不保存、不记录（沿用 codex/session.ts 的做法）。
- **文件与依赖：**不往用户仓库的工作目录里写本系统的文件。不加新依赖。
- **提示词与测试：**提示词一律经 stdin 传给 CLI。调用真实 CLI 的测试只在 `TRELLIS_LIVE=1` 时运行。
- **Codex 请求：**令牌刷新和 attestation 请求只回 JSON-RPC 错误（不变）。
- **服务：**只监听 `127.0.0.1`；网页 API 照旧要令牌；界面文字放在 `strings.ts`，用简体中文。
- **行为不变：**不设模型和强度时，传给 CLI 的参数和现在完全一样。现有测试的断言除非任务里另说，都不改。
- **固定的界面文字**（设计文档已定）：
  - `重新跑`、`保留结果，接着做`、`撤销修改`；
  - `换到另一个 CLI 需要重新跑`、`换角色需要重新跑`；
  - `账户在下一版提供。`；
  - 旧值显示为 `<值>（自定义）`；
  - 分组名 `Claude Code`、`Codex`。

## Review Focus

1. **取 Codex 模型列表失败：**
   - 包括：`codex` 没装、没登录、超时、返回格式不对。
   - 预期：
     - 网页和计划照常可用：只有"默认"加后备强度；
     - 不卡住服务，也不让任务启动失败；
     - 一分钟后可以再取。

   钉在 Task 1。
2. **旧数据里手写的模型名：**
   - 例如节点、路由或计划里的 `claude-opus-4-1`。
   - 预期：
     - 下拉框显示"claude-opus-4-1（自定义）"，值不被悄悄改掉；
     - 只改强度时，不把模型发回去，也不会因为它不在列表里而被拒绝。

   钉在 Task 4（内核接受只改强度的重跑）、Task 5（网页）。
3. **换了 CLI 或模型之后，强度不再支持：**
   - 预期：
     - 网页把强度重置为"默认"；
     - 内核拒绝不匹配的组合，并列出可用的值；
     - 重跑换厂商但没给强度时，用新厂商的任务默认值，不沿用旧厂商的强度。

   钉在 Task 3、Task 4、Task 5。
4. **对正在跑一轮的节点"保留结果"：**
   - 预期：
     - 这一轮照常跑完；
     - 下一轮用新模型或强度，续接同一个会话（同一个 session id）；
     - 节点的版本号不变。

   钉在 Task 4。
5. **任务不在运行时打开节点面板：**
   - 预期：下拉框可以看，但修改栏的按钮都禁用，并提示原因（和现在的控制按钮一样）。

   钉在 Task 5。

---

## 文件结构

**内核**（`packages/kernel/src/`）

| 文件 | 职责 |
|---|---|
| `models/catalog.ts`（新） | 选项表的类型、Claude 内置值、Codex 加载与缓存、校验函数。 |
| `models/codexModels.ts`（新） | 启动 `codex app-server`，`initialize`，翻页请求 `model/list`，关闭进程。 |
| `server/apiTypes.ts` | 选项表的 API 类型；`NodeView.effort`；`TaskSnapshot.task.vendors`；`NewTaskRequest.efforts`。 |
| `store/db.ts`、`store/repo.ts`、`core/types.ts` | 迁移 13 与对应字段。 |
| `adapters/claude/command.ts`、`adapters/codex/command.ts`、`adapters/codex/session.ts` | 把强度传给 CLI。 |
| `graph/nodeRunner.ts`、`graph/sessionExecutor.ts` | `TurnRequest.effort`、`spawnKey`。 |
| `roles/store.ts`、`roles/types.ts`、`server/rolesRoutes.ts` | 路由的强度；取值链。 |
| `graph/plan.ts`、`graph/prompts.ts`、`graph/toolHandlers.ts`、`mcp/toolServer.ts` | 计划字段和校验；规划提示；`node_add` / `node_rerun`。 |
| `review/wiring.ts` | 审查节点的强度。 |
| `graph/control.ts`、`graph/stepIn.ts`、`server/routes.ts` | `RerunEdits.effort`、`null` 值；`retune`。 |
| `server/taskRunner.ts`、`cli/args.ts`、`cli/graphRun.ts`、`cli/serve.ts`、`graph/orchestrator.ts` | 任务的强度默认值、选项表的创建和传递、任务的 CLI 列表。 |

**网页**（`packages/web/src/`）

| 文件 | 职责 |
|---|---|
| `models/useModels.ts`（新） | 取 `/api/models`，每个 api 对象只取一次。 |
| `models/options.ts`（新） | 选项的纯函数：分组、可用强度、"（自定义）"项。 |
| `models/ModelPicker.tsx`（新） | 模型下拉框和强度下拉框。 |
| `panel/SettingsBar.tsx`（新） | 节点面板顶部的修改栏。 |
| `panel/NodePanel.tsx`、`panel/Actions.tsx` | 顶部换成下拉框；去掉"换模型重跑"表单。 |
| `plan/PlanReview.tsx`、`app/NewTaskForm.tsx`、`roles/RoleForm.tsx` | 换成下拉框。 |
| `api/client.ts`、`strings.ts` | 新接口与文字。 |

---

### Task 1：模型选项表

**Files:**
- Create: `models/catalog.ts`、`models/codexModels.ts`
- Modify:
  - `server/apiTypes.ts`：选项表类型；
  - `server/routes.ts`、`server/http.ts`：`GET /api/models`，`RouteDeps.catalog`；
  - `cli/serve.ts`：创建选项表。
- Test: `test/models/catalog.test.ts`、`test/server/models.test.ts`、`test/live/codexModels.live.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // server/apiTypes.ts（网页按类型导入）
  export interface ModelOption { value: string; label: string; efforts: string[]; defaultEffort: string | null }
  export interface VendorModels {
    models: ModelOption[];
    /** 不选模型（"默认"）时可用的强度（D4）。 */
    efforts: string[];
    source: 'builtin' | 'cli' | 'fallback';
  }
  export type ModelCatalog = Record<Vendor, VendorModels>;
  // models/catalog.ts
  export const CLAUDE_EFFORTS: readonly string[];          // ['low','medium','high','xhigh','max']
  export const CODEX_FALLBACK_EFFORTS: readonly string[];  // ['low','medium','high']
  export const CLAUDE_MODELS: readonly ModelOption[];      // fable, opus, sonnet, haiku；label 为 Fable/Opus/Sonnet/Haiku
  export function effortsFor(c: ModelCatalog, vendor: Vendor, model: string | null): string[];
  /** 模型不在 vendor 的列表里时返回一句可直接给人或模型看的错误；null 表示可以。 */
  export function modelProblem(c: ModelCatalog, vendor: Vendor, model: string): string | null;
  export function effortProblem(c: ModelCatalog, vendor: Vendor, model: string | null, effort: string): string | null;
  export interface CatalogSource { get(): Promise<ModelCatalog>; peek(): ModelCatalog }
  export function createModelCatalog(deps?: { loadCodex?: () => Promise<VendorModels>; now?: () => number }): CatalogSource;
  // models/codexModels.ts
  export function codexModelsFromPages(pages: unknown[]): VendorModels;   // 纯函数，给测试用
  export function loadCodexModels(opts?: { timeoutMs?: number }): Promise<VendorModels>;  // 默认 15000 ms
  ```

**规则：**
- **`effortsFor`：**
  - 模型在列表里：用它的 `efforts`；
  - 模型是 `null`：用 `VendorModels.efforts`；
  - 模型不在列表里（旧的手写值）：Claude 用全部五档，Codex 用 `VendorModels.efforts`。
- **错误文字：**
  - 模型：`model "<m>" is not available on <vendor>; use one of: <a, b, …>, or leave it out.`
  - 强度：`effort "<e>" is not supported by <vendor><（有模型时）model "<m>"> ; use one of: <…>, or leave it out.`
  - Codex 列表为空时，模型的可用值写 `none (only the default)`。
- **`createModelCatalog`：**
  - `peek()` 同步返回当前已知的表；Codex 还没取过时是后备值。
  - `get()` 取 Codex（D3）：同一时间只发一个请求；失败后 60 秒内的 `get()` 直接返回后备值。
- **`codexModelsFromPages`：**
  - 跳过 `hidden` 的模型；`value` 取 `model` 字段，`label` 取 `displayName`（为空时用 `model`）。
  - 每个模型的 `efforts` 取 `supportedReasoningEfforts[].reasoningEffort`，`defaultEffort` 取 `defaultReasoningEffort`。
  - `efforts` 按 D4 计算；`source` 为 `'cli'`。
  - 格式不对的项跳过；一项都没有时抛错，交给调用方回退。
- **`loadCodexModels`：**
  - 用 `buildCodexAppServerCommand({ autonomy: 'read' }, {})` 和 `startSessionProcess` 启动进程，配合 `AppServerClient`。
  - 先 `initialize`（clientInfo 和 codex/session.ts 相同，结果不保留）并发出 `initialized`；然后 `model/list {limit: 100}`，按 `nextCursor` 翻页，最多 10 页；最后关闭 stdin 并等进程退出。
  - 任何一步出错或超时都抛错，并且不留下进程。
- **`GET /api/models`：**返回 `await catalog.get()`。只允许 GET/HEAD。`RouteDeps.catalog` 缺省时用只含内置值的表（测试方便）。

- [ ] **Step 1：写失败的测试**（`catalog.test.ts`）：
  - `Claude offers fable, opus, sonnet and haiku with the five efforts`
  - `codexModelsFromPages skips hidden models, reads efforts and the default, and uses the default model's efforts for "no model"`
  - `codexModelsFromPages takes the union of efforts when no model is the default, and throws when no model is usable`
  - `a failed Codex load gives the fallback (no models, low/medium/high) and is retried only after a minute`
  - `concurrent get() calls share one load`
  - `modelProblem and effortProblem name the vendor, the model and the allowed values; an unknown (legacy) model allows all efforts of its vendor`

  `models.test.ts`：`GET /api/models returns the catalog; other methods are 405`。

  `codexModels.live.test.ts`（`TRELLIS_LIVE=1`）：
  - `the real codex app-server lists at least one model with efforts, and no codex process is left`
  - `claude accepts each built-in alias`：每个别名跑一句最短的提示。设计 §8 要求核实 `haiku`；哪个别名不被接受，就从 `CLAUDE_MODELS` 里去掉，并在账本里记一条。
- [ ] **Step 2：运行确认失败。**
- [ ] **Step 3：实现。**
- [ ] **Step 4：运行内核全部测试**、`npm run typecheck`。Expected：PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): a catalog of models and efforts per CLI"`

---

### Task 2：强度的数据与传给 CLI

**Files:**
- Modify:
  - `store/db.ts`：迁移 13；
  - `core/types.ts`：`TurnRequest.effort?`、`NodeRecord.effort`；
  - `store/repo.ts`：`createNode` 的 `effort?`、`NodePatch.effort`；`createTask` 的 `vendors?`；`TaskRecord.vendors`；
  - `adapters/claude/command.ts`、`adapters/codex/command.ts`、`adapters/codex/session.ts`；
  - `graph/nodeRunner.ts`：`turnRequestFor`；
  - `graph/sessionExecutor.ts`：`spawnKey`；
  - `graph/orchestrator.ts`：建任务时写入 vendors；
  - `server/apiTypes.ts`、`server/snapshot.ts`：`NodeView.effort`、`TaskSnapshot.task.vendors`。
- Test: `test/adapters/claude.test.ts`、`test/adapters/codex.test.ts`、`test/adapters/codexSession.test.ts`、`test/graph/sessionExecutor.test.ts`、`test/store/migrate.test.ts`、`test/server/read.test.ts`（按现有文件名就近放）

**Interfaces:**
- Produces:
  ```ts
  TurnRequest.effort?: string;
  NodeRecord.effort: string | null;
  TaskRecord.vendors: Vendor[] | null;
  createNode(db, { …; effort?: string | null })
  createTask(db, { …; vendors?: Vendor[] })
  NodeView.effort: string | null;
  TaskSnapshot['task'].vendors: Vendor[] | null;
  ```

**迁移 13：**

```sql
ALTER TABLE nodes ADD COLUMN effort TEXT;
ALTER TABLE routes ADD COLUMN effort TEXT;
ALTER TABLE tasks ADD COLUMN vendors_json TEXT;
```

**规则：**
- **Claude：**有强度时加 `--effort <level>`，位置跟在 `--model` 的处理之后。
- **Codex `exec`：**有强度时加 `-c model_reasoning_effort="<level>"`。
- **Codex 持续会话：**每个 `turn/start` 都带 `effort: <会话打开时的 req.effort>`；没有强度时不带这个字段。
- **`turnRequestFor`：**`node.effort` 有值时设 `req.effort`。
- **`spawnKey`：**加入 `req.effort ?? null`。
- **任务的 CLI 列表：**`vendors_json` 存 JSON 数组，由编排器建任务时写入。快照里返回它；旧任务返回 `null`。

- [ ] **Step 1：写失败的测试**：
  - `claude gets --effort only when the node has one`
  - `codex exec gets -c model_reasoning_effort only when the node has one`
  - `a codex session sends effort with every turn/start, and no effort field when there is none`
  - `a changed effort starts a new session process that resumes the node's session`
  - `migration 13 keeps old rows: effort null, vendors null`
  - `the snapshot carries NodeView.effort and the task's vendors`
- [ ] **Step 2：运行确认失败。**
- [ ] **Step 3：实现。**网页测试里构造 `NodeView` 和 `TaskSnapshot` 的辅助函数要补上 `effort: null`、`vendors: null`，否则网页类型检查不过。这是这个任务的一部分。
- [ ] **Step 4：运行内核和网页全部测试**、`npm run typecheck`、`npm run build`。Expected：PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): node effort reaches the CLI; tasks record their CLIs"`

---

### Task 3：从哪里取值、怎么校验

**Files:**
- Modify:
  - `roles/types.ts`、`roles/store.ts`：`Route.effort`；`setRoute` 校验；取值链；
  - `server/rolesRoutes.ts`、`server/routes.ts`：路由接口要用选项表；
  - `graph/plan.ts`：`PlanNodeSpec.effort?`；`PlanContext.catalog`、`PlanContext.vendorFor`；
  - `graph/toolHandlers.ts`：建节点用取值链；`node_add` / `node_rerun` 的强度；
  - `mcp/toolServer.ts`：`plan_submit` 节点结构、`node_add`、`node_rerun` 加 `effort`；
  - `graph/prompts.ts`：规划提示里的模型和强度；
  - `review/wiring.ts`：审查节点的强度；
  - `graph/orchestrator.ts`：`TaskInput.efforts`、`TaskInput.catalog`，主节点的强度；
  - `server/apiTypes.ts`、`server/taskRunner.ts`：`NewTaskRequest.efforts` 及校验；
  - `cli/args.ts`、`cli/graphRun.ts`：`--claude-effort`、`--codex-effort`，以及四个参数的校验。
- Test: `test/roles/store.test.ts`、`test/server/rolesRoutes.test.ts`、`test/graph/plan.test.ts`、`test/graph/prompts.test.ts`、`test/graph/toolHandlers.test.ts`（或现有对应文件）、`test/review/wiring.test.ts`、`test/server/write.test.ts`、`test/cli/args.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `ModelCatalog`、`CatalogSource`、`modelProblem`、`effortProblem`；Task 2 的 `NodeRecord.effort`。
- Produces:
  ```ts
  Route.effort: string | null;
  setRoute(db: Db, input: unknown, catalog: ModelCatalog): Route;
  /** 原 resolveVendorModel 改名并加强度；取值链见设计 §5.3。 */
  resolveNodeSettings(node: { vendor?: Vendor; model?: string; effort?: string; role: string }, routes: Route[],
    ctx: { vendors: readonly Vendor[]; masterVendor: Vendor; models: Partial<Record<Vendor, string>>; efforts: Partial<Record<Vendor, string>> },
  ): { vendor: Vendor; model: string | null; effort: string | null; ignoredRoute?: Route };
  PlanNodeSpec.effort?: string;
  PlanContext.catalog: ModelCatalog;
  PlanContext.vendorFor(role: string): Vendor;     // D8
  NewTaskRequest.efforts?: Partial<Record<Vendor, string>>;
  TaskInput.efforts: Partial<Record<Vendor, string>>;  TaskInput.catalog: ModelCatalog;
  ToolHandlers.nodeRerun(nodeId, a: { …; effort?: string })   // node_add 的节点结构同样加 effort
  HandlerContext.efforts: Partial<Record<Vendor, string>>;  HandlerContext.catalog: ModelCatalog;
  handleRolesRoute(db: Db, req: RouteRequest, catalog: CatalogSource): Promise<RouteResponse | null>;
  TaskRunnerDeps.catalog: CatalogSource;
  ```

**规则：**
- **取值链：**模型和强度都是：计划 → 路由（厂商相同时）→ 任务为这个厂商设的默认值 → `null`。
- **换厂商时的强度：**`node_rerun` 和用户重跑换了厂商但没给强度时，用新厂商的任务默认值；没换厂商时沿用旧值。这和现有的模型规则相同。
- **审查节点：**路由的强度（厂商相同时）→ 任务为该厂商设的默认值 → `null`。
- **校验位置：**`modelProblem` / `effortProblem` 用在下面每一处；错误前面加上原有的定位前缀：
  - 计划（`Node "x" …`）；
  - `node_add`；
  - `node_rerun`；
  - `setRoute`（400）；
  - `NewTaskRequest`（400）；
  - 命令行（`UsageError`）。
- **计划里只给强度不给厂商：**按 `vendorFor(role)` 校验（D8）。
- **规划提示：**在 "Available vendors…" 那一行之后，为任务用到的每个厂商加一行：
  - `Models and efforts you may set on a node (leave them out to use the defaults):`
  - 每个厂商一行：`- claude: models fable, opus, sonnet, haiku; efforts low, medium, high, xhigh, max`；
  - Codex 写成 `- codex: model <m> (efforts …), model <m2> (efforts …)`；列表为空时写 `- codex: only the default model; efforts low, medium, high`。
- **命令行：**
  - `USAGE` 里加 `[--claude-effort E] [--codex-effort E]`；
  - `--<vendor>-effort` 需要该厂商在 `--vendors` 里，规则和 `--<vendor>-model` 相同；
  - `graphRun` 在开始前 `await catalog.get()`。只用 Claude 时用 `peek()`，不启动 Codex。

- [ ] **Step 1：写失败的测试**：
  - `resolveNodeSettings: plan, then route (same vendor), then the task default, else null — for model and effort`
  - `a rerun on another vendor without an effort takes the new vendor's task default`
  - `a plan with an unknown model or an effort the vendor (or the codex model) does not support is refused with the allowed values`
  - `a plan node with an effort but no vendor is checked against the vendor it will run on`
  - `setRoute stores the effort and refuses one the catalog does not allow (400)`
  - `the planner prompt lists the models and efforts of the task's vendors only`
  - `node_add and node_rerun take an effort and check it`
  - `a review node takes its route's effort, then the task default`
  - `NewTaskRequest.efforts is checked (unknown vendor, vendor not in the task, unsupported effort) and the master starts with its vendor's effort`
  - `--claude-effort and --codex-effort need their vendor and are checked against the catalog`
- [ ] **Step 2：运行确认失败。**
- [ ] **Step 3：实现。**
- [ ] **Step 4：运行内核全部测试**、`npm run typecheck`、`npm run build`。Expected：PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): effort in plans, routes, tasks and the CLI, checked against the catalog"`

---

### Task 4：运行中修改——重跑带强度，以及"保留结果"（`retune`）

**Files:**
- Modify:
  - `graph/control.ts`：`RerunEdits`；新的 `ControlAction`；`GraphControl.retune`；参数检查；
  - `graph/stepIn.ts`：重跑带强度；`retune`；
  - `graph/orchestrator.ts`：把选项表交给 step-in；
  - `server/routes.ts`：`action: 'retune'`；
  - `store/repo.ts`：`updateNode` 支持 `effort`；
  - `core/types.ts`：`notice` 的 `level` 加 `'info'`；
  - 网页 `strings.ts`：`S.conversation.notice.info = '说明'`（类型要求，否则网页类型检查不过）。
- Test: `test/graph/control.test.ts`、`test/graph/stepIn.test.ts`（或现有的 step-in 测试文件）、`test/server/write.test.ts`

**Interfaces:**
- Consumes: Task 1 的校验函数；Task 2 的 `NodePatch.effort`。
- Produces:
  ```ts
  // graph/control.ts
  export interface RerunEdits { vendor?: Vendor; model?: string | null; effort?: string | null; role?: string; brief?: string; doneCommands?: string[]; note?: string }
  export interface RetuneEdits { model?: string | null; effort?: string | null }
  ControlAction |= { kind: 'retune'; nodeId: string; edits: RetuneEdits };
  GraphControl.retune(nodeId: string, edits: RetuneEdits): Promise<ControlReply>;
  // server/routes.ts 的请求体
  { action: 'retune', model?: string | null, effort?: string | null }
  ```

**规则：**
- **`RerunEdits`：**`model` 和 `effort` 可以是 `null`，表示设回默认（D2）。其他字段的检查不变。
- **重跑：**新版本的强度是 `edits.effort`（给了的话）；没给时，换厂商就用新厂商的任务默认值，不换就沿用旧值。模型和强度都要用选项表校验。
- **`retune` 的参数检查**（`createGraphControl` 里）：
  - 至少有 `model` 或 `effort` 之一；
  - 值是非空字符串或 `null`；
  - 不能有其他字段，错误文字沿用 `unknown edit field(s): …`。
- **`retune` 在循环里的处理：**
  - **拒绝的情况：**
    - 审查节点：`REVIEW_NODE_MESSAGE_ONLY`；
    - 已结束的节点：`node <k> has ended; use rerun`；
    - 模型或强度不在节点所用厂商的选项表里：返回 `modelProblem` / `effortProblem` 的文字；
    - 值和现在一样：`nothing to change`。
  - **接受时：**
    - 只改给出的字段（`updateNode`），节点版本不变；
    - 在节点上追加 `{ kind: 'notice', level: 'info', message: 'The user switched to <描述>, keeping the work so far.' }`（D12）；
    - `noteFor(node, 'The user switched <k> to <描述>, keeping its work.')`；
    - 主节点和可再拆分节点也可以用（D10）。
  - **回复：**
    - 子节点：`Node <k> uses <描述> from its next turn; its work and conversation are kept.`
    - 主节点：`The master uses <描述> from its next turn.`
    - `<描述>` 形如 `model opus, effort high`，默认值写 `the default model` / `the default effort`。
- **生效时机：**节点的下一轮读到新值。Task 2 的 `spawnKey` 让持续会话起新进程，并续接原会话。实现时核实：下一轮的 `TurnInput.node` 是从数据库重新读的；如果不是，就改成重读。

- [ ] **Step 1：写失败的测试**：
  - `rerun takes effort, including null for the default; on another vendor without an effort it takes the new vendor's task default`
  - `a rerun that changes only the effort of a node with a legacy model name is accepted`
  - `retune checks its arguments: at least one of model and effort, texts or null, nothing else`
  - `retune on a running node keeps its version, applies from its next turn and resumes the same session`
  - `an accepted retune adds an info notice to the node and a note for its parent`
  - `retune works on the master and on a delegating node while the task runs`
  - `retune is refused on a review node, on an ended node, for values the node's vendor does not offer, and when nothing changes`
  - `POST /api/nodes/:id/actions {action:'retune'} reaches the control and returns its reply`
- [ ] **Step 2：运行确认失败。**
- [ ] **Step 3：实现。**
- [ ] **Step 4：运行内核全部测试**、`npm run typecheck`。Expected：PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): retune keeps a node's work while it switches model or effort"`

---

### Task 5：网页——下拉框组件和节点面板

**Files:**
- Create: `models/useModels.ts`、`models/options.ts`、`models/ModelPicker.tsx`、`panel/SettingsBar.tsx`
- Modify:
  - `api/client.ts`：`getModels`；`NodeActionBody` 加 `retune`；
  - `panel/NodePanel.tsx`：顶部改成下拉框，接上修改栏；
  - `panel/Actions.tsx`：去掉"换模型重跑"按钮和表单、`MODEL_CHOICES`；"改指令重跑"带上顶部草稿里改过的角色、厂商、模型、强度；
  - `strings.ts`；`app.css`。
- Test: `test/ModelPicker.test.tsx`（新）、`test/SettingsBar.test.tsx`（新）、`test/NodePanel.test.tsx`、`test/Actions.test.tsx`、`test/client.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `ModelCatalog`；Task 2 的 `NodeView.effort`、`TaskSnapshot.task.vendors`；Task 4 的 `retune` 请求体和 `RerunEdits`。
- Produces:
  ```ts
  // models/options.ts
  export interface ModelChoice { vendor: Vendor | null; model: string | null }  // vendor null：不设（只在 allowUnset 时）
  export function effortOptions(c: ModelCatalog | null, vendor: Vendor | null, model: string | null): string[];
  /** 选项值编码：''（不设）或 `${vendor}|${model ?? ''}`。 */
  export function encodeChoice(c: ModelChoice): string;
  export function decodeChoice(v: string): ModelChoice;
  // models/ModelPicker.tsx
  export function ModelPicker(p: { label: string; catalog: ModelCatalog | null; vendors: readonly Vendor[]; value: ModelChoice;
    onChange(v: ModelChoice): void; allowUnset?: boolean; unsetLabel?: string; disabled?: boolean }): JSX.Element;
  export function EffortPicker(p: { label: string; catalog: ModelCatalog | null; vendor: Vendor | null; model: string | null;
    value: string | null; onChange(e: string | null): void; disabled?: boolean }): JSX.Element;
  // models/useModels.ts
  export function useModels(api: Pick<Api, 'getModels'>): ModelCatalog | null;
  // panel/NodePanel.tsx
  export interface Draft { role: string; vendor: Vendor; model: string | null; effort: string | null }
  ```

**规则：**
- **`ModelPicker`：**
  - 每个 CLI 一个 `<optgroup>`，组名用固定文字；第一项是"默认"（`S.models.default`），后面是选项表里的模型。
  - 只列 `vendors` 里的 CLI。
  - 当前值不在列表里时，在它的组里加一项"<值>（自定义）"。
  - `allowUnset` 时最上面加一项 `unsetLabel`。
  - 选项表还没取到时，只显示当前值和"默认"。
- **`EffortPicker`：**
  - 选项是"默认"加 `effortOptions(...)`；当前值不在其中时同样加"（自定义）"。
  - `vendor` 为 `null` 时只有"默认"，并且禁用（D9）。
- **联动：**用户换了模型（包括换 CLI）之后，如果当前强度不在新的可用档位里，自动设回"默认"。
- **节点面板顶部：**
  - 角色（不变）、模型（`vendors` 取 `snapshot.task.vendors ?? ['claude','codex']`）、强度、账户（禁用，提示改为 `账户在下一版提供。`）。
  - 删掉原来的 `applyHint`。
- **`SettingsBar`**（草稿和节点当前值不同时出现）：
  - **文字：**`已修改：模型 sonnet → opus，强度 默认 → high`。只列出改了的项，角色也算。
  - **[重新跑]：**
    - 可用条件和现在的重跑相同（`can.rerun`）。
    - 发 `rerun`，`edits` 只含改过的字段：`role`、`vendor`（换了 CLI 时）、`model`、`effort`；`null` 表示默认。
  - **[保留结果，接着做]：**
    - 发 `retune`，只含改过的 `model` / `effort`。
    - 以下情况禁用，按顺序取第一条作为提示：
      1. 任务不在运行：沿用现有提示；
      2. 审查节点，或节点已结束：`节点已经结束，只能重新跑`；
      3. 换了 CLI：`换到另一个 CLI 需要重新跑`；
      4. 改了角色：`换角色需要重新跑`。
  - **[撤销修改]：**草稿恢复为节点当前值。
  - **回复：**回复文字显示在栏下面，样式和现有动作的回复一样；成功后清空草稿。
- **只改强度时**不发 `model`（Review Focus 2）。

- [ ] **Step 1：写失败的测试**：
  - `ModelPicker groups models by CLI, lists only the given CLIs and shows a legacy value as （自定义）`
  - `EffortPicker follows the chosen model; with no CLI chosen it offers only the default and is disabled`
  - `changing the model resets an effort the new model does not support`
  - `the node header shows model and effort pickers; the account picker is disabled with 账户在下一版提供。`
  - `the settings bar lists only what changed and offers 重新跑, 保留结果，接着做 and 撤销修改`
  - `保留结果，接着做 sends retune with only the changed fields; 重新跑 sends rerun with role, vendor, model and effort as changed`
  - `保留结果，接着做 is disabled with 换到另一个 CLI 需要重新跑 / 换角色需要重新跑 / when the node has ended or the task is not running`
  - `changing only the effort of a node with a legacy model does not send the model`
  - `换模型重跑 is gone; 改指令重跑 still sends the header draft`
  - `client.getModels calls /api/models; nodeAction can send retune`
- [ ] **Step 2：运行确认失败。**
- [ ] **Step 3：实现。**
- [ ] **Step 4：运行网页全部测试**、`npm run typecheck`、`npm run build`。Expected：PASS
- [ ] **Step 5：提交** — `git commit -m "feat(web): model and effort pickers in the node panel, with rerun or keep results"`

---

### Task 6：网页——计划审批表、新建任务、角色库

**Files:**
- Modify:
  - `plan/PlanReview.tsx`：`Row` 加 `effort`；厂商和模型两列合成模型下拉框，加强度列；
  - `app/NewTaskForm.tsx`：每个厂商的模型和强度下拉框；请求加 `efforts`；
  - `roles/RoleForm.tsx`：路由合成模型下拉框（`allowUnset`，`unsetLabel` 为现有的 `不设路由`），加强度；`setRoute` 带 `effort`；
  - `api/client.ts`：`setRoute` 的请求体加 `effort`；
  - `strings.ts`。
- Test: `test/PlanReview.test.tsx`、`test/NewTaskForm.test.tsx`、`test/RolesPage.test.tsx`

**Interfaces:**
- Consumes: Task 5 的 `ModelPicker`、`EffortPicker`、`useModels`、`ModelChoice`；Task 3 的 `NewTaskRequest.efforts`、`Route.effort`。

**规则：**
- **计划审批表：**
  - 模型下拉框 `allowUnset`，`unsetLabel` 用现有的 `S.plan.vendorDefault`；
  - `vendors` 取任务的 CLI 列表；
  - 提交时：不设 → 不写 `vendor` / `model`；选了某个 CLI 的"默认" → 只写 `vendor`；选了模型 → 写 `vendor` 和 `model`；强度不是默认时写 `effort`。
  - 列头：`模型`、`强度`。原来的 `厂商` 列去掉。
- **新建任务：**
  - 每个参与的厂商一行模型下拉框（只列这个厂商，没有"不设"项）和强度下拉框；
  - 没勾选的厂商这一行禁用；
  - 请求只带非默认的值。
- **角色库：**
  - 选"不设路由"时沿用现在的删除路由逻辑；
  - 选了 CLI 时调用 `setRoute`，带 `model`（默认为 `null`）和 `effort`。

- [ ] **Step 1：写失败的测试**：
  - `plan review: one model picker per row replaces vendor and model; the submitted plan carries vendor, model and effort as chosen`
  - `plan review: a row with no model chosen has only the default effort`
  - `new task: model and effort pickers per vendor; the request carries models and efforts only when not default`
  - `role form: the route picker with 不设路由, and setRoute sends the effort`
- [ ] **Step 2：运行确认失败。**
- [ ] **Step 3：实现。**
- [ ] **Step 4：运行网页全部测试**、`npm run typecheck`、`npm run build`。Expected：PASS
- [ ] **Step 5：提交** — `git commit -m "feat(web): model and effort pickers in plan review, new task and roles"`

---

### Task 7：端到端验证（真实 CLI，由控制者执行）

不写新代码，除非验证发现缺陷（缺陷按 fix loop 处理）。

1. **准备：**一个临时 git 仓库，放 `package.json`（`"test": "node --test"`）和一个小任务；`--data-dir` 指向临时目录。
2. **选项表：**
   - `trellis serve` 后请求 `/api/models`：Codex 的 `source` 是 `cli`，列出的模型和强度来自本机 Codex。
   - 网页的模型下拉框按 CLI 分组。
3. **交互运行**（主节点 Claude，参与 Claude 和 Codex）：
   - 新建任务时把 Claude 的强度设为 `high`。
   - 计划审批时把一个节点设成 Codex 的某个模型，强度 `low`。
   - **检查：**
     - 运行中的 `claude` 进程命令行里有 `--effort high`；
     - Codex 节点的 `session_started` 事件模型正确；
     - 计划里没设的节点沿用默认值。
4. **保留结果：**
   - 对一个还会有下一轮的节点（例如主节点）选"保留结果，接着做"，换一个模型和强度。
   - **检查：**
     - 下一轮用了新设置；
     - 会话 id 不变（续接）；
     - 节点版本不变。
5. **重新跑：**在修改栏里把一个已完成的节点换到另一个 CLI 并重新跑。检查生成了新版本，跑在新 CLI 上。
6. **无头运行：**`--no-human --claude-effort low` 完成任务；写错的 `--codex-effort` 报用法错误并列出可用值。
7. **清理：**
   - 不留 `claude` / `codex` 进程，包括取模型列表用的 app-server；
   - 用户仓库的工作目录里没有 Trellis 的文件。

- [ ] **Step 1：**按 1–7 执行，把结果记入 SDD 账本：花费、要点。
- [ ] **Step 2：**有缺陷就修（回到对应的 Task，按 fix loop），修完重跑受影响的步骤。

---

## 不在本计划内

- 账户（账户页、官方登录、API key 和中转站、账户下拉框、主节点分配账户、换账户时的交接）→ Plan 6b。
- 换 CLI 时的"保留结果"→ Plan 6b（和换账户共用交接）。
- 单节点模式的 `--model`、记忆整理用的 `--memory-model`。
- 黄金测试集和跑分（原 Plan 6 的另两项）→ 之后单独计划。

## 路线图更新

| 计划 | 变化 |
|---|---|
| Plan 6b（账户） | 选项表加上中转站账户自己的模型；账户下拉框按所选模型的 CLI 过滤；`retune` 加 `account`，换账户或换 CLI 时用交接（设计 §6.8）。 |

# Plan 5b：多层委派 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 计划里标了"可再拆分"的子节点可以把自己负责的一块再拆成子计划：它像主节点一样派活、被子节点的报告唤醒、合并它们、处理冲突，最后自己过完成闸门，再合并回它的父节点。深度上限可配置，默认仍是一层。

**Architecture:**
- **先拆，后推广（Task 1–4）：**
  - 把 `orchestrator.ts`（935 行）里的注册表接线和审查接线抽出去；
  - 把"只有主节点会规划、被唤醒、合并子节点"的状态和逻辑，抽成每个父节点一份：`Parents`（每个父节点的状态）、`Coordinator`（一个父节点的轮次逻辑）、按父节点分开的合并队列和用户消息；
  - 这几步不改变行为，现有测试照常通过。
- **再加委派（Task 5–8）：**
  - 计划节点可以带 `mayDelegate`；
  - 新的工具集 `delegate`，新工具 `node_finish`；
  - 可再拆分节点在运行里的完整生命周期；
  - 嵌套的所有权；
  - 对子树的用户操作。
- **网页、指标和端到端（Task 9–10）。**

**Tech Stack:** 沿用 Plan 1–5，不加任何新依赖。

**Spec:** `docs/superpowers/specs/2026-12-01-trellis-design.md`。执行者需同时阅读：§6.2、§7.1–§7.9（重点 §7.3、§7.4、§7.5、§7.7、§7.8）、§9.1、§9.3、§14.2、§14.4、§15.4。另读 Plan 2 的 D3，以及 Plan 5 的路线图（`docs/superpowers/plans/2026-12-03-plan-5-manager-and-review.md` 末尾）。

## 本计划替用户做的决定（请核对）

| # | 决定 | 依据 |
|---|---|---|
| D1 | **范围：**§7.8 的多层委派，外加它需要的拆分重构（final review 的建议）。<br><br>**不在本计划：**<br>- 讨论通道（v1.1）；<br>- 账户（Plan 6）；<br>- Plan 5 遗留的小问题（卡片标记溢出、`git stash`/`git clean` 删基线文件、F4 测试超时、暂定决策在 owner 合并后不自动升级）。 | §7.8、§16 |
| D2 | **深度上限：**`--max-depth`（1–3），默认 1，也就是规格说的"默认只有一层"。网页新任务表单上有同样的选项。只有上限大于 1 时，规划提示词才提到"可再拆分"。 | §7.8 |
| D3 | **谁能再拆分：**计划节点写明 `mayDelegate: true`（§7.8"需要在计划里显式标明"），并且同时满足：<br>- 不是只读节点；<br>- 它的子节点仍在深度上限之内。<br><br>用户在计划审批时能看到这个标记，也能取消。 | §7.8 |
| D4 | **子计划的审批：**<br>- 可再拆分节点用 `plan_submit` 提交子计划。交互运行里，每份子计划都进用户的计划审批（同一个编辑器）；无头运行自动通过，并记 `auto_approval`。<br>- 任何父节点的 `node_add` / `node_rerun` 沿用原有的守卫，另加一条**深度守卫**：新节点的深度超过 `autoMaxDepth`（默认 1）就要批准（§7.4"超过成本、扇出或深度阈值：需要用户批准"）。 | §7.4 |
| D5 | **可再拆分节点的轮次和主节点一样：**<br>- **工具集 `delegate`：**工作节点的工具，加上 `plan_submit`、`node_add`、`node_message`、`node_rerun`、`node_finish`、`decision_confirm`。<br>- 和主节点一样允许 CLI 自带的子 agent；叶子节点仍然关闭（§7.8）。<br>- 被自己子节点的报告唤醒，有屏障。<br>- 子节点合并冲突时，由它在自己的 worktree 里解决。<br>- 停滞计数和重新规划按父节点分开算。重新规划的审批写明是哪个节点；用户不批准时只让这个节点失败，不让整个任务失败。<br>- 轮次上限 `maxMasterRounds` 对每个父节点各自生效。<br>- 不强制它规划：它可以自己把活做完，直接 `node_finish`。 | §7.3、§7.7 |
| D6 | **可再拆分节点怎么结束：**<br>- **`node_finish {outcome:'done'}`：**只有它的直接子节点都已完成或取消时才接受。之后内核不开新轮，直接跑它的完成闸门：检查命令 → 权限与所有权检查 → 提交。**不做审查**，因为它的子节点已逐个审过。通过后，像普通子节点一样合并进它的父节点。<br>- **闸门失败：**证据回到它的会话修复。修复期间，它除 `node_finish` 外的规划工具都拒绝改子计划。<br>- **报告的总结：**用 `node_finish` 的 summary。<br>- **`node_finish {outcome:'failed'}`、它的一轮失败、或催促和轮次用完：**节点失败，取消它尚未结束的后代，并带报告唤醒它的父节点。 | §7.3 |
| D7 | **并行名额：**可再拆分节点只在自己的轮次或闸门在跑时占名额；等子节点时不占，`maxParallel 1` 时也不会互相等死。它的父节点照常把它算作"未结束的子节点"（屏障会等它）。 | §7.8 |
| D8 | **嵌套的所有权：**<br>- 节点的租约和它的祖先、后代不算重叠（这一块本来就是委派下去的）。<br>- 权限检查里的"别人的租约"，不含祖先和后代的。<br>- 按接口或路径查找时，几个持有者重叠的，优先返回最深的那个（更具体的 owner）。 | §9.1、§9.3 |
| D9 | **用户下场：**<br>- 给可再拆分节点发消息：在它的下一轮收到，和主节点一样。<br>- 暂停 / 继续：拒绝，回复"去暂停它的子节点，或撤销它"。<br>- 撤销 / 重跑：作用于整棵子树，包括取消未结束的后代、丢弃它们的 worktree 和分支、隔离它们写的记忆。<br>- 用户和某个节点的对话：记给**这个节点自己的父节点**，在父节点下次被唤醒时附上（§7.5"同步给父节点"）。 | §7.5 |
| D10 | **等待图：**依赖只发生在兄弟节点之间，父节点从不阻塞地等子节点（它是被唤醒的），所以不加新的等待边种类。Plan 5 说 5b 会用到等待图，实际不需要；这里如实记下。 | §9.3 |
| D11 | **数据库：**迁移从 11 开始：`nodes.may_delegate`。 | — |
| D12 | **指标：**指标 JSON 加 `depth: { max, byDepth: {depth, nodes}[] }`。停滞、重新规划、催促的指标本来就带 nodeId，所以已经是按父节点分的。 | §15.4 |

## Global Constraints

- **运行环境：**Node.js `>=22`；TypeScript `strict: true`，开 `noUncheckedIndexedAccess`；ESM（`"type": "module"`，`module: NodeNext`）。必须在 Windows 11 原生和 Linux（WSL2）上都能运行；路径一律用 `node:path` / `node:os`。
- **CLI 与凭据：**只启动官方、未修改的 `claude` / `codex`。**绝不读取、复制、记录凭据文件、令牌或 CLI 的会话记录**，也不读 `~/.claude`、`~/.codex`。API key 和令牌不进任何存储。
- **文件与依赖：**不往用户仓库的工作目录里写本系统的文件。依赖只能是 MIT / Apache-2.0 / BSD / ISC 许可；本计划不加新依赖。产品和命令名用 `trellis`。
- **提示词与测试：**提示词一律经 stdin 传给 CLI。调用真实 CLI 的测试只在 `TRELLIS_LIVE=1` 时运行。
- **消息来源：**节点收到的每条消息都带来源标签。父节点的简报绝不能被子节点当作用户的批准，这一条对每一层都成立。
- **审批与分支：**未经用户批准，绝不改动用户的目标分支。只有主节点的分支会合并回目标分支。
- **一层运行的行为不变：**`--max-depth 1`（默认）时，现有测试除非任务里另说，都照常通过，断言不改。
- **服务：**只监听 `127.0.0.1`；网页 API 照旧要令牌；界面文字放在 `strings.ts`，用简体中文。

## Review Focus

1. **子树卡住：**
   - **哪些情况：**子节点一直不结束；可再拆分节点一直不调 `node_finish`；它的一轮在子树进行中失败。
   - **预期：**
     - 都在催促次数或轮次上限内结束：这个节点失败，它尚未结束的后代被取消，它的父节点带报告被唤醒；
     - 任务绝不卡住，"什么都没在跑"的检测对所有层都成立。

   钉在 Task 3、Task 6。
2. **并行名额死锁：**
   - **哪些情况：**`maxParallel 1`，深度 2；或者两个可再拆分节点都在等自己的子节点。
   - **预期：**运行照常推进，因为等子节点的节点不占名额。

   钉在 Task 6。
3. **取消、撤销整棵子树：**
   - **哪些情况：**取消任务；撤销一个可再拆分节点；它的子节点还在跑时重跑它。
   - **预期：**
     - 所有层的进程都停，没有残留进程、worktree 和分支；
     - 被撤销子树写的记忆都被隔离。

   钉在 Task 8。
4. **合并冲突送对父节点：**深度 2 的冲突交给那个可再拆分节点处理，不交给主节点；主节点的合并只等它自己的子节点。钉在 Task 4、Task 6。
5. **用户的消息送对节点：**
   - 发给孙节点的消息，记给孙节点自己的父节点（那个可再拆分节点），而不是主节点；
   - 发给可再拆分节点的消息，在它的下一轮送到。

   钉在 Task 4、Task 8。

---

## 文件结构

```
packages/kernel/src/
  graph/runRegistry.ts            # 新：心跳、认领租约、释放、权限检查（从 orchestrator 抽出）
  review/wiring.ts                # 新：选审查者、是否审查、ReviewHost 组装（从 orchestrator 抽出）
  graph/parents.ts                # 新：每个父节点的状态（Parents、ParentState）
  graph/coordinator.ts            # 新：一个父节点的轮次逻辑（Coordinator）
  graph/orchestrator.ts  graph/toolHandlers.ts  graph/merge.ts  graph/stepIn.ts  graph/scheduler.ts
  graph/nodeRunner.ts  graph/plan.ts  graph/prompts.ts  graph/summary.ts  graph/metrics.ts
  mcp/toolServer.ts  registry/store.ts  store/db.ts（迁移 11） store/repo.ts  core/types.ts
  cli/args.ts  cli/graphRun.ts  server/taskRunner.ts  server/snapshot.ts  server/apiTypes.ts      # 改
packages/web/src/
  plan/planGraph.ts  plan/PlanReview.tsx  app/TaskView.tsx  app/NewTaskForm.tsx  graph/NodeCard.tsx
  panel/Actions.tsx  metrics/MetricsView.tsx  strings.ts                                          # 改
```

---

### Task 1：把注册表接线和审查接线抽出 orchestrator（行为不变）

**Files:**
- Create: `packages/kernel/src/graph/runRegistry.ts`、`packages/kernel/src/review/wiring.ts`
- Modify: `packages/kernel/src/graph/orchestrator.ts`
- Test: `packages/kernel/test/graph/runRegistry.test.ts`、`packages/kernel/test/review/wiring.test.ts`

**Interfaces:**
- Consumes: Plan 5 的 `registry/store.ts`（`beat`、`grantLeases`、`releaseLeases`、`liveLeases`）、`gate/policy.ts`、`roles/store.ts`、`review/runner.ts` 的 `ReviewHost`。
- Produces:
  ```ts
  // graph/runRegistry.ts —— 现在 orchestrator 里的 heartbeat/beatOne/claim/releaseEnded/releaseTaskLeases/policyFor 原样搬过来
  export class RunRegistry {
    constructor(o: { db: Db; taskId: string; now: () => number; notice: (t: string) => void; caseInsensitive: boolean });
    heartbeat(): void;                 // 任务里每个未结束的节点
    beatOne(nodeId: string): void;
    claim(node: NodeRecord): void;     // 续租 + 发所有权租约；每个新重叠提示一次、记一次指标
    releaseEnded(): void;
    releaseAll(): void;                // 任务结束
    policyFor(node: NodeRecord): Promise<string | null>;
  }
  // review/wiring.ts —— reviewOn/reviewerFor/reviewHost 原样搬过来
  export interface TaskVendors { vendors: readonly Vendor[]; masterVendor: Vendor; models: Partial<Record<Vendor, string>> }
  export function reviewOn(db: Db, runReviews: boolean, node: NodeRecord): boolean;
  export function pickReviewer(db: Db, w: NodeRecord, task: TaskVendors, told: Set<string>, notice: (t: string) => void):
    { vendor: Vendor; model: string | null; role: Role; writablePaths: string[] };
  export function makeReviewHost(p: { db: Db; taskId: string; exec: TurnExecutor; waits: WaitGraph;
    limits: ReviewHost['limits']; register(id: string): McpEndpoint; unregister(id: string): void; release(id: string): Promise<void>;
    beat(id: string): void; turnExtras: ReviewHost['turnExtras']; pick(w: NodeRecord): ReturnType<typeof pickReviewer>;
    notice(t: string): void }): ReviewHost;
  ```

**要点：**这是纯搬家：函数体、提示文字、notice 文字都不改。`orchestrator.ts` 改为调用这两个模块。

- [ ] **Step 1：写测试**（这一步搬出来的代码原本没有单独的测试）：
  - `pickReviewer: other picks the first other vendor; a single-vendor task reviews with the same vendor`
  - `a named vendor the task does not use falls back and is noticed once per role`
  - `the review role's route model applies only when its vendor is the one picked`
  - `a deleted custom review role falls back to the built-in reviewer`
  - `RunRegistry.claim tells each overlap once and records ownership_overlap`
  - `releaseEnded releases only terminal nodes; heartbeat skips terminal nodes`
- [ ] **Step 2：运行**：`npm test -w @trellis/kernel -- runRegistry wiring`。新文件还不存在，所以测试失败。
- [ ] **Step 3：搬代码**（不改行为）。
- [ ] **Step 4：运行内核全部测试**，并跑 `npm run typecheck`：全部通过，其中 `orchestrator*`、`registryWiring`、`review` 的测试断言一个不改；`orchestrator.ts` 至少减少 150 行。
- [ ] **Step 5：提交** — `git commit -m "refactor(kernel): move registry and review wiring out of the orchestrator"`

---

### Task 2：每个父节点一份状态（`Parents`，行为不变）

**Files:**
- Create: `packages/kernel/src/graph/parents.ts`
- Modify: `graph/toolHandlers.ts`（`RunState` → `Parents`；判断"是不是主节点"的地方改成判断"是不是父节点"）、`graph/orchestrator.ts`、`graph/stepIn.ts`（如果用到）
- Test: `packages/kernel/test/graph/parents.test.ts`；更新用到 `RunState` 的测试夹具

**Interfaces:**
- Produces:
  ```ts
  // graph/parents.ts
  export interface FinishRequest { outcome: 'done' | 'failed'; summary: string }   // 从 toolHandlers.ts 搬来
  export interface ParentState {
    readonly nodeId: string; readonly root: boolean;
    planAccepted: boolean; finish: FinishRequest | null;
    fresh: Set<string>;               // 这个父节点进行中的一轮里新建的子节点
    reopens: Map<string, string>;     // 这一轮里重开的失败子节点 → 父节点的话
    round: number; looping: boolean;
    gate: boolean;                    // Task 6：可再拆分节点进入了自己的完成闸门
  }
  export class Parents {
    add(nodeId: string, root: boolean): ParentState;
    get(nodeId: string): ParentState | undefined;
    root(): ParentState;
    all(): ParentState[];
    remove(nodeId: string): void;
    isFresh(nodeId: string): boolean;    // 任何父节点的 fresh 里有它
  }
  // graph/toolHandlers.ts
  HandlerContext.parents: Parents;      // 取代 state: RunState
  ```

**要点：**
- `plan_submit`、`node_add`、`node_message`、`node_rerun`、`report_progress` 用 `ctx.parents.get(nodeId)` 找调用者自己的状态。
- 调用者不是父节点时，拒绝文字与现在相同（如 `only the master agent can submit the plan`）。Task 5 才放开给可再拆分节点。
- `task_finish` 仍只给根节点。`looping` 记在调用者自己的状态里。

- [ ] **Step 1：写失败的测试**：
  - `Parents keeps one state per parent and knows which nodes are fresh in any of them`
  - `a tool call is checked against the caller's own parent state`：用两个父节点的状态直接调用 handler，`planAccepted` 互不影响
- [ ] **Step 2：运行确认失败**。
- [ ] **Step 3：实现。**
- [ ] **Step 4：运行内核全部测试**和 `npm run typecheck`。Expected：全部通过（旧测试只改夹具里的字段名，不改断言）。
- [ ] **Step 5：提交** — `git commit -m "refactor(kernel): per-parent run state"`

---

### Task 3：一个父节点的轮次逻辑（`Coordinator`，行为不变）

**Files:**
- Create: `packages/kernel/src/graph/coordinator.ts`
- Modify: `graph/orchestrator.ts`（主节点的 startMaster / afterMasterTurn / checkStall / nudge / 唤醒和催促那段 step 逻辑都搬进 `Coordinator`；loop 事件 `master` 改为 `parent {nodeId, outcome}`）
- Test: `packages/kernel/test/graph/coordinator.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `ParentState`；`StallWatch`、`wakeReason`、`requestApproval`、`renderWake`、`renderFinishNudge`、`renderPlanNudge`、`renderReplanPrompt`、`renderConflictPrompt`。
- Produces:
  ```ts
  // graph/coordinator.ts
  export type TurnKind = 'plan' | 'wake' | 'nudge' | 'replan' | 'conflict' | 'user' | 'human';
  export type ParentEnding = { kind: 'finish'; outcome: 'done' | 'failed'; summary: string } | { kind: 'fail'; error: string };
  export interface CoordinatorHost {
    db: Db; taskId: string; limits: GraphLimits; human: HumanChannel;
    /** 运行的 signal 和 kernelAsks 的 nodeId：根节点为 null，其他父节点为它自己的 id */
    signal: AbortSignal;
    /** 开始 nodeId 的一轮；结束时，结果以 loop 事件回来 */
    startTurn(nodeId: string, prompt: string): void;
    schedNodes(): SchedNode[];
    mail(nodeId: string): { prompt: string; fromUser: boolean } | null;  mailSent(nodeId: string): void;
    finishSetAside(nodeId: string): void;
    chatNote(nodeId: string): string | undefined;  chatSent(nodeId: string): void;
    requestPending(nodeId: string): boolean;     // HumanFlow 里这个节点有待处理的请求
    childPaused(parentId: string): boolean;
    stopped(): boolean;
  }
  export class Coordinator {
    constructor(h: CoordinatorHost, state: ParentState, o: { label: string; mustPlan: boolean });
    readonly state: ParentState;
    readonly reports: ChildReport[];
    get busy(): boolean;
    /** 第一轮（kind 'plan'） */
    start(prompt: string): ParentEnding | null;
    /** 原 afterMasterTurn + checkStall */
    turnEnded(outcome: TurnOutcome): Promise<ParentEnding | null>;
    /** 原 step() 里"按用户消息 / 报告 / 空闲催促"的部分；空闲时调用 */
    wake(): ParentEnding | null;
    conflict(key: string, files: string[]): ParentEnding | null;
    childPassed(committed: boolean): void;
  }
  ```

**要点：**
- 失败文字里的 `master` 换成 `label`：根节点仍是 `master`，所以现有断言不变；其他父节点是 `node <key>`。
- `mustPlan`：根节点为 true，没有计划时催促，用完即失败；可再拆分节点为 false，见 D5。
- 重新规划的审批：根节点 `nodeId: null`，与现在相同；其他父节点 `nodeId` 写它自己。
- 每个 Coordinator 自己计 `rounds` / `kernelRounds` / 两种催促次数。

- [ ] **Step 1：写失败的测试**（假的 host 记下 `startTurn` 的调用）：
  - `the first turn plans; a root with no plan is nudged and fails after planNudges`
  - `a parent with mustPlan false is nudged to finish, not to plan`
  - `reports wake it once per barrier; the user's mail goes first whatever the barrier`
  - `a stall asks for a replan with its own node id; a refusal ends only this parent`
  - `maxMasterRounds counts kernel turns of each parent separately`
  - `failure texts name the parent: "master …" for the root, "node k …" for others`
- [ ] **Step 2：运行确认失败**。
- [ ] **Step 3：实现**，并把 orchestrator 改为调用它。
- [ ] **Step 4：运行内核全部测试**和 `npm run typecheck`。`orchestrator*.test.ts`、`stepIn` 相关测试的断言不改（Review Focus 1 的前半部分）。
- [ ] **Step 5：提交** — `git commit -m "refactor(kernel): one coordinator per parent node"`

---

### Task 4：按父节点分开的合并队列和用户消息（行为不变）

**Files:**
- Modify: `packages/kernel/src/graph/merge.ts`、`graph/stepIn.ts`、`graph/orchestrator.ts`
- Test: `packages/kernel/test/graph/merge.test.ts`（新建或扩展现有测试）、`test/graph/control.test.ts` / `stepIn` 相关测试

**Interfaces:**
- Produces:
  ```ts
  // graph/merge.ts
  export class ChildMerges {
    push(run: PassedRun): void;
    /** 只合并父节点空闲、且该父节点没有冲突在等的子节点；每个父节点最多返回一个新冲突 */
    drain(idle: (parentId: string) => boolean): Promise<{ parentId: string; key: string; files: string[] }[]>;
    withdraw(nodeId: string): 'dropped' | 'merging' | 'none';
    abandon(): Promise<void>;          // 所有父节点留着的冲突都中止
  }
  // graph/stepIn.ts —— StepInHost：masterId / masterBusy / finishing 改为
  isParent(nodeId: string): boolean;  parentBusy(nodeId: string): boolean;  finishing(nodeId: string): boolean;
  // StepIn：masterMail / mailSent / finishSetAside / chatNote / chatSent 改为按父节点
  mailFor(parentId: string): { prompt: string; fromUser: boolean } | null;  mailSent(parentId: string): void;
  finishSetAside(parentId: string): void;
  chatNoteFor(parentId: string): string | undefined;  chatSent(parentId: string): void;
  ```

**要点：**
- 用户和某个节点的对话（发消息、问答），记到**这个节点的父节点**的笔记里。
- 父节点自己发出的请求被处理后，结果进它自己的信箱。
- 给父节点的控制：现在给主节点的消息怎么处理，给每个父节点的消息就怎么处理；暂停等其他控制仍拒绝。可再拆分节点的文字在 Task 8 定。

- [ ] **Step 1：写失败的测试**：
  - `a conflict holds only its own parent's queue; children of another idle parent still merge`
  - `drain merges nothing into a parent with a turn in flight`
  - `the user's exchange with a child is noted for that child's parent only`（Review Focus 5）
  - `a decision on a parent's request lands in that parent's mail`
- [ ] **Step 2：运行确认失败**。
- [ ] **Step 3：实现。**
- [ ] **Step 4：运行内核全部测试**和 `npm run typecheck`。一层运行的测试断言不改。
- [ ] **Step 5：提交** — `git commit -m "refactor(kernel): merges and user mail per parent"`

---

### Task 5：计划字段、深度上限和 `delegate` 工具集

**Files:**
- Modify:
  - `store/db.ts`：迁移 11；
  - `core/types.ts`：`NodeRecord.mayDelegate`；
  - `store/repo.ts`；
  - `graph/plan.ts`：`mayDelegate` 的校验；
  - `graph/scheduler.ts`：`GraphLimits.autoMaxDepth`，默认 1；`needsApproval` 加 `depthAfter`；
  - `graph/toolHandlers.ts`：父节点工具放开给可再拆分节点；子计划走计划审批；`node_finish`；
  - `mcp/toolServer.ts`：`Toolset` 加 `'delegate'`；
  - `graph/prompts.ts`：规划规则；简报里的 `## Delegation` 段；
  - `cli/args.ts`：`--max-depth`；
  - `cli/graphRun.ts`、`server/taskRunner.ts`、`server/apiTypes.ts`：`NewTaskRequest.maxDepth`；`NodeView.mayDelegate`；
  - `server/snapshot.ts`。
- Test: `test/graph/plan.test.ts`、`test/graph/delegateTools.test.ts`、`test/mcp/toolServer.test.ts`、`test/cli/args.test.ts`、`test/graph/prompts.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `Parents`。
- Produces:
  ```ts
  // core/types.ts
  NodeRecord.mayDelegate: boolean;
  // graph/plan.ts
  PlanNodeSpec.mayDelegate?: boolean;
  // mcp/toolServer.ts
  export type Toolset = 'planner' | 'worker' | 'reviewer' | 'delegate';
  ToolHandlers.nodeFinish(nodeId: string, a: { outcome: 'done' | 'failed'; summary: string }): Promise<ToolReply>;
  // graph/toolHandlers.ts
  HandlerContext.isDelegating(nodeId: string): boolean;   // 可再拆分节点（有 ParentState、不是根节点）
  ```

**迁移 11：**`ALTER TABLE nodes ADD COLUMN may_delegate INTEGER NOT NULL DEFAULT 0;`

**规则：**
- **`mayDelegate` 的校验：**必须是布尔值。只读节点不能有，错误信息 `Node "x" is read-only and cannot delegate.`；`parentDepth + 2 > maxDepth` 时也不能有，错误信息 `Node "x" cannot delegate: its sub-nodes would be at depth N, beyond the maximum depth M.`。
- **`--max-depth`：**取值 1–3，默认 1，只用于 graph 模式；`USAGE` 里写上。
- **`delegate` 工具集** = worker 的全部工具 + `plan_submit`、`node_add`、`node_message`、`node_rerun`、`node_finish`、`decision_confirm`。planner 工具集里没有 `node_finish`。
- **`plan_submit`（可再拆分节点调用时）：**
  - 第一份子计划：交互运行走计划审批（R9 的延迟审批，`nodeId` 写它自己）；无头运行直接接受，并记 `auto_approval`。
  - 子计划已接受后，再调用就回 `a plan was already accepted; use node_add`。
  - 它在闸门阶段（`gate`）时回 `you are finishing; fix the failing check yourself or finish as failed`。
- **`node_add`、`node_rerun`：**任何父节点都可以用。守卫是原有的扇出和总数，另加深度：新节点的深度大于 `autoMaxDepth` 就要批准。
- **`node_finish`：**
  - 只给可再拆分节点。
  - `done` 时，它当前版本的直接子节点（审查节点除外）必须都已完成或取消；否则回复和 `task_finish` 同样格式的拒绝。
  - 接受后回复 `Finish accepted. End your turn now; the kernel runs your done checks next.`。
- **规划提示词：**`maxDepth > 1` 时加一条规则：`Mark mayDelegate: true only on a node that owns a large, independent part of the work and should split it further; it may then plan its own sub-nodes (at most N levels in total).`
- **简报：**`mayDelegate` 节点的简报在 `## Ownership` 之后加 `## Delegation` 一段，说明可以用 `plan_submit` 拆子计划（会经用户审阅）、会被子节点的报告唤醒、用 `node_finish` 结束，结束后内核会跑它的完成标准。`briefTouchText` 不收这一段。

- [ ] **Step 1：写失败的测试**：
  - `mayDelegate is refused on read-only nodes and where sub-nodes would exceed the maximum depth`
  - `--max-depth takes 1 to 3 and only in graph mode`
  - `the delegate toolset has the worker tools plus plan_submit, node_add, node_message, node_rerun, node_finish and decision_confirm`
  - `a delegating node's first plan goes to plan review with its own node id; headless it is accepted and counted as auto_approval`
  - `node_add deeper than autoMaxDepth needs approval`
  - `node_finish done is refused while a direct child is still open; node_finish is refused for the master`
  - `the planner prompt mentions mayDelegate only when maxDepth > 1; a delegating node's brief has a Delegation section that briefTouchText leaves out`
  - `snapshot NodeView.mayDelegate`
- [ ] **Step 2：运行确认失败**。
- [ ] **Step 3：实现。**
- [ ] **Step 4：运行内核全部测试**、`npm run typecheck`、`npm run build`。Expected：PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): mayDelegate nodes, maximum depth and the delegate toolset"`

---

### Task 6：可再拆分节点的生命周期

**Files:**
- Modify: `graph/orchestrator.ts`、`graph/nodeRunner.ts`（闸门入口）、`graph/scheduler.ts`（名额）、`graph/summary.ts`（报告用 `node_finish` 的 summary）
- Test: `packages/kernel/test/graph/delegation.test.ts`、`test/graph/nodeRunner.test.ts`、`test/graph/scheduler.test.ts`

**Interfaces:**
- Consumes: Task 1–5 的全部导出。
- Produces:
  ```ts
  // graph/nodeRunner.ts
  export type FirstStep = { prompt: string; resume: boolean } | { gateOnly: true; finalText: string };
  runNodeUntilGate(deps, node, first: FirstStep, cfg): Promise<NodeRunResult>;   // gateOnly：不跑第一轮，直接进闸门
  // graph/scheduler.ts
  SchedNode.holdsSlot?: boolean;    // 给出时，readyToStart 的忙碌计数用它代替按状态推断
  ```

**流程：**
1. **开始：**`startNode` 照常建 worktree。`mayDelegate` 节点不调 `runNodeUntilGate`，而是：
   - 建 `Coordinator`（`label: node <key>`，`mustPlan: false`）；
   - 注册 `delegate` 端点，认领租约；
   - 用 `firstPrompt` 作第一轮（核心块、简报、记忆段）开始。
2. **它的每一轮：**
   - 自主级别按角色封顶；`noSubagents: false`；带记忆核心块、观察者和 Codex 审批。
   - 结果作为 `parent` 事件回到 loop，由它的 `Coordinator.turnEnded` 处理。
3. **每次 step：**
   - `merges.drain(parentId => 该父节点空闲)`，每个冲突交给对应父节点的 `conflict` 轮；
   - 启动重开的和就绪的节点；
   - 每个空闲的 Coordinator 调 `wake()`。
4. **非根节点的结束（`ParentEnding`）：**
   - **`finish done`：**`state.gate = true`，`runNodeUntilGate(node, { gateOnly: true, finalText: summary }, cfg)`。cfg 照常带 `policy`，**不带 review**（D6）。结果走现有的 `afterNodeRun`：
     - `passed`：进合并队列，合并进它的父节点；
     - `failed`：带证据报告给它的父节点。

     节点进入终态时，删掉它的 Coordinator。
   - **`finish failed` / `fail`：**节点转为 `failed`（error 写明原因），取消它尚未结束的后代：中止它们的运行和轮次，转为 `canceled`，结束审查节点，释放会话。然后把报告交给它的父节点，删掉 Coordinator。
5. **名额（D7）：**`schedNodes` 里的 `holdsSlot`：
   - 叶子子节点：按原来的状态推断；
   - 可再拆分节点：只有它有轮在跑，或闸门运行在跑时才为 true；
   - 审查节点：false。

   `wakeReason` 不变：可再拆分节点在它的父节点看来是"未结束"。
6. **卡住检测：**任何父节点都没有轮、没有任何运行在跑、也不在等用户时，任务失败，错误为 `internal error: the graph is stuck with nothing running`。

- [ ] **Step 1：写失败的测试**（脚本化执行器）：
  - `a delegating child plans two sub-nodes, they merge into its worktree, it finishes, its gate runs and it merges into the master; the master is woken once with its report`
  - `a delegating child that never plans just finishes: gate, merge, report`
  - `a merge conflict among its sub-nodes goes to the delegating child, not the master`（Review Focus 4）
  - `its turn failing fails it, cancels its open sub-nodes and wakes the master with the report`（Review Focus 1）
  - `a delegating child that never finishes fails after its finish nudges; the task goes on`（Review Focus 1）
  - `with maxParallel 1 and depth 2 the run completes: a node waiting for its children holds no slot`（Review Focus 2）
  - `its gate failing sends the evidence into its session; after the attempts it fails and its parent gets the evidence`
  - `the delegating node's gate runs no review`
  - nodeRunner：`gateOnly skips the first turn and runs the checks with finalText as the result text`
- [ ] **Step 2：运行确认失败**。
- [ ] **Step 3：实现。**
- [ ] **Step 4：运行内核全部测试**、`npm run typecheck`、`npm run build`。Expected：PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): delegating nodes plan, merge and finish their own sub-plans"`

---

### Task 7：嵌套的所有权

**Files:**
- Modify: `packages/kernel/src/registry/store.ts`、`graph/runRegistry.ts`（`policyFor`）
- Test: `packages/kernel/test/registry/store.test.ts`、`test/graph/runRegistry.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // registry/store.ts
  export function lineage(db: Db, nodeId: string): { ancestors: Set<string>; descendants: Set<string> };
  ```

**规则：**
- **`grantLeases`：**不和节点的祖先、后代比较是否重叠。
- **`policyFor`：**`foreign` 去掉祖先和后代的租约。
- **`lookup`：**接口和路径这两步里，命中多个持有者、而其中一个是另一个的祖先时，只留最深的那个。

- [ ] **Step 1：写失败的测试**：
  - `a sub-node's leases inside its delegating parent's area are no overlap`
  - `the policy check does not treat ancestors' or descendants' leases as foreign`
  - `lookup by interface returns the deepest holder when an ancestor holds it too`
- [ ] **Step 2：运行确认失败**。
- [ ] **Step 3：实现。**
- [ ] **Step 4：运行内核全部测试**；Expected：PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): nested ownership leases"`

---

### Task 8：用户对子树的操作

**Files:**
- Modify: `packages/kernel/src/graph/stepIn.ts`、`graph/orchestrator.ts`、`graph/toolHandlers.ts`（`rerunChild`）
- Test: `packages/kernel/test/graph/delegationStepIn.test.ts`

**规则（D9）：**
- **发消息给可再拆分节点：**进它的信箱，它的下一轮收到。正在跑时，回复 `Node k gets your message when its current turn ends.`；空闲时，回复 `Node k is woken with your message.`。
- **暂停 / 继续它：**拒绝，回复 `Node k leads sub-nodes: pause them instead, or revert it.`。
- **撤销它：**
  - 先中止它和所有后代的轮次与运行，把未结束的都转为 `canceled`（错误为 `reverted by the user`）；
  - 再丢弃它和后代的 worktree 与分支；
  - 隔离整棵子树写的记忆，删掉相应的 Coordinator；
  - 它的父节点在下一次唤醒时收到撤销报告。
- **重跑它：**新版本从头开始，重新规划。旧版本尚未结束的后代按撤销的方式取消。
- **用户和孙节点的对话：**记给孙节点的父节点（Task 4），不记给主节点。

- [ ] **Step 1：写失败的测试**：
  - `a message to a delegating node reaches it as its next turn`（Review Focus 5）
  - `pause and resume of a delegating node are refused with the text above`
  - `reverting a delegating node cancels its whole subtree, removes their worktrees and branches, and quarantines their memory`（Review Focus 3）
  - `rerunning a delegating node while its sub-nodes run cancels them and starts the new version fresh`（Review Focus 3）
  - `canceling the task stops every level and leaves no worktree or branch`（Review Focus 3）
- [ ] **Step 2：运行确认失败**。
- [ ] **Step 3：实现。**
- [ ] **Step 4：运行内核全部测试**；Expected：PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): step-in on delegating nodes and their subtrees"`

---

### Task 9：网页与指标

**Files:**
- Modify:
  - 内核：`graph/metrics.ts`（`depth` 一节）；
  - 网页：`web/src/plan/planGraph.ts`、`plan/PlanReview.tsx`、`app/TaskView.tsx`、`app/NewTaskForm.tsx`、`graph/NodeCard.tsx`、`panel/Actions.tsx`、`metrics/MetricsView.tsx`、`api/client.ts`、`strings.ts`。
- Test: `packages/kernel/test/graph/metrics.test.ts`；web 的 `PendingGraph.test.tsx`、`PlanReview.test.tsx`、`NewTaskForm.test.tsx`、`NodeCard.test.tsx`、`Actions.test.tsx`、`MetricsView.test.tsx`（都在 `packages/web/test/`，平铺）

**要点：**
- **待审批的子计划：**`pendingGraph(plan, nodes, parentId)` 把待定卡片挂在提出计划的节点下面；请求没有 nodeId 时挂在主节点下。
- **计划审批视图：**`TaskView` 显示最早的那个计划审批请求。`PlanReview` 的标题写明是谁的计划："主节点的计划"或"节点 k 的子计划"。表格加一列"可再拆分"（复选框，对应 `mayDelegate`）。
- **新任务表单：**加"最大层数（1–3）"，默认 1，发 `maxDepth`。
- **节点卡片和操作：**`mayDelegate` 节点的卡片加"可再拆分"标记。它的操作区只有发消息、改指令重跑、撤销，没有暂停 / 继续。
- **指标：**JSON 的 `depth: { max, byDepth: {depth, nodes}[] }` 只算工作节点；指标页加一行"层数"。

- [ ] **Step 1：写失败的测试**：
  - `a sub-plan's pending cards hang under the node that submitted it`
  - `the plan review names whose plan it is and edits mayDelegate`
  - `new task sends maxDepth`
  - `a delegating node shows its badge and offers no pause or resume`
  - `metrics count work nodes per depth and the maximum depth`
- [ ] **Step 2：运行确认失败**。
- [ ] **Step 3：实现。**
- [ ] **Step 4：运行**：`npm test -w @trellis/web`；`npm test -w @trellis/kernel -- metrics`；`npm run build`。Expected：PASS
- [ ] **Step 5：提交** — `git commit -m "feat(web): sub-plans, delegation badge and depth"`

---

### Task 10：端到端验证（真实 CLI，由控制者执行）

不写新代码，除非验证发现缺陷（缺陷按 fix loop 处理）。

1. **准备：**一个临时 git 仓库，放 `api/`、`web/`、`package.json`（`"test": "node --test"`）。
2. **交互运行**（`trellis serve`、内置浏览器、`--max-depth 2`）：
   - 任务要求两个节点：`backend` 标 `mayDelegate`，把 `api/` 再拆成 `api-core` 和 `api-tests` 两个子节点；`web` 是普通节点。
   - 检查：
     - 计划审批里能看到"可再拆分"；
     - backend 的子计划在它下面单独送审；
     - 子节点合并进 backend 的 worktree，backend 过闸门后合并进主节点；
     - 主节点被 backend 的报告唤醒一次；
     - 图上是三层；
     - 指标 JSON 里 `depth.max = 2`。
3. **撤销一棵子树：**另开一次任务，在 backend 的子节点运行时撤销 backend。整棵子树都被取消，没有残留的 worktree 和分支，主节点收到撤销报告。
4. **无头运行**同一个任务（`--no-human --max-depth 2 --no-review`）：子计划自动通过，任务完成并合并。
5. **默认 `--max-depth 1`：**规划提示词里没有"可再拆分"；计划里写了 `mayDelegate` 会被拒绝。
6. **清理：**不留 `claude` / `codex` 进程，没有残留的新分支，用户仓库的工作目录里没有 Trellis 的文件。

- [ ] **Step 1：**按 1–6 执行，把结果记入 SDD 账本：花费、要点、指标。
- [ ] **Step 2：**有缺陷就修（回到对应的 Task，按 fix loop），修完重跑受影响的步骤。

---

## 不在本计划内

- 讨论通道 → v1.1。
- 账户、黄金测试集、跑分 → Plan 6。
- Plan 5 遗留的小问题：卡片标记溢出（`.node-badges` 缺 `min-width: 0`）；审查者 `git stash -u` / `git clean` 会删基线文件；F4 测试的超时；暂定决策在 owner 合并后不自动升级。
- 子计划的成本预估之外的额度规划（Plan 6 的额度显示之后再看）。

## 路线图更新

| 计划 | 变化 |
|---|---|
| Plan 6 | 跑分可以比较 `--max-depth 1` 和 `2` 的通过率与成本；指标里的 `depth` 一节可用于这个对比。 |

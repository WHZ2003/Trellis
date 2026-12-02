# Plan 3b：持久会话、轮中插话与 Codex 审批 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 图模式的每个节点保持一个常驻的官方 CLI 会话。Claude 节点是一直开着的 `claude -p` stream-json 进程，Codex 节点各有一个自己的 `codex app-server`。用户在网页里给正在干活的子节点发消息，消息直接插进它当前这一轮，节点不停、不重启。暂停和取消用协议里的中断，不杀进程。Codex 节点要越出沙箱时的命令审批和文件审批也走网页。

**Architecture:** 新增"会话"一层：
- `proc/sessionProcess.ts`：常驻子进程，按行读写。
- `adapters/claude/session.ts` 和 `adapters/codex/session.ts`：各自实现同一个 `AgentSession` 接口（一轮、插话、中断、关闭）。
- `graph/sessionExecutor.ts`：按节点管理会话池，实现现有的 `TurnExecutor` 接口，另加 `interject` 和 `release`。因此 `runNodeUntilGate` 的"一轮 → 闸门 → 修复"循环不变。

某个节点的会话起不来时，这个节点自动退回 Plan 3 的"每轮一个进程"执行器。

**Tech Stack:** 沿用 Plan 1–3，不加任何新依赖。核实过的版本：Claude Code 2.1.325，codex-cli 0.172.0。

**Spec:** `docs/superpowers/specs/2026-12-01-trellis-design.md`。执行者需同时阅读 §3、§5、§7.5、§12.1–§12.3、§17。

## 已核实的协议事实（2026-12-02，本机 Windows 11 实测，执行者不必重测）

**Claude Code 2.1.325**，命令为 `claude -p --input-format stream-json --output-format stream-json --verbose [--replay-user-messages]`：
- **多轮：** 一个进程可以连续跑多轮。每写一行 `{"type":"user","uuid":"<uuid>","message":{"role":"user","content":[{"type":"text","text":"…"}]}}` 就开一轮。每轮依次输出 `system/init`（含 `session_id`、`capabilities`）、若干事件，最后一个 `result`。`result` 带 `subtype`、`is_error`、`result`、`total_cost_usd`、`queued_turn_count`、`result_index`。
- **回放：** 加 `--replay-user-messages` 后，每条 user 消息被收进某一轮时，会原样回显 `{"type":"user","uuid":<同一个 uuid>,"isReplay":true,…}`。
- **轮中插话：**
  - 一轮正在调工具时写入新的 user 消息：它在当前工具调用结束后并入**同一轮**。实测最终回答照做了，只有一个 `result`。
  - 模型还没开始回答时写入：也并进同一轮。
- **中断：**
  - stdin 写 `{"type":"control_request","request_id":"<id>","request":{"subtype":"interrupt"}}`。
  - stdout 回 `{"type":"control_response","response":{"subtype":"success","request_id":"<id>","response":{"still_queued":[]}}}`。
  - 随后这一轮以 `result` 结束（`subtype:"error_during_execution"`、`is_error:true`），之前有一条回显的 user 文本 `[Request interrupted by user]`。
  - 进程仍然可用，下一条消息正常开新一轮。
- **能力：** 2.1.325 的 `capabilities` 含 `interrupt_receipt_v1`、`interrupt_cancel_queued_v1`、`msg_lifecycle_v1` 等。官方文档说 `cancel_queued: true` 会取消还在排队的消息（`interrupt_cancel_queued_v1`）。
- **退出：** 关 stdin 后进程以 0 退出。

**codex-cli 0.172.0**，命令为 `codex app-server`。`--help` 仍标 `[experimental]`。
- **格式与握手：**
  - 消息是 JSON-RPC 2.0，但线上**不带** `"jsonrpc"` 字段；stdio 上每行一条 JSON。
  - 先发 `initialize {clientInfo:{name,title,version}}`。它的结果含 `userAgent`、`codexHome`、`platformFamily`。
  - 再发通知 `initialized`。
- **开线程：** `thread/start {cwd, sandbox:"workspace-write", approvalPolicy:"untrusted"|"on-request"|"never", model?}` 返回 `{thread:{id,…}, model, …}`。`thread/resume {threadId, …同样的可选项}` 按 id 重开（新进程里重开**未实测**，Task 4 的 live 测试核实）。
- **一轮：**
  - `turn/start {threadId, input:[{type:"text",text,text_elements:[]}]}` 返回 `{turn:{id,status:"inProgress"}}`。
  - 之后依次有 `turn/started`，以及 `item/started` / `item/completed`。item 的类型有 `userMessage`、`agentMessage{text}`、`reasoning`、`commandExecution{command,status,exitCode,aggregatedOutput}`、`fileChange{changes:[{path,kind:{type:"add"|"update"|"delete"},diff}],status}`、`mcpToolCall{server,tool,arguments,result,error,status}`。
  - 用量在 `thread/tokenUsage/updated {turnId, tokenUsage:{total,last}}` 里，两者都是 `{inputTokens,cachedInputTokens,outputTokens,reasoningOutputTokens,totalTokens}`。
  - 这一轮以 `turn/completed {turn:{id,status:"completed"|"interrupted"|"failed",error:{message}|null}}` 结束。
- **审批：**
  - 服务端请求 `item/commandExecution/requestApproval {threadId,turnId,itemId,command,cwd,reason,…}`，回 `{decision:"accept"|"acceptForSession"|"decline"|"cancel"}`。被拒的 item 以 `status:"declined"` 结束。
  - `item/fileChange/requestApproval {itemId,reason,grantRoot}` 用同样的 decision。
  - 实测：`approvalPolicy:"untrusted"` 时，每条 `node -e …` 都会请求审批。
- **插话：** `turn/steer {threadId, expectedTurnId, input, clientUserMessageId?}` 返回 `{turnId}`。插入的文字作为同一轮里的一个 `userMessage` item 出现，模型照做了。`userMessage` 的 `clientId` 是否等于 `clientUserMessageId` **未实测**。
- **中断：** `turn/interrupt {threadId, turnId}` 返回 `{}`，随后 `turn/completed` 的 `status` 为 `"interrupted"`。
- **配置与用户自己的 MCP：** `-c features.multi_agent=false` 在 app-server 上被接受。用户自己在 Codex 里配的 MCP 服务也会启动（有 `mcpServer/startupStatus/updated` 通知）。
- **退出：** 关 stdin 后以 0 退出。
- **版本相关：** 协议的 JSON Schema 可用 `codex app-server generate-json-schema --out <目录>` 生成，内容随版本变化。

## 本计划替用户做的决定（请核对）

| # | 决定 | 依据 |
|---|---|---|
| D1 | 图模式的节点默认用持久会话，交互运行和无头运行都用。`--sessions per-turn` 退回 Plan 3 的"每轮一个进程"。某个节点的持久会话起不来时（例如 app-server 握手失败），这个节点在本次运行剩下的时间里自动改用每轮一个进程，并提示一次。单节点基线（`--mode single-*`）不变。 | §12.1；§12.3"后备" |
| D2 | 一个节点一个常驻进程。Claude 是一直开着 stdin 的 `claude -p`（stream-json，加 `--replay-user-messages`）。Codex 是这个节点自己的 `codex app-server`，MCP 端点等仍用 `-c` 传。节点结束、暂停、或空闲满 5 分钟时关掉，下次用 `--resume` / `thread/resume` 重开。 | §5"每个节点一个官方 CLI 进程" |
| D3 | 轮中插话只给子节点。子节点正在一轮里（`running` / `needs_attention`）时，用户的消息直接送进这一轮：Claude 写一条 user 消息，Codex 用 `turn/steer`。节点不暂停、不重启，这一次 run 结束前保证送到。这一点改动了 §7.5 的"用户发消息时该节点暂停"：暂停是为了让节点停下来听；插话后不停也能听到，依赖它的下游节点本来就在等它。"暂停"按钮照旧可用。没有正在进行的轮时（闸门检查中，或节点在用每轮一个进程），照旧走 Plan 3 的"停下再带着消息续接"。主节点保持 R10（下一轮收到），因为主节点的轮很短，而且 R11"任务完成被搁置"依赖这一点。 | §7.5 |
| D4 | **Codex 审批：**交互运行里，可写节点用 `sandbox:"workspace-write"` + `approvalPolicy:"on-request"`：沙箱内照常自己跑；要越出沙箱时，命令审批和文件审批走和 Claude 权限请求同一条路（节点"等你处理"，网页上批准或拒绝）。无头运行和只读节点用 `"never"`，和现在的 `codex exec` 一样从不请求。其他服务端请求：权限扩展一律不给；向用户提问和 MCP 表单一律拒绝（节点要问人就用 `ask_human`）；令牌刷新、attestation 等一律回 JSON-RPC 错误。 | §12.1、§13 |
| D5 | 暂停、取消、超时都先用协议中断：Claude 用 `control_request` 的 `interrupt`（带 `cancel_queued: true`），Codex 用 `turn/interrupt`。中断后最多等 5 秒让这一轮结束，再关会话。只有中断失败，或 CLI 不支持（`system/init` 里没有 `interrupt_receipt_v1`）时，才杀进程树。 | §12.2 待核实项 |
| D6 | 接受 app-server 仍标为 experimental，由 D1 的自动退回兜底。协议事实写在适配器文件开头的注释里，带版本和日期，和 Plan 1–3 一样。 | §17"CLI 频繁更新" |
| D7 | Codex 每一轮的 token 用量从 `thread/tokenUsage/updated` 算：这一轮结束时的 `total` 减去这一轮开始前的 `total`。成本仍是 `null`（Codex 不报美元）。 | §15.4 |
| D8 | **网页：**插话的消息在对话里带"插话"标记；运行中节点的消息框下面说明它会送进当前这一轮；Codex 的审批复用权限卡片，内容写明命令、目录和理由。不加新页面。 | §14.3 |

## Global Constraints

- **运行环境：**Node.js `>=22`；TypeScript `strict: true`；ESM（`"type": "module"`，`module: NodeNext`）。必须在 Windows 11 原生和 Linux（WSL2）上都能运行；路径一律用 `node:path` / `node:os`。
- **CLI 与凭据：**
  - 只启动官方、未修改的 `claude` / `codex`。
  - **绝不读取、复制、记录凭据文件或令牌。**Codex 的 `account/chatgptAuthTokens/refresh`、`attestation/generate` 等请求一律回 JSON-RPC 错误，从不处理。
  - `initialize` 的结果（含 `codexHome` 路径）不写进数据库、事件、日志或指标。
- **文件与依赖：**
  - 不往用户仓库的工作目录里写本系统的文件；数据和 worktree 都在 `~/.trellis/` 下。
  - 依赖只能是 MIT / Apache-2.0 / BSD / ISC 许可；本计划不加新依赖。
  - 产品和命令名用 `trellis`，不含任何厂商名。
- **提示词与测试：**提示词和插话一律通过 stdin 传给 CLI，绝不放进命令行参数。调用真实 CLI 的测试只在 `TRELLIS_LIVE=1` 时运行。
- **消息来源：**发给节点的每条消息都带来源标签。用户的插话标 `[from: user]`，子节点的话绝不能当成用户批准。
- **进程清理：**内核启动的每个常驻 CLI 进程，在节点结束、任务结束、Ctrl+C（`trellis run` 和 `trellis serve`）时都必须结束，不留孤儿 `claude` / `codex` 进程；Windows 上按进程树结束。
- **审批与分支：**未经用户批准，绝不改动用户的目标分支。无头模式下 Codex 节点不请求审批（`approvalPolicy:"never"`），Claude 的权限请求照旧拒绝。

## Review Focus

1. **CLI 进程在一轮中途退出**（崩溃、被任务管理器结束、额度用完）→ 这一轮以失败结束，带上 stderr 末尾；下一轮用 resume 重开；绝不挂住。钉在 Task 2、Task 4（会话层）和 Task 5（重开）。
2. **插话正好碰上这一轮结束**（竞态）→ 消息不丢也不重复：要么在这一轮里送到，要么作为紧接着的一轮在同一次 `turn()` 里送到。执行器报 `no_turn` 时走 Plan 3 的路径。钉在 Task 2（排队的轮）、Task 4（steer 被拒）和 Task 6（回退路径）。
3. **用户暂停或取消时，节点正卡在一个审批上** → 审批以 `cancel` 或拒绝收尾，请求过期，节点不停在"等你处理"。钉在 Task 4 和 Task 6。
4. **长任务里大量空闲会话**（主节点等子节点半小时）→ 空闲满 5 分钟的会话被关掉，下一轮用 resume 重开；常驻进程数有上限。钉在 Task 5。
5. **CLI 升级改了协议**（新事件、少了 capability、握手报错）→ 不认识的消息忽略或记为 `raw_unparsed`；没有 `interrupt_receipt_v1` 就退回杀进程；app-server 起不来就退回每轮一个进程并提示一次。钉在 Task 2、Task 4 和 Task 5。

---

## 文件结构

```
packages/kernel/src/
  proc/lineReader.ts                          # 新：从 runTurn.ts 抽出的按行切分 + 启动失败文案（两边共用）
  proc/sessionProcess.ts                      # 新：常驻子进程
  proc/runTurn.ts                             # 改：改用 lineReader
  adapters/session.ts                         # 新：AgentSession 接口、SessionOpen、SessionStartError
  adapters/claude/command.ts                  # 改：抽出 claudeArgs()，新增 buildClaudeSessionCommand()
  adapters/claude/session.ts                  # 新：Claude 常驻会话
  adapters/codex/command.ts                   # 改：抽出 codexConfigArgs()，新增 buildCodexAppServerCommand()
  adapters/codex/appServer.ts                 # 新：JSON-RPC 客户端
  adapters/codex/appServerEvents.ts           # 新：通知 → AgentEvent
  adapters/codex/session.ts                   # 新：Codex 常驻会话
  core/types.ts                               # 改：prompt 事件加 interjected
  graph/sessionExecutor.ts                    # 新：按节点的会话池（实现 TurnExecutor）
  graph/nodeRunner.ts  graph/human.ts  graph/stepIn.ts  graph/toolHandlers.ts  graph/orchestrator.ts   # 改：接线
  cli/args.ts  cli/graphRun.ts  cli/graphInteractive.ts  cli/serve.ts  server/taskRunner.ts            # 改：--sessions
packages/kernel/test/
  fixtures/echo-session.mjs  fixtures/fake-claude-session.mjs  fixtures/fake-codex-app-server.mjs
  fixtures/codex/app-server-turn.jsonl
packages/web/src/
  panel/Conversation.tsx  panel/NodePanel.tsx  strings.ts            # 改：插话标记、消息框说明
```

---

### Task 1：常驻子进程

**Files:**
- Create: `packages/kernel/src/proc/lineReader.ts`
- Create: `packages/kernel/src/proc/sessionProcess.ts`
- Modify: `packages/kernel/src/proc/runTurn.ts`
- Create: `packages/kernel/test/fixtures/echo-session.mjs`
- Test: `packages/kernel/test/proc/sessionProcess.test.ts`

**Interfaces:**
- Consumes: `buildChildEnv`（`proc/childEnv.ts`）；`cross-spawn`；`tree-kill`。
- Produces:
  ```ts
  // proc/lineReader.ts —— 从 runTurn.ts 原样抽出，runTurn 改用它
  export function createLineSplitter(onLine: (line: string) => void): { write(chunk: Buffer): void; end(): void };
  export function spawnFailureText(file: string, cwd: string, err: unknown): string;   // "CLI not found: <file>" 等
  // proc/sessionProcess.ts
  export interface ProcSpec { file: string; args: string[]; env: Record<string, string | undefined> }
  export interface ProcExit { code: number | null; stderrTail: string; spawnError?: string }
  export interface SessionProcess {
    readonly pid: number | undefined;
    readonly alive: boolean;
    /** 写一行（自动加换行）；进程已退出或 stdin 已关时返回 false，不抛异常。 */
    writeLine(line: string): boolean;
    /** 关 stdin，等最多 graceMs（默认 5000）让它退出，否则杀进程树；幂等。 */
    close(graceMs?: number): Promise<ProcExit>;
    /** 立刻杀进程树（不对已退出的 pid 发信号）。 */
    kill(): void;
    readonly exited: Promise<ProcExit>;
  }
  export function startSessionProcess(spec: ProcSpec, opts: { cwd: string; onLine: (line: string) => void;
    killTree?: (pid: number, cb: (err?: Error) => void) => void }): SessionProcess;
  ```

`echo-session.mjs` 的行为：
- 每读到一行 stdin，就回一行 `{"echo":<原文>}`。
- 读到 `exit:<n>` 时，以 n 退出，并在退出前往 stderr 写 `bye`。
- 读到 `child:<file>` 时，派生一个活 60 秒的孙进程，把它的 pid 写进 `<file>`。
- 环境变量 `ECHO_IGNORE_EOF=1` 时，stdin 关闭后继续活 60 秒。
- 输出时可以把一行拆成 3 字节一块，并用 CRLF 结尾（由 `ECHO_CHUNKED=1` 控制）。

- [ ] **Step 1：写失败的测试**（`test/proc/sessionProcess.test.ts`）：
  - `echoes each line written, across chunk boundaries and CRLF`
  - `close() ends stdin and resolves with exit code 0`
  - `close() kills the whole tree when the process ignores stdin EOF`：孙进程的 pid 之后不再存活。
  - `writeLine returns false once the process has exited`
  - `a process that exits by itself resolves exited with its code and stderr tail`：`exit:3` 得到 `code` 3，`stderrTail` 含 `bye`。
  - `a missing executable resolves exited with spawnError "CLI not found: <file>"`
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/kernel -- test/proc/sessionProcess.test.ts`；Expected: FAIL（模块不存在）
- [ ] **Step 3：实现。**抽出 `lineReader.ts`，`runTurn.ts` 改用它（行为不变）；实现 `sessionProcess.ts`。与 `runTurn` 保持一致：
  - `windowsHide`、`shell:false`；
  - stderr 只留最后 8 KiB；
  - 杀进程前检查它还活着；
  - 进程退出后最多再读 2 秒 stdout。
- [ ] **Step 4：运行全部内核测试** — `npm test -w @trellis/kernel`；Expected: PASS（含原有 `runTurn` 测试）
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): long-lived CLI session process"`

---

### Task 2：会话接口与 Claude 常驻会话

**Files:**
- Create: `packages/kernel/src/adapters/session.ts`
- Create: `packages/kernel/src/adapters/claude/session.ts`
- Modify: `packages/kernel/src/adapters/claude/command.ts`
- Create: `packages/kernel/test/fixtures/fake-claude-session.mjs`
- Test: `packages/kernel/test/adapters/claude/session.test.ts`
- Test: `packages/kernel/test/live/claudeSession.live.test.ts`

**Interfaces:**
- Consumes: `startSessionProcess`、`ProcSpec`（Task 1）；`parseClaudeLine`；`TurnRequest`、`AdapterContext`、`AgentEvent`、`TurnOutcome`（`core/types.ts`）。
- Produces:
  ```ts
  // adapters/session.ts
  export interface ApprovalAsk { kind: 'command' | 'file_change'; detail: string }
  export interface SessionOpen {
    req: Omit<TurnRequest, 'prompt'>;          // resumeSessionId 有值时续接
    ctx: AdapterContext;
    cwd: string;
    onEvent: (e: AgentEvent) => void;
    /** 只在交互运行里有：厂商的审批请求问用户，true = 允许。没有它 = 无头。 */
    approve?: (ask: ApprovalAsk, signal: AbortSignal) => Promise<boolean>;
    /** 测试用：替换要启动的命令（默认由各适配器的 build…Command 生成）。 */
    spec?: ProcSpec;
  }
  export type InterjectResult = 'sent' | 'no_turn';
  export interface AgentSession {
    readonly sessionId: string | undefined;
    readonly alive: boolean;
    /** 跑一轮，直到这一轮以及插进来的每条消息都处理完才 resolve。从不 reject。
     *  signal 被 abort → 协议中断（D5）→ outcome.canceled；超时 → outcome.timedOut。 */
    turn(prompt: string, opts: { timeoutMs: number; signal: AbortSignal }): Promise<TurnOutcome>;
    /** 有正在进行的 turn() 时把文字送进去并返回 'sent'；否则什么都不发，返回 'no_turn'。 */
    interject(text: string): InterjectResult;
    close(): Promise<void>;
  }
  export class SessionStartError extends Error {}
  export const INTERRUPT_GRACE_MS = 5_000;
  // adapters/claude/command.ts
  export function buildClaudeSessionCommand(req: Omit<TurnRequest, 'prompt'>, ctx: AdapterContext): ProcSpec;
  // = buildClaudeCommand 的参数和环境（两者共用抽出来的 claudeArgs()），再加 '--replay-user-messages'；没有 stdin 字段
  // adapters/claude/session.ts
  export function openClaudeSession(o: SessionOpen): Promise<AgentSession>;   // 只有进程起不来时才 reject（SessionStartError）
  ```

**Claude 会话的规则（核实过的协议见文首）：**
- **开一轮：**每条 user 消息（这一轮的提示词，以及每条插话）都带新的 `randomUUID()`。会话记下"已发出、还没回显"的 uuid 集合。
- **逐行处理：**
  - `isReplay` 的 user 行：从集合里删去它的 uuid。
  - `control_response` 行：交给等待中的中断。
  - `system/init` 行：记下 `capabilities`。
  - 除 `control_response` 外，每一行都交给 `parseClaudeLine`，再转给 `onEvent`。
- **这一轮何时结束：**收到 `result`，且集合为空，且 `queued_turn_count` 为 0（字段缺失按 0 算）。结果按最后一个 `result` 来定：
  - 成功 = `subtype === 'success'` 且不是 `is_error`；
  - `finalText` 取 `result`；
  - `sessionId` 取 init 的 `session_id`。
- **中断（abort 或超时）：**
  - 若已见过 `interrupt_receipt_v1`：写 `{"type":"control_request","request_id":"trellis-int-<n>","request":{"subtype":"interrupt","cancel_queued":true}}`，等这一轮的 `result` 最多 `INTERRUPT_GRACE_MS`。等到了：进程留着，结果标 `canceled` 或 `timedOut`。
  - 等不到，或从没见过这个 capability：杀进程树，`alive` 变为 false。
- **进程在一轮中途退出：**结果为失败，`error` 取 `result` 的文字，没有就取 stderr 末尾；`alive` 变为 false。

`fake-claude-session.mjs` 只实现上面用到的协议子集：
- **每条 user 行：**
  - 命令行有 `--replay-user-messages` 时先回显；
  - 然后 `system/init`，`capabilities` 取环境变量 `FAKE_CAPS`（逗号分隔，默认 `interrupt_receipt_v1,interrupt_cancel_queued_v1`），`session_id` 取 `FAKE_SESSION`（默认 `s-1`）；
  - `FAKE_TOOL_MS` 有值时：先发一个 `tool_use`，等这么久，再发 `tool_result`。等的期间收到的 user 行并进本轮，回答为 `got: <第一条> + <第二条>`；
  - 没有工具调用时，`FAKE_TEXT_MS` 内收到的 user 行另起一轮（先出 `queued_turn_count:1` 的 `result`，再出第二轮的）；
  - 最后输出 `result success`。
- **`control_request interrupt`：**回 `control_response`，并以 `error_during_execution` 结束当前轮。
- **`FAKE_EXIT_AFTER=<n>`：**第 n 轮中途往 stderr 写 `boom`，以 1 退出。

- [ ] **Step 1：写失败的测试**（`test/adapters/claude/session.test.ts`，`spec` 指向 `process.execPath` + 假 CLI）：
  - `buildClaudeSessionCommand adds --replay-user-messages and keeps every per-turn flag`
  - `two turns run in one process with one session id`（两次 `turn()` 都成功，pid 不变）
  - `a message interjected during a tool call joins the turn`：只有一个结果，`finalText` 为 `got: first + second`。
  - `a message interjected while text streams becomes a queued turn that the same turn() call waits for`
  - `interject returns 'no_turn' and writes nothing when no turn is in flight`
  - `abort sends interrupt with cancel_queued, resolves canceled, and the next turn works`
  - `without interrupt_receipt_v1 an abort kills the process and alive becomes false`
  - `a timeout interrupts and resolves timedOut`
  - `the process dying mid-turn resolves failed with the stderr tail and alive false`
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/kernel -- test/adapters/claude/session.test.ts`；Expected: FAIL
- [ ] **Step 3：实现**，并在 `session.ts` 开头写上已核实的协议注释（版本、日期）。
- [ ] **Step 4：写 live 测试**（`test/live/claudeSession.live.test.ts`，只在 `TRELLIS_LIVE=1` 时跑，模型 `haiku`，在临时目录里放 `a.txt`、`b.txt`、`c.txt`）：
  1. 第一轮只要求回 `OK`。
  2. 第二轮要求用 Read 依次读三个文件。在第一个 `tool_call` 事件时插话"最后一个词写 PINEAPPLE"。断言：`finalText` 以 `PINEAPPLE` 结尾，这次 `turn()` 只有一个 `turn_completed`。
  3. 第三轮要求输出 1 到 300，1 秒后 abort。断言：`canceled`，随后第四轮回 `OK`。
  4. `close()` 后用 `resumeSessionId` 重开，问上一轮让它以哪个词结尾。断言：回答含 `PINEAPPLE`。这一步核实 `--resume` 在常驻模式下可用。
- [ ] **Step 5：运行** — `npm test -w @trellis/kernel`；PASS。`TRELLIS_LIVE=1 npm test -w @trellis/kernel -- test/live/claudeSession.live.test.ts`；PASS（记下花费）
- [ ] **Step 6：提交** — `git commit -m "feat(kernel): persistent Claude session over stream-json"`

---

### Task 3：Codex app-server 的 JSON-RPC 客户端与事件转换

**Files:**
- Create: `packages/kernel/src/adapters/codex/appServer.ts`
- Create: `packages/kernel/src/adapters/codex/appServerEvents.ts`
- Create: `packages/kernel/test/fixtures/codex/app-server-turn.jsonl`
- Test: `packages/kernel/test/adapters/codex/appServer.test.ts`
- Test: `packages/kernel/test/adapters/codex/appServerEvents.test.ts`

**Interfaces:**
- Consumes: `AgentEvent`（`core/types.ts`）。
- Produces:
  ```ts
  // appServer.ts
  export class RpcError extends Error { constructor(readonly code: number, message: string) }
  export class AppServerClient {
    constructor(write: (line: string) => boolean, handlers: {
      onNotification(method: string, params: unknown): void;
      /** resolve 的值作为 result 回给服务端；reject（任何错误）→ 回 {id, error:{code:-32603, message}}。 */
      onServerRequest(method: string, params: unknown): Promise<unknown>;
    });
    /** 喂一行 stdout；不是 JSON-RPC 消息时返回 false（调用方记 raw_unparsed）；从不抛异常。 */
    handleLine(line: string): boolean;
    /** id 从 1 递增；线上不带 "jsonrpc"。超时、错误应答、failAll 都 reject（RpcError 或 Error）。 */
    request<T>(method: string, params: unknown, timeoutMs: number): Promise<T>;
    notify(method: string, params?: unknown): void;
    failAll(reason: string): void;
  }
  export const NOT_SUPPORTED = -32601;
  // appServerEvents.ts —— 每个会话一个实例
  export class CodexEventMapper {
    /** 把一条通知变成内部事件；不认识的通知（包括所有 …/delta）返回 []。 */
    map(method: string, params: unknown): AgentEvent[];
  }
  ```

**映射规则：**工具名沿用 `adapters/codex/parse.ts`（`shell`、`apply_patch`、`mcp:<server>/<tool>`），这样网页上的显示不变。

| 通知 | 事件 |
|---|---|
| `item/started` · `commandExecution` | `tool_call {id: item.id, name:'shell', input:{command}}` |
| `item/started` · `mcpToolCall` | `tool_call {id, name:'mcp:<server>/<tool>', input: arguments}` |
| `item/completed` · `agentMessage` | `assistant_text {text}`（并记为本轮最后一段回答） |
| `item/completed` · `commandExecution` | `tool_result {toolCallId:id, isError: status!=='completed' \|\| exitCode!==0, output: aggregatedOutput ?? ''}` |
| `item/completed` · `fileChange` | `tool_call {name:'apply_patch', input:{paths}}` + `tool_result {isError: status!=='completed'}` + 每个改动一个 `file_change`（`add`→`create_or_overwrite`，`update`→`edit`，`delete`→`delete`） |
| `item/completed` · `mcpToolCall` | `tool_result {isError: status==='failed', output: JSON.stringify(result ?? error ?? '')}` |
| `thread/tokenUsage/updated` | 不出事件；记下 `total`（D7） |
| `turn/started` | 不出事件；记下"这一轮开始前的 total"。这一轮还没收到任何用量时，用它第一次用量的 `total - last` 作为起点。 |
| `turn/completed` | `usage {inputTokens, outputTokens, cachedInputTokens = 本轮 total 之差, costUsd:null}`，然后 `turn_completed {ok: status==='completed', resultText: 本轮最后一段回答, error: turn.error?.message ?? (status==='interrupted' ? 'interrupted' : undefined)}` |
| `error`（`willRetry:false`） | `notice {level:'error', message: error.message}` |
| `warning` / `configWarning` / `deprecationNotice` | `notice {level:'warning'}` |

`app-server-turn.jsonl`：照文首核实过的消息形状手写，每行一条通知（只要 `method` 和 `params`）。内容覆盖一轮：用户消息、一段回答、一条命令（成功）、一个文件改动（add + update）、一次 MCP 调用、两次用量更新和 `turn/completed`。

- [ ] **Step 1：写失败的测试**：
  - `appServer.test.ts`：
    - `responses are matched to requests by id`
    - `an error response rejects with RpcError code and message`
    - `a server request is answered with the handler's result under the same id`
    - `a rejecting handler is answered with error -32603`
    - `a request times out and a late response is ignored`
    - `failAll rejects every pending request`
    - `lines without the jsonrpc field are accepted and written without it`
    - `a non-JSON line returns false`
  - `appServerEvents.test.ts`：
    - `maps the recorded turn to the expected events`（完整的期望事件数组）
    - `usage of a second turn is the difference of totals`
    - `an interrupted turn completes with ok false and error "interrupted"`
    - `delta and unknown notifications map to nothing`
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/kernel -- test/adapters/codex/appServer.test.ts test/adapters/codex/appServerEvents.test.ts`；Expected: FAIL
- [ ] **Step 3：实现**
- [ ] **Step 4：运行** — 同上；Expected: PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): Codex app-server JSON-RPC client and event mapping"`

---

### Task 4：Codex 常驻会话（app-server）

**Files:**
- Create: `packages/kernel/src/adapters/codex/session.ts`
- Modify: `packages/kernel/src/adapters/codex/command.ts`
- Create: `packages/kernel/test/fixtures/fake-codex-app-server.mjs`
- Test: `packages/kernel/test/adapters/codex/session.test.ts`
- Test: `packages/kernel/test/live/codexSession.live.test.ts`

**Interfaces:**
- Consumes: `AgentSession`、`SessionOpen`、`SessionStartError`、`INTERRUPT_GRACE_MS`（Task 2）；`AppServerClient`、`CodexEventMapper`、`NOT_SUPPORTED`（Task 3）；`startSessionProcess`（Task 1）。
- Produces:
  ```ts
  // adapters/codex/command.ts
  export function buildCodexAppServerCommand(req: Omit<TurnRequest, 'prompt'>, ctx: AdapterContext): ProcSpec;
  // = ['app-server', …codexConfigArgs(req)]；codexConfigArgs 从 buildCodexCommand 抽出：
  //   MCP 的 url、default_tools_approval_mode="approve"、tool_timeout_sec，以及 features.multi_agent=false。
  //   沙箱、模型、审批策略不放在命令行上（放进 thread 参数）。环境里有 CODEX_HOME 时照传。
  // adapters/codex/session.ts
  export function openCodexSession(o: SessionOpen): Promise<AgentSession>;  // 失败时 reject SessionStartError，并且不留进程
  export const APP_SERVER_INIT_TIMEOUT_MS = 30_000;
  export const THREAD_OPEN_TIMEOUT_MS = 60_000;   // 用户自己的 MCP 服务启动可能较慢
  export const RPC_TIMEOUT_MS = 30_000;
  export function codexThreadPolicy(autonomy: Autonomy, interactive: boolean):
    { sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'; approvalPolicy: 'on-request' | 'never' };
  // read → read-only/never；edits → workspace-write/(interactive ? on-request : never)；full → danger-full-access/never
  ```

**Codex 会话的规则：**
- **打开：**
  1. 启动进程。
  2. `initialize {clientInfo:{name:'trellis', title:'Trellis', version:<内核 package.json 的 version>}}`，然后通知 `initialized`。
  3. 有 `resumeSessionId` 时 `thread/resume {threadId, cwd, sandbox, approvalPolicy, model?}`，否则 `thread/start {cwd, sandbox, approvalPolicy, model?}`。`interactive` 取 `o.approve !== undefined`。
  4. 发 `session_started {sessionId: thread.id, model}`。

  任何一步失败或超时：关掉进程，reject `SessionStartError`，消息里带 RPC 错误或 stderr 末尾。
- **一轮：**
  1. `turn/start {threadId, input:[{type:'text', text, text_elements:[]}]}`，记下 turn id。
  2. 等对应 id 的 `turn/completed`。
  3. 这时若还有没被收进这一轮的插话，立刻用它们（按顺序，用空行连接）再 `turn/start` 一轮，并接着等。
  4. 结果按最后一轮来定：`completed` 为成功；`interrupted` 按中断原因标 `canceled` 或 `timedOut`；`failed` 为失败，带上 `error.message`。
- **插话：**
  - 不在一轮里：返回 `no_turn`。
  - 在一轮里：生成 uuid，发 `turn/steer {threadId, expectedTurnId, input, clientUserMessageId: uuid}`，把这段文字记为"待收进"，同步返回 `sent`。
  - 收到 `clientId === uuid` 的 `userMessage` item 时，视为收进；若 live 测试发现没有 `clientId`，就按"文字完全相同"匹配，并在注释里写明。
  - `turn/steer` 报错（例如这一轮刚结束）：文字留在"待收进"里，由上面的"再开一轮"送到。
- **服务端请求（D4）：**

  | 请求 | 回复 |
  |---|---|
  | `item/commandExecution/requestApproval` | 有 `approve`：问它，`kind:'command'`，`detail` 为 ``Codex command: `<command>` in <cwd>``，有理由时再加 ` — <reason>`。允许 → `accept`，拒绝 → `decline`；问的过程中这一轮被中断 → `cancel`。无头：直接 `decline`，不问。 |
  | `item/fileChange/requestApproval` | 同上，`kind:'file_change'`，`detail` 为 `Codex file changes`，有 `grantRoot` 时加 ` under <grantRoot>`，有理由时加 ` — <reason>` |
  | `item/permissions/requestApproval` | `{permissions:{}, scope:'turn'}`（什么都不给） |
  | `item/tool/requestUserInput` | `{answers:{}}` |
  | `mcpServer/elicitation/request` | `{action:'decline', content:null}` |
  | 其他（包括 `account/chatgptAuthTokens/refresh`、`attestation/generate`、`item/tool/call`，以及旧版 `execCommandApproval`、`applyPatchApproval`） | JSON-RPC 错误 `NOT_SUPPORTED`（`not supported by Trellis`） |
- **中断：**`turn/interrupt {threadId, turnId}`，等 `turn/completed` 最多 `INTERRUPT_GRACE_MS`；等不到就杀进程，`alive` 变为 false。
- **进程退出：**`failAll`；正在进行的轮以失败结束，带上 stderr 末尾。

`fake-codex-app-server.mjs` 的行为：
- **握手：**`initialize` 之前的任何请求都回错误 `Not initialized`。`FAKE_INIT_FAIL=1` 时 `initialize` 回错误。
- **开线程：**`thread/start` 回 id `thr-1`，`thread/resume` 回请求里的 id。把收到的 `sandbox`、`approvalPolicy` 写进 `FAKE_PARAMS_FILE`。
- **`turn/start`：**
  1. 发 `turn/started` 和 `userMessage`。
  2. `FAKE_APPROVAL=command|file` 时发对应的审批请求，等到回复。
  3. `FAKE_ITEM_MS` 内收到的 steer 并进本轮（发 `userMessage`，`clientId` 为它的 `clientUserMessageId`）。`FAKE_STEER_FAIL=1` 时 steer 回错误 `no active turn`。
  4. 发 `agentMessage`，文字为 `got: <各段输入用 + 连接>; approval=<decision>`。
  5. 发两次 `thread/tokenUsage/updated`，再发 `turn/completed`。
- **`turn/interrupt`：**回 `{}`，并以 `interrupted` 结束当前轮。
- **`FAKE_SERVER_REQ=<method>`：**发一个这样的服务端请求，把收到的回复写进 `FAKE_REPLY_FILE`。

- [ ] **Step 1：写失败的测试**（`test/adapters/codex/session.test.ts`）：
  - `buildCodexAppServerCommand starts app-server with the MCP and sub-agent -c flags and no sandbox flag`
  - `codexThreadPolicy maps autonomy and interactivity`（列出三种 autonomy × 两种 interactive 的全部 6 种组合）
  - `handshake then thread/start: session_started carries the thread id`
  - `resumeSessionId uses thread/resume`
  - `a failed initialize rejects with SessionStartError and leaves no process`
  - `a command approval asks approve() with the command, directory and reason; allow → accept, deny → decline`
  - `a headless session declines approvals without asking`
  - `credential, attestation and unknown server requests get error -32601 and never reach approve()`
  - `permissions, user-input and elicitation requests are refused with the fixed replies`
  - `a steered message joins the turn (one outcome, clientUserMessageId sent)`
  - `a steer the server refuses is delivered as a follow-up turn in the same turn() call`
  - `abort sends turn/interrupt, resolves canceled, and the next turn works`
  - `an approval pending when the turn is aborted is answered cancel`
  - `the app-server dying mid-turn resolves failed with the stderr tail and alive false`（假服务端在 `FAKE_EXIT_IN_TURN=1` 时，于 `turn/started` 之后往 stderr 写 `boom` 并以 1 退出）
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/kernel -- test/adapters/codex/session.test.ts`；Expected: FAIL
- [ ] **Step 3：实现**，在 `session.ts` 开头写已核实的协议注释（版本、日期）。
- [ ] **Step 4：写 live 测试**（`test/live/codexSession.live.test.ts`，只在 `TRELLIS_LIVE=1` 时跑，临时 git 仓库，交互策略）：
  1. 要求依次运行 `node -e "console.log(6*7)"` 和 `node -e "console.log(1+1)"`。测试里的 `approve` 第一次允许、第二次拒绝。断言：输出提到 42，第二条被拒。
  2. 在第一个 `tool_call` 时插话"最后一个词写 PINEAPPLE"。断言：`finalText` 以 `PINEAPPLE` 结尾。核实 `clientId` 的回显，并把结果写进注释。
  3. 长输出的一轮，1 秒后 abort。断言：`canceled`。
  4. `close()` 后用 `resumeSessionId` 在**新进程**里重开，问它刚才让它以哪个词结尾。断言：回答含 `PINEAPPLE`。
  5. 在测试里用 `startToolServer` 起一个 Trellis MCP 端点（照 `mcpTools.live.test.ts` 的做法），要求节点调用一次 `report_progress`。断言：内核收到了调用。这一步核实 app-server 下 `-c mcp_servers…` 和 `default_tools_approval_mode` 有效。
  6. 记下每轮各次用量更新的 `last` 之和与 `total` 之差是否相等，写进 `appServerEvents.ts` 的注释（D7 的算法不变）。
- [ ] **Step 5：运行** — `npm test -w @trellis/kernel`；PASS。`TRELLIS_LIVE=1 npm test -w @trellis/kernel -- test/live/codexSession.live.test.ts`；PASS（记下用量）
- [ ] **Step 6：提交** — `git commit -m "feat(kernel): persistent Codex session over app-server with approvals"`

---

### Task 5：按节点的会话执行器

**Files:**
- Create: `packages/kernel/src/graph/sessionExecutor.ts`
- Modify: `packages/kernel/src/graph/nodeRunner.ts`
- Modify: `packages/kernel/src/core/types.ts`
- Test: `packages/kernel/test/graph/sessionExecutor.test.ts`

**Interfaces:**
- Consumes: `AgentSession`、`SessionOpen`、`SessionStartError`、`InterjectResult`、`ApprovalAsk`（Task 2）；`openClaudeSession`（Task 2）；`openCodexSession`（Task 4）；`createCliExecutor`。
- Produces:
  ```ts
  // core/types.ts
  | { kind: 'prompt'; text: string; interjected?: true }
  // graph/nodeRunner.ts
  export interface TurnInput { /* …原有字段… */
    /** 交互运行里 Codex 节点的审批去处（D4）；无头时不给。 */
    approve?: (ask: ApprovalAsk, signal: AbortSignal) => Promise<boolean>;
  }
  export interface TurnExecutor {
    run(input: TurnInput): Promise<TurnOutcome>;
    /** 把用户的话送进节点正在进行的一轮（D3）；没有就返回 'no_turn'，什么都不做。 */
    interject?(nodeId: string, text: string): InterjectResult;
    /** 关掉节点的常驻会话（如果有）；幂等，从不 reject。 */
    release?(nodeId: string): Promise<void>;
  }
  /** 从 createCliExecutor 抽出：持久化事件、记录 session id、转给 onEvent；出错不影响这一轮。 */
  export function persistEvent(db: Db, nodeId: string, e: AgentEvent, onEvent?: (nodeId: string, e: AgentEvent) => void): void;
  export function turnRequestFor(input: TurnInput): Omit<TurnRequest, 'prompt'>;   // 从 createCliExecutor 抽出的同一套映射
  // graph/sessionExecutor.ts
  export const SESSION_IDLE_MS = 5 * 60_000;
  export function createSessionExecutor(deps: {
    db: Db;
    onEvent?: (nodeId: string, e: AgentEvent) => void;
    /** 默认：claude → openClaudeSession，codex → openCodexSession。 */
    openSession?: (vendor: Vendor, o: SessionOpen) => Promise<AgentSession>;
    /** 默认：createCliExecutor({ db, onEvent })。 */
    fallback?: TurnExecutor;
    idleMs?: number;
  }): Required<TurnExecutor>;
  ```

**执行器的规则：**
- **`run(input)`：**
  1. 节点已退回每轮一个进程时，交给 `fallback.run`。
  2. 否则取这个节点的活会话。没有，或 `alive` 为 false 时打开一个：`resumeSessionId` 取 `node.sessionId`；`approve` 取 `input.approve`。
  3. 打开时抛 `SessionStartError`：记一条 `notice`（warning：`persistent session could not start (<原因>); this node runs one process per turn from now on`），把节点标为退回，交给 `fallback.run`（`fallback` 自己会发 prompt 事件）。
  4. 走会话时，先发 `{kind:'prompt', text}`，再调 `session.turn`。事件经 `persistEvent` 保存。
- **空闲：**一轮结束后，会话开始空闲计时，满 `idleMs` 就 `close()` 并移出会话池。下一个 `run` 会取消计时。
- **`interject`：**有活会话、节点没退回、且 `session.interject` 返回 `'sent'` 时，发 `{kind:'prompt', text, interjected:true}`。其余情况返回 `'no_turn'`。
- **`release`：**关会话，清计时，移出会话池。

- [ ] **Step 1：写失败的测试**（`test/graph/sessionExecutor.test.ts`，用脚本化的假 `openSession`；空闲用 `vi.useFakeTimers()`）：
  - `consecutive turns of a node reuse one session`
  - `a reopened session resumes from the node's stored session id`
  - `events, the prompt and the session id are persisted`
  - `interject sends to the session and persists an interjected prompt; 'no_turn' without a turn in flight`
  - `a SessionStartError falls back to the per-turn executor for that node only, with one notice`
  - `an idle session is closed after idleMs and the next turn reopens it with resume`
  - `a session that died is reopened on the next turn`
  - `release closes the session and is idempotent`
  - `approve from the turn input reaches the opened session`
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/kernel -- test/graph/sessionExecutor.test.ts`；Expected: FAIL
- [ ] **Step 3：实现**（`createCliExecutor` 改用抽出的 `persistEvent` / `turnRequestFor`，行为不变）
- [ ] **Step 4：运行全部内核测试** — `npm test -w @trellis/kernel`；Expected: PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): per-node session pool executor with per-turn fallback"`

---

### Task 6：接进图运行（插话、Codex 审批、清理、`--sessions`）

**Files:**
- Modify: `packages/kernel/src/graph/nodeRunner.ts`（`Cfg.approve` 传进 `TurnInput`）
- Modify: `packages/kernel/src/graph/human.ts`（`TurnScopes` 转发 `interject` / `release`）
- Modify: `packages/kernel/src/graph/toolHandlers.ts`
- Modify: `packages/kernel/src/graph/stepIn.ts`
- Modify: `packages/kernel/src/graph/orchestrator.ts`
- Modify: `packages/kernel/src/cli/args.ts`、`cli/main.ts`、`cli/graphRun.ts`、`cli/graphInteractive.ts`、`cli/serve.ts`、`server/taskRunner.ts`
- Test: `test/graph/control.test.ts`、`test/graph/permission.test.ts`、`test/graph/orchestratorExtras.test.ts`、`test/cli/args.test.ts`（追加用例）

**Interfaces:**
- Consumes: `TurnExecutor.interject` / `release`、`TurnInput.approve`、`createSessionExecutor`（Task 5）；`ApprovalAsk`（Task 2）。
- Produces:
  ```ts
  // graph/toolHandlers.ts —— 从 permission() 抽出，Claude 的 MCP 权限工具和 Codex 审批共用
  export function askPermission(ctx: HandlerContext, nodeId: string, detail: string, callSignal?: AbortSignal): Promise<boolean>;
  // 原有的流程照搬：可以时把节点标"等你处理"，requestApproval('permission', detail 截到 PERMISSION_DETAIL_MAX)，再恢复 running；请求出错记 notice、返回 false
  // graph/stepIn.ts
  interface StepInHost { /* …原有… */ interject(nodeId: string, text: string): InterjectResult }
  // cli/args.ts
  export type SessionsMode = 'persistent' | 'per-turn';   // 默认 'persistent'；`trellis run --mode graph` 和 `trellis serve` 都接受 --sessions
  // server/taskRunner.ts
  TaskRunnerDeps.sessions?: SessionsMode
  ```

**接线规则：**
- **插话（D3）：**在 `StepIn.message` 里，若同时满足：
  - 目标是子节点；
  - 它的 run 在进行中，状态是 `running` 或 `needs_attention`；
  - 这个节点没有排着的其他操作（保持 R10/R11 的顺序）；
  - `host.interject(node.id, tag('user', text))` 返回 `'sent'`；

  则不暂停、不排队。照旧记进给主节点的对话记录（§7.5"同步给父节点"），照旧记 `user_intervention`，回复 `Node <key> got your message during its current turn.`。否则走原来的路径，主节点永远走原来的路径（R10）。orchestrator 的 `interject` 实现为 `this.turns.executor.interject?.(id, text) ?? 'no_turn'`。
- **Codex 审批（D4）：**交互运行里，orchestrator 给 Codex 节点（子节点和主节点）的 `Cfg` / 主节点轮加 `approve = (ask, signal) => askPermission(ctx, nodeId, ask.detail, signal)`。Claude 节点和无头运行不加。
- **释放（D2）：**
  - 子节点的 run 结束为 `canceled`、`failed`、`paused`，或合并结束（done / failed）后：`exec.release(nodeId)`。
  - `waiting` 的节点不释放，由空闲计时处理。
  - `runGraphTask` 结束时（`finally`，包括失败、取消、Ctrl+C）：释放这个任务的每个节点，主节点也包括在内。
- **`--sessions`：**`graphRun`、`graphInteractive`、`serve` / `taskRunner` 按它选 `createSessionExecutor` 或 `createCliExecutor`，两者用同一个 `onEvent`。`USAGE` 两处都加上 `[--sessions persistent|per-turn]`。

- [ ] **Step 1：写失败的测试：**
  - `control.test.ts`：
    - `a message to a child in a turn is interjected: no pause, the run goes on, the master's chat note has it`
    - `interject 'no_turn' falls back to pause-and-continue`
    - `a message while the child is verifying waits as before`
    - `a message queued behind a pause is not interjected`
    - `messages to the master are never interjected (R10)`
  - `permission.test.ts`：
    - `a Codex approval goes through the same permission request: needs_attention, user allows → true`
    - `the turn ending expires a pending Codex approval and the node returns to running`
    - `headless runs give Codex nodes no approve hook`
  - `orchestratorExtras.test.ts`：
    - `every node's session is released when the task ends: done, failed and canceled`
    - `a paused child's session is released`
  - `args.test.ts`：
    - `--sessions per-turn parses for graph and serve`
    - `an unknown --sessions value is a usage error`
    - `--sessions defaults to persistent`
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/kernel`；Expected: 新用例 FAIL
- [ ] **Step 3：实现**
- [ ] **Step 4：运行全部测试和类型检查** — `npm test`、`npm run typecheck`；Expected: PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): interject into running children, Codex approvals in the web, session cleanup"`

---

### Task 7：网页与端到端检查

**Files:**
- Modify: `packages/web/src/strings.ts`
- Modify: `packages/web/src/panel/Conversation.tsx`、`packages/web/src/panel/groupConversation.ts`
- Modify: `packages/web/src/panel/Actions.tsx`（消息框在这里）
- Test: `packages/web/test/Conversation.test.tsx`、`packages/web/test/Actions.test.tsx`、`packages/web/test/RequestCard.test.tsx`（追加用例）

**Interfaces:**
- Consumes: `prompt` 事件的 `interjected`（Task 5，经 `apiTypes.ts` 的事件类型到前端）。
- Produces: `S.conversation.interjected = '插话'`；`S.actions.interjectHint = '节点正在运行：消息会在它当前这一轮里送到，不会打断它。'`（只在节点状态为 `running` 或 `needs_attention` 时显示）

- [ ] **Step 1：写失败的测试：**
  - `an interjected prompt shows the 插话 marker; a normal prompt does not`
  - `the message box of a running node shows the interject hint; a paused node's does not`
  - `a Codex permission request card shows its command detail`（复用现有 RequestCard，只断言 detail 原样显示）
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/web`；Expected: FAIL
- [ ] **Step 3：实现**
- [ ] **Step 4：运行全部测试、类型检查、构建** — `npm test`、`npm run typecheck`、`npm run build`；Expected: 全部 PASS
- [ ] **Step 5：端到端检查**（执行者用应用内浏览器和真实 CLI，会用到额度）：
  - **准备：**在临时仓库里运行 `node packages/kernel/dist/cli/main.js serve --repo <临时仓库>`，打开打印的网址，新建任务：用 Plan 2 冒烟用的小型 Python 任务，`vendors` 为 claude + codex。
  - **插话：**在 Codex 子节点和 Claude 子节点运行中各发一条消息，内容是"最后在 README 里加一行 `checked by user`"。断言：
    - 对话里出现带"插话"标记的消息；
    - 节点没有暂停；
    - 在这条消息和这一轮结束之间，没有新的 `session_started` 事件，也就是没有重启；
    - 最终合并的结果里有这一行。
  - **审批：**如出现 Codex 审批卡片，就批准一次。
  - **合并：**批准最终合并。断言：任务 `done`，并合并进 `main`。
  - **取消：**再开一个任务，在运行中取消。断言：网页显示已取消、`main` 不变；用 `tasklist`（Windows）确认没有留下这次启动的 `claude.exe` / `codex.exe` 进程。
- [ ] **Step 6：提交** — `git commit -m "feat(web): mark interjected messages and explain live delivery"`

---

## 不在本计划内

- Claude 的 `--permission-prompt-tool stdio`（控制协议里的权限请求）：继续用已核实的 MCP `permission` 工具。
- Codex 的 `acceptForSession`、执行策略修订、网络策略修订：审批只有"允许一次 / 拒绝"。
- Codex 的 `item/tool/requestUserInput` 转给用户：节点要问人就用 `ask_human`。
- 子 agent 树显示（`--forward-subagent-text`、`subAgentActivity`）：节点关闭了 CLI 自带的子 agent。
- 单节点基线改用常驻会话；app-server 的 daemon / WebSocket 传输；`thread/fork`（重跑按 §7.5 另起新会话）。
- 共享记忆 → Plan 4；注册表、审查节点 → Plan 5；账户页、额度 → Plan 6。
- Plan 3 留下的待办（数据目录锁、启动时清理孤儿任务、过期请求显示等）仍按原路线图处理。

## 路线图更新

| 计划 | 变化 |
|---|---|
| Plan 3b（本计划） | 完成 Plan 3 的 D1 拆出来的全部内容。 |
| Plan 6 | 额度显示可用 Codex app-server 的 `account/rateLimits/read` / `account/rateLimits/updated`，以及 Claude stream-json 的 `rate_limit_event`（两者都已在实测输出里出现）。 |

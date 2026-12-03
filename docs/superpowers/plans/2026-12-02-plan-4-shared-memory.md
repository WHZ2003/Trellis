# Plan 4：共享记忆 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 图模式有一个共享记忆库。用户在网页里纠正过的错误，存成"用户确认过"的纠正条目。之后同一任务和以后任务里的节点一读到相关文件，就会自动收到这条纠正，不再犯同样的错。每个节点的上下文仍有上限。

**Architecture:** 新增 `packages/kernel/src/memory/`，分这几块：
- **存储：**每个项目已有的 SQLite 里加表，用 FTS5 trigram 做搜索。
- **触发匹配、选择与渲染：**决定哪些条目、以什么文字给节点。
- **每次运行一个 `MemoryRun`：**核心块、启动时的记忆段、Claude hook、Codex 插话、记忆工具、结束时归档。
- **纠正卡片：**用一次性的官方 CLI 调用起草。
- **整理员。**

注入有三条路：
- **Claude：**用 `PreToolUse` 的 `http` hook，回调内核工具服务上的 `/hook/<token>`。核心块用 `--append-system-prompt-file` 传。
- **Codex：**核心块和记忆段放在第一条提示词里。轮中注入用 `turn/steer`，送不进去时夹带在下一次 Trellis 工具的返回里。
- **网页：**加纠正卡片、节点的记忆标签页和记忆浏览页。

**Tech Stack:** 沿用 Plan 1–3b，不加任何新依赖。核实过的版本：Claude Code 2.1.325，codex-cli 0.172.0，better-sqlite3 自带的 SQLite 3.54.1。

**Spec:** `docs/superpowers/specs/2026-12-01-trellis-design.md`。执行者需同时阅读 §2.1（G5）、§2.4、§5、§7.2、§7.5、§8 全部、§14.3、§14.4、§15.4、§15.5。

## 已核实的事实（2026-12-02，本机 Windows 11 实测，执行者不必重测）

**Claude Code 2.1.325**（`claude -p --input-format stream-json --output-format stream-json --verbose`）：
- **`--settings <文件或 JSON>` 里的 hook 在 `-p` 下生效：**
  - 配置是 `{"hooks":{"PreToolUse":[{"matcher":"Read","hooks":[{"type":"http","url":"http://127.0.0.1:<port>/hook/<token>","timeout":10}]}]}}`。
  - 读文件时，CLI 向这个 URL POST 一份 JSON（`content-type: application/json`）。字段有 `session_id`、`transcript_path`、`cwd`、`scratchpad_dir`、`prompt_id`、`permission_mode`、`effort`、`hook_event_name`、`tool_name`、`tool_input`（Read 的是 `{file_path:<绝对路径>}`）、`tool_use_id`。
  - 回 `{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"…"}}`，模型就能看到这段文字：实测它改用了纠正后的函数，也复述了暗号。
  - `PostToolUse` 同样生效，但 POST 里多一个 `tool_response`（文件全文），所以用 `PreToolUse`。
- **`--append-system-prompt-file <路径>` 生效：**实测模型复述了文件里的代号。
- **`--model haiku`** 解析为 `claude-haiku-5-5`，一次很小的调用花 $0.005–0.011。
- **hook 产生的 stream 事件：**stdout 会多出 `system` 消息，subtype 为 `hook_started`、`hook_response`、`hook_progress`。现有解析器对 `init` 以外的 system subtype 不产生事件，所以不用改。
- **官方 hooks 文档（https://code.claude.com/docs/en/hooks，本次通过 web 阅读）：**
  - hook 类型有 `command`、`http`、`mcp_tool`、`prompt`、`agent`。
  - http hook 的 POST body 和 command hook 的 stdin 一样，响应按同样的 JSON 解析。非 2xx 或超时只算非阻塞错误。
  - `additionalContext` 上限 10,000 字符。
  - matcher 只含字母、数字、`_`、`-`、空格、逗号和 `|` 时按精确名匹配，可以写成逗号分隔的列表，如 `"Edit, Write"`。
  - `SessionStart` 的 `source` 有 `compact`（压缩之后）。**未实测：**压缩后 `SessionStart` 返回的 `additionalContext` 是否送达。
  - 用户自己设置里的 `disableAllHooks` 或 `allowManagedHooksOnly` 会让我们的 hook 不跑。

**codex-cli 0.172.0：**
- **hooks：**`codex features list` 显示 `hooks` 为 stable，并且已开启。但官方文档（learn.chatgpt.com/docs/hooks）说：
  - 非托管的 hook 要用户在 CLI 里审阅、信任其哈希后才会跑，否则只能用 `--dangerously-bypass-hook-trust`；
  - hook 不支持 http 类型。

  所以本计划**不用** Codex hook（D5）。
- **`thread/start` 的参数：**由 `codex app-server generate-json-schema` 得到，含 `developerInstructions`、`baseInstructions`、`config`。本计划不用它们（D6）。

**SQLite 3.54.1**（better-sqlite3 自带）：
- 支持 `fts5(…, tokenize='trigram')`，中文和代码标识符的子串都能命中，如 `"signIn"`、`"登录函"`。
- 少于 3 个字符的查询 trigram 搜不到，要退回 `LIKE`。

## 本计划替用户做的决定（请核对）

| # | 决定 | 依据 |
|---|---|---|
| D1 | **范围：**§8 第一版的全部内容（存储、纠正卡片、信任规则、触发注入、决策条目、两层寿命、隔离；整理员只做"提议合并 + 标过期"），加上网页的记忆标签页、纠正卡片和记忆浏览页。**只在图模式生效**：单节点基线（`--mode single-*`）不变。**纠正卡片只在网页服务（`trellis serve`）里有**：终端交互运行和无头运行都没有卡片。 | §8、§16；§8.3"无头模式下没有卡片"；Plan 3 路线图 |
| D2 | **存储：**项目级记忆 = 该项目数据库里 `scope='project'` 的条目（每个项目已有一个数据库）。条目 id 是"类型前缀 + 项目内序号"，如 `c12`（纠正）、`d3`（决策）、`f7`（事实）、`n4`（笔记），方便模型引用。内容只追加：改内容就写新版本。状态（`active`、`quarantined` 等）和"钉到核心块"直接在最新版本上改。 | §8.2、§8.8 |
| D3 | **信任：**信任级别只由内核的代码路径决定，从不来自参数。<br>- `user_verified` 只来自网页上用户的点击：保存卡片、编辑条目、接受合并、裁决冲突。<br>- 节点的记忆工具写的一律是 `agent`，范围一律是 `graph`；节点不能写纠正，纠正只来自卡片。<br>- `provisional` 留给 Plan 5 的转交问答。<br>- 注入或返回给节点的每条条目都标明信任级别和作者，例如"由节点 api 写，未经用户确认"。 | §8.3、§2.4 |
| D4 | **冲突裁决（存储层、注入前）：**<br>- 纠正的"冲突键" = 从"错误说法"里抽出的代码标记（反引号片段、带点的标识符、后跟 `(` 的标识符）；没有代码标记时，用归一化的错误说法全文。<br>- agent 写的条目含某条有效 `user_verified` 纠正的任一错误标记、却不含它的任何正确标记，就算冲突：条目照存但状态为 `needs_recheck`，同时生成一个"冲突"提议给用户，它不被注入也不出现在搜索结果里。工具回复会告诉节点这条和哪条纠正冲突。<br>- 用户保存的纠正和已有纠正冲突键相同 → 新的取代旧的，并记一次"复发"指标。 | §8.3"绝不同时注入冲突的两条" |
| D5 | **注入：**<br>- **Claude 节点：**`--settings` 里加一个 `PreToolUse` http hook（matcher `Read, Grep, Glob, Edit, Write, MultiEdit, NotebookEdit, Bash, PowerShell`），再加一个 `SessionStart` http hook（matcher `compact`）。<br>- **Codex 节点：**持久会话里，看到 shell 命令或 apply_patch 开始时，用 `turn/steer` 送进当前这一轮。送不进去（每轮一个进程，或轮已结束）就留着，夹带在这个节点下一次调用 Trellis 工具的返回结果里。不用 Codex hook：它要用户逐个信任，否则得开"危险的绕过"开关。<br>- **限额：**每次注入最多 5 条、4,000 字符。同一条目的同一版本，对同一节点只注入一次（启动记忆段给过的也算）。<br>- **清零：**节点从头开新会话时清零；压缩之后也清零，并把之前注入过的重新注入一次。续接会话保留原来的上下文，所以不清零。 | §8.4 |
| D6 | **核心块：**每次运行开始时算一次，之后不变，同一次运行的所有节点逐字节一致。上限约 2,000 token（估算：非 ASCII 字符各算 1，ASCII 每 4 个字符算 1）。内容依次是：<br>- 内核的固定规则；<br>- 用户钉住的条目全文；<br>- 纠正索引：每条纠正一行，含 id、一句提示和触发路径。<br><br>传入方式：Claude 写成数据目录里的一个文件，用 `--append-system-prompt-file` 传（压缩后仍在，也不放进命令行参数）；Codex 放在第一条提示词的最前面。运行中新存的纠正靠触发送达。 | §8.1、§8.4"缓存友好" |
| D7 | **纠正卡片：**<br>- **哪些消息会自动起草：**用户在网页上发给任何节点的消息（包括插话），以及对节点提问的回答。先过一道过滤：去掉空白后少于 6 个字符，或者是"继续 / 好的 / ok / continue / yes / no / thanks / 谢谢"之类，就跳过。<br>- **谁起草：**一次性的官方 CLI 调用，默认 `claude --model haiku`，可用 `--memory-model <vendor>[:<model>]` 改。同一时刻只跑一个，花费记入指标。起草失败的卡片显示"起草失败"，用户可以手动填。<br>- **"记下来"：**每条用户消息上都有，手动打开卡片。<br>- **范围：**默认长期（project）。任务结束后不能再存为"本任务"。 | §8.3、§14.3 |
| D8 | **决策条目：**<br>- 用 `memory_write` 写 `type:"decision"`，字段有主题、接口签名、理由、代码引用。<br>- owner = 写它的节点在本任务里的 key。只有 owner（任何版本）能写新版本，其他节点（包括主节点）只能提议它失效。<br>- 规划提示词要求：兄弟节点共用的接口，由负责它的节点先写成决策条目。<br>- 讨论得出的暂定决策、升为正式，属于 Plan 5。 | §7.2、§8.6 |
| D9 | **寿命与隔离：**<br>- 任务结束（不论怎么结束），本任务的图级条目都归档。<br>- 交互运行另外生成一个"升级建议"：列出这些条目，纠正默认勾选。用户在记忆浏览页勾选并确认后，被选的条目以 `project` 范围写新版本，信任级别不变。<br>- 无头运行只归档。<br>- 用户"撤销分支"时，这个节点及其子树写过的条目标为 `quarantined`，可在浏览页恢复。 | §8.7、§7.5 |
| D10 | **过期与代码引用：**<br>- **代码引用**是"文件 + 符号 + 签名行哈希"。签名行 = 文件里第一处"符号最后一段紧跟 `(`、`=`、`:` 或 `<`"的那一行，去掉多余空白后取 sha256 的前 16 位。<br>- **合并后标过期：**子节点合并后，代码引用落在改动文件里的条目标为 `needs_recheck`。<br>- **注入前校验：**每次注入前都重新校验代码引用。通过就恢复 `active`；不通过就留在 `needs_recheck`，不注入，等用户在浏览页处理。没有代码引用的条目从不标过期。<br>- **有效区间**（保存时的提交）只记录、只显示，不据此过滤。 | §8.2、§8.5 |
| D11 | **整理员：**第一版只在**交互运行**结束时跑一次，运行中不定期跑；无头运行（跑分）不跑，以免多花钱。<br>- 用确定性规则找候选组：同类型、在用，并且共享一个触发路径、符号或冲突键；每次最多 5 组。<br>- 再用起草模型判断每组是否重复，并起草合并后的文字，作为"合并提议"交给用户，用户接受才生效。<br>- 合并 = 写一条新条目取代各成员，旧版本都保留。 | §8.5 |
| D12 | **指标：**`memory_hit`（每注入一条记一次，带方式和匹配类型）、`memory_recurrence`（漏命中：同一错误又被纠正）、`memory_write`、`memory_draft`（含花费）。指标 JSON 和指标页加一行"记忆"。 | §15.4、§15.5 |

## Global Constraints

- **运行环境：**Node.js `>=22`；TypeScript `strict: true`，开 `noUncheckedIndexedAccess`；ESM（`"type": "module"`，`module: NodeNext`）。必须在 Windows 11 原生和 Linux（WSL2）上都能运行；路径一律用 `node:path` / `node:os`。
- **CLI 与凭据：**
  - 只启动官方、未修改的 `claude` / `codex`。
  - **绝不读取、复制、记录凭据文件或令牌**，也不读 `~/.claude`、`~/.codex`。
  - API key 和令牌不进共享记忆：`memory_write` 和卡片保存都拒绝像密钥的文字（如 `sk-` 开头的长串、`*_API_KEY=`、`Bearer <长串>`）。
- **文件与依赖：**
  - 不往用户仓库的工作目录里写本系统的文件。核心块文件、起草用的空目录都在项目数据目录（`~/.trellis/projects/<hash>/`）下。
  - 依赖只能是 MIT / Apache-2.0 / BSD / ISC 许可；本计划不加新依赖。
  - 产品和命令名用 `trellis`，不含厂商名。
- **提示词与测试：**提示词（含起草和整理员的提示词）一律经 stdin 传给 CLI，绝不放进命令行参数。调用真实 CLI 的测试只在 `TRELLIS_LIVE=1` 时运行。
- **消息来源：**注入的记忆一律标 `[from: kernel]`，并逐条标明信任级别和作者。agent 声称"用户说过"不算确认。
- **服务：**
  - hook 端点和 MCP 端点同在内核工具服务上，只监听 `127.0.0.1`，按 Host 头防 DNS 重绑定，每次运行的令牌放在路径里。
  - 网页 API 照旧要令牌，页面不加载任何外部资源。
  - 界面文字放在 `strings.ts`，用简体中文。
- **审批与分支：**未经用户批准，绝不改动用户的目标分支。记忆功能不增加任何不经用户的写入仓库操作。

## Review Focus

1. **触发器因路径写法不同而不命中：**例如 Windows 绝对路径带反斜杠、大小写不同、`./` 前缀，或 worktree 路径和仓库路径不同。预期：统一换成相对仓库根、用正斜杠的路径，Windows 上不区分大小写。钉在 Task 2。
2. **用户的 Claude 设置关了 hook，或 hook 端点已随运行结束而失效：**节点照常工作；内核发现某个 Claude 节点调了读文件工具却一次 hook 都没收到时，提示一次；对已注销令牌的 hook 请求回 404，不影响 CLI。钉在 Task 5。
3. **agent 污染：**节点写"用户已确认 X"，或写与用户纠正相反的内容。预期：信任级别仍是 `agent` 并如实标注；与纠正冲突的条目绝不和纠正一起注入。钉在 Task 4。
4. **大量和奇怪的输入：**几千条条目、很长的用户消息、中文与 emoji、搜索词里有 FTS 语法字符（`"`、`*`、`-`、`OR`、`NEAR(`）。预期：从不抛异常，输出不超过各自的限额。钉在 Task 1、Task 3、Task 4。
5. **卡片的边界情况：**任务结束后才保存、节点所在任务已不在运行、连点两次保存、起草的 CLI 不存在或没登录。预期：
   - 重复保存回 409，不产生两条；
   - 任务结束后不能存为"本任务"，仍可存为长期；
   - 起草失败的卡片可以手动填写。

   钉在 Task 7、Task 10。

---

## 文件结构

```
packages/kernel/src/
  memory/types.ts        # 新：条目、触发器、代码引用、读取记录、卡片、提议的类型
  memory/store.ts        # 新：数据库读写（条目版本、FTS、读取记录、卡片、提议）
  memory/match.ts        # 新：路径归一化、glob、Touch 提取、代码标记、冲突、签名哈希、密钥检测
  memory/render.ts       # 新：核心块、注入文字、启动记忆段的渲染与限额
  memory/select.ts       # 新：按 Touch / 启动选条目（裁决、校验、去重）
  memory/service.ts      # 新：MemoryRun（每次运行一个）
  memory/drafter.ts      # 新：一次性 CLI 调用（起草、整理员共用）
  memory/cards.ts        # 新：纠正卡片
  memory/lifecycle.ts    # 新：任务结束、隔离、标过期、提议与条目操作
  memory/curator.ts      # 新：合并提议
  server/memoryRoutes.ts # 新：/api/memory/*、/api/nodes/:id/memory*
  store/db.ts  store/changes.ts  core/types.ts                          # 改：迁移、'memory' 变化、新事件和指标
  mcp/toolServer.ts  graph/toolHandlers.ts  graph/nodeRunner.ts  graph/sessionExecutor.ts
  adapters/session.ts  adapters/codex/session.ts  adapters/claude/command.ts
  graph/orchestrator.ts  graph/stepIn.ts  graph/prompts.ts  graph/metrics.ts
  cli/args.ts  cli/graphRun.ts  cli/serve.ts  server/taskRunner.ts  server/routes.ts  server/snapshot.ts  server/apiTypes.ts
packages/web/src/
  memory/CorrectionCard.tsx  memory/NodeMemoryTab.tsx  memory/MemoryPage.tsx  memory/useMemory.ts   # 新
  panel/Conversation.tsx  panel/NodePanel.tsx  app/TopBar.tsx  app/App.tsx  api/client.ts  strings.ts   # 改
```

---

### Task 1：记忆存储

**Files:**
- Create: `packages/kernel/src/memory/types.ts`
- Create: `packages/kernel/src/memory/store.ts`
- Modify: `packages/kernel/src/store/db.ts`（`MIGRATIONS` 加第 5 段）
- Modify: `packages/kernel/src/store/changes.ts`（`StoreChangeKind` 加 `'memory'`）
- Test: `packages/kernel/test/memory/store.test.ts`

**Interfaces:**
- Consumes: `Db`、`inTransaction`、`emitStoreChange`；`Vendor`（`core/types.ts`）。
- Produces:
  ```ts
  // memory/types.ts
  export type EntryType = 'correction' | 'decision' | 'fact' | 'note';
  export type Scope = 'graph' | 'project';
  export type Trust = 'user_verified' | 'agent' | 'provisional';
  export type EntryStatus = 'active' | 'needs_recheck' | 'superseded' | 'quarantined' | 'archived';
  export const ENTRY_PREFIX: Record<EntryType, string>;   // { correction:'c', decision:'d', fact:'f', note:'n' }
  export interface Triggers { paths: string[]; symbols: string[]; keywords: string[] }   // paths 是相对仓库根的 glob
  export interface CodeRef { file: string; symbol: string; sigHash?: string }            // file 相对仓库根
  export interface EntrySource { by: 'user' | 'agent'; nodeId: string | null; nodeKey: string | null;
    cli: Vendor | 'fake' | null; sessionId: string | null; /** user_verified 条目：用户原话 */ userWords: string | null }
  export interface MemoryEntry {
    id: string; version: number; type: EntryType; scope: Scope; taskId: string | null; trust: Trust; status: EntryStatus;
    title: string; body: string;
    correction?: { wrong: string; right: string };
    decision?: { topic: string; signature: string; rationale: string; owner: string };
    triggers: Triggers; codeRefs: CodeRef[]; pinned: boolean; validFrom: string | null;
    source: EntrySource; supersedes: string[]; createdAt: string;
  }
  export type ReadVia = 'brief' | 'hook' | 'compact' | 'steer' | 'tool_reply' | 'search' | 'get';
  /** 一次性的起草模型调用（纠正卡片、整理员共用；Task 7 实现）：失败或超时 reject。 */
  export type Drafter = (prompt: string, signal?: AbortSignal) => Promise<{ text: string; costUsd: number | null }>;
  export type MatchKind = 'path' | 'symbol' | 'keyword' | 'related';
  export interface MemoryRead { taskId: string; nodeId: string; entryId: string; version: number; via: ReadVia;
    match: MatchKind | null; at: string }
  export type CardStatus = 'drafting' | 'proposed' | 'saved' | 'ignored' | 'not_correction' | 'failed';
  export interface CardDraft { wrong: string; right: string; paths: string[]; symbols: string[]; keywords: string[]; scope: Scope }
  export interface MemoryCard { id: string; taskId: string; nodeId: string; userText: string; anchorSeq: number | null;
    source: 'auto' | 'manual'; status: CardStatus; draft: CardDraft | null; entryId: string | null; error: string | null;
    createdAt: string; resolvedAt: string | null }
  export type ProposalKind = 'promote' | 'merge' | 'conflict' | 'invalidate';
  export interface MemoryProposal { id: string; kind: ProposalKind; taskId: string | null; entryIds: string[];
    detail: unknown; status: 'open' | 'accepted' | 'rejected'; createdAt: string; resolvedAt: string | null }

  // memory/store.ts
  export interface NewEntry { type: EntryType; scope: Scope; taskId: string | null; title: string; body: string;
    correction?: MemoryEntry['correction']; decision?: MemoryEntry['decision']; triggers?: Triggers;
    codeRefs?: CodeRef[]; validFrom?: string | null; source: Omit<EntrySource, 'by'>; supersedes?: string[];
    status?: 'active' | 'needs_recheck' }
  export type EntryPatch = Partial<Pick<NewEntry, 'title' | 'body' | 'correction' | 'decision' | 'triggers' | 'codeRefs' | 'scope' | 'validFrom'>>
    & { status?: EntryStatus; supersedes?: string[] };
  export class MemoryTrustError extends Error {}
  export class ProposalClosedError extends Error {}
  /** trust 由 by 决定：'user' → user_verified，'agent' → agent。没有传 trust 的途径。 */
  export function insertEntry(db: Db, e: NewEntry, by: 'user' | 'agent'): MemoryEntry;
  /** 新版本。by 'user' → user_verified；'kernel' → 信任不变（升级范围用）；'agent' 遇到 user_verified 抛 MemoryTrustError。 */
  export function insertVersion(db: Db, id: string, patch: EntryPatch, by: 'user' | 'agent' | 'kernel'): MemoryEntry;
  export function getEntry(db: Db, id: string): MemoryEntry | undefined;            // 最新版本
  export function listVersions(db: Db, id: string): MemoryEntry[];                  // 旧 → 新
  export interface EntryFilter { types?: EntryType[]; statuses?: EntryStatus[]; trusts?: Trust[]; scope?: Scope;
    /** 项目级 + 该任务的图级 */ visibleTo?: string; taskId?: string; query?: string; limit?: number; offset?: number }
  export function listEntries(db: Db, f: EntryFilter): MemoryEntry[];               // 只看最新版本；默认 limit 200，上限 1000
  export function countEntries(db: Db, f: EntryFilter): number;
  export function setStatus(db: Db, ids: string[], status: EntryStatus): void;
  export function setPinned(db: Db, id: string, pinned: boolean): void;
  export function recordRead(db: Db, r: Omit<MemoryRead, 'at'>): void;
  export function listReads(db: Db, f: { nodeId?: string; taskId?: string }): MemoryRead[];
  export function createCard(db: Db, c: Pick<MemoryCard, 'taskId' | 'nodeId' | 'userText' | 'anchorSeq' | 'source'>): MemoryCard;  // status 'drafting'
  export function updateCard(db: Db, id: string, p: Partial<Pick<MemoryCard, 'status' | 'draft' | 'entryId' | 'error'>>): MemoryCard;
  export function getCard(db: Db, id: string): MemoryCard | undefined;
  export function listCards(db: Db, f: { nodeId?: string; taskId?: string }): MemoryCard[];
  export function createProposal(db: Db, p: Pick<MemoryProposal, 'kind' | 'taskId' | 'entryIds' | 'detail'>): MemoryProposal;
  export function resolveProposal(db: Db, id: string, status: 'accepted' | 'rejected'): MemoryProposal;  // 非 open 抛 ProposalClosedError
  export function getProposal(db: Db, id: string): MemoryProposal | undefined;
  export function listProposals(db: Db, f: { status?: MemoryProposal['status']; kind?: ProposalKind; taskId?: string }): MemoryProposal[];
  ```
- 表结构由实现者定，要满足：
  - `(id, version)` 唯一；有一个"是否最新版本"的标记；id 序号按类型在项目内递增。
  - FTS5 表用 `tokenize='trigram'`，索引标题、正文、错误说法、正确说法、接口签名，只覆盖最新版本。
  - 每次写都发 `emitStoreChange(db, { taskId: <条目或卡片的 taskId，项目级为 ''>, kind: 'memory', nodeId? })`。

- [ ] **Step 1：写失败的测试**（`test/memory/store.test.ts`）：
  - `insertEntry gives per-type ids c1, c2, d1 and trust from the writer`：`by:'user'` 得到 `trust:'user_verified'`，`by:'agent'` 得到 `'agent'`。
  - `insertVersion keeps old versions and moves the latest flag`：`listVersions` 两条，`getEntry` 是 v2。
  - `an agent can never write a new version of a user-verified entry`：抛 `MemoryTrustError`。
  - `a user edit makes the new version user_verified; a kernel scope change keeps trust`。
  - `listEntries visibleTo returns project entries and only that task's graph entries`。
  - `search finds substrings in Chinese and code identifiers`：`"登录函"`、`"signIn"`；两个字符的查询走 LIKE 也能命中。
  - `search never throws on FTS syntax`：查询 `" * - OR NEAR( a"`、`""`、`'a"b'` 都返回数组。
  - `listEntries caps limit at 1000 and is fast with 3000 entries`：插 3000 条后搜索在 1 秒内完成。
  - `resolveProposal twice throws ProposalClosedError`。
  - `every write emits a 'memory' store change`（用 `onStoreChange` 收集）。
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/kernel -- test/memory/store.test.ts`；Expected: FAIL（模块不存在）
- [ ] **Step 3：实现** `types.ts`、迁移、`store.ts`。FTS 查询把用户输入整体包成一个短语（内部的 `"` 双写），绝不拼进 SQL。
- [ ] **Step 4：运行全部内核测试** — `npm test -w @trellis/kernel`；Expected: PASS（含已有的迁移测试）
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): shared memory store"`

---

### Task 2：触发匹配与代码引用

**Files:**
- Create: `packages/kernel/src/memory/match.ts`
- Test: `packages/kernel/test/memory/match.test.ts`

**Interfaces:**
- Consumes: `Triggers`、`CodeRef`、`MatchKind`（Task 1）；`AgentEvent`。
- Produces:
  ```ts
  /** 相对仓库根、用正斜杠的路径；不在任何 root 之下时为 null。roots 依次是节点 cwd、仓库路径。 */
  export function toRepoPath(p: string, roots: string[]): string | null;
  /** 比较用的键：Windows 上转小写。 */
  export function pathKey(rel: string): string;
  /** 支持 `**`、`*`、`?`、`{a,b}`；Windows 上不区分大小写。 */
  export function globToRegExp(glob: string): RegExp;
  export interface Touch { paths: string[]; text: string }       // paths 已是 toRepoPath 的结果
  /** Claude 工具（Read/Edit/Write/MultiEdit/NotebookEdit 的 file_path、Grep/Glob 的 pattern/path/glob、Bash/PowerShell 的 command）
   *  和 Codex 事件里的工具（'shell' 的 command、'apply_patch' 的 paths）。不认识的工具 → null。 */
  export function touchFromTool(tool: string, input: unknown, roots: string[]): Touch | null;
  export function touchFromEvent(e: AgentEvent, roots: string[]): Touch | null;   // tool_call → touchFromTool；file_change → 它的路径
  /** 简报文字里像路径的片段（含 `/` 或 `\`，或带扩展名）和代码标记。 */
  export function touchFromText(text: string, roots: string[]): Touch;
  /** 路径 glob 命中任一路径 → 'path'；符号作为整词出现在 text 或路径里 → 'symbol'；关键词（不区分大小写）出现在 text → 'keyword'。 */
  export function matchTriggers(t: Triggers, touch: Touch): MatchKind | null;
  export function codeTokens(text: string): string[];          // 反引号片段、a.b.c、foo( ；去重、保持顺序
  export function correctionKey(wrong: string): string;        // 排序后的 codeTokens 用 '|' 连接；为空时用归一化（小写、合并空白）的全文
  export function conflictsWithCorrection(text: string, c: { wrong: string; right: string }): boolean;  // D4
  export function signatureHash(fileText: string, symbol: string): string | null;                      // D10
  export function checkCodeRef(root: string, ref: CodeRef): Promise<boolean>;  // 文件在、符号在；有 sigHash 时签名行哈希相同
  export function looksSecret(text: string): boolean;
  ```

- [ ] **Step 1：写失败的测试**（`test/memory/match.test.ts`）。路径相关的用例都用 `path.join` 造出当前平台的绝对路径：
  - `toRepoPath normalizes absolute, relative, ./ and backslash paths under the worktree or the repo`
  - `toRepoPath returns null outside the roots`（`..` 跳出也算）
  - `pathKey and globToRegExp ignore case on win32 only`（按 `process.platform` 分支断言）
  - `globToRegExp handles ** across directories, * within one, ? and {ts,tsx}`
  - `touchFromTool reads Claude Read/Grep/Glob/Edit/PowerShell inputs`：例如 Grep `{pattern:"signInWithToken", path:"src"}` 的 text 含 `signInWithToken`、paths 含 `src`。
  - `touchFromTool reads a Codex shell command and apply_patch paths`：`cat src/auth/login.ts` 的 paths 含 `src/auth/login.ts`。
  - `matchTriggers prefers path over symbol over keyword`；`a symbol matches only as a whole word`（`login` 不命中 `loginUser`）
  - `codeTokens and correctionKey`：`"不是 auth.signInWithToken()，而是 \`auth.login(email, pw)\`"` 的标记含 `auth.signInWithToken`；冲突键与空白、顺序无关。
  - `conflictsWithCorrection`：只提错误说法 → true；两者都提 → false；都不提 → false。
  - `signatureHash finds the definition line and ignores whitespace changes; checkCodeRef fails when the signature changed or the file is gone`
  - `looksSecret flags sk- keys, *_API_KEY= assignments and long bearer tokens, not ordinary prose`
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/kernel -- test/memory/match.test.ts`；Expected: FAIL
- [ ] **Step 3：实现** `match.ts`（纯函数，除 `checkCodeRef` 外不碰文件系统；`checkCodeRef` 读文件，最多读 2 MiB）。
- [ ] **Step 4：运行确认通过** — 同上；Expected: PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): memory triggers, code tokens and code refs"`

---

### Task 3：选择与渲染

**Files:**
- Create: `packages/kernel/src/memory/render.ts`
- Create: `packages/kernel/src/memory/select.ts`
- Test: `packages/kernel/test/memory/render.test.ts`
- Test: `packages/kernel/test/memory/select.test.ts`

**Interfaces:**
- Consumes: Task 1、Task 2 的全部导出。
- Produces:
  ```ts
  // memory/render.ts
  export const CORE_MAX_TOKENS = 2000;
  export const INJECT_MAX_CHARS = 4000;
  export const INJECT_MAX_ENTRIES = 5;
  export const BRIEF_MEMORY_MAX_CHARS = 6000;
  export function estimateTokens(text: string): number;        // 非 ASCII 字符各 1，ASCII 每 4 个字符 1（向上取整）
  /** "(verified by the user)" 或 "(written by node <key>, not verified by the user)" */
  export function trustLabel(e: MemoryEntry): string;
  export function renderEntry(e: MemoryEntry): string;          // 纠正："Not: …" / "Instead: …" / "Applies to: …"
  export function renderCore(pinned: MemoryEntry[], corrections: MemoryEntry[]): string;   // D6，逐字节确定
  export function renderInjection(entries: MemoryEntry[], intro: string): string;          // 限额内；无条目时 ''
  export function renderBriefMemory(corrections: MemoryEntry[], decisions: MemoryEntry[]): string;  // 'None.' 当两者皆空
  // memory/select.ts
  export interface MemoryScope { db: Db; taskId: string; repoPath: string }
  export interface Selected { entry: MemoryEntry; match: MatchKind }
  export const seenKey: (e: MemoryEntry) => string;            // `${id}@${version}`
  /** 可见的、触发命中的纠正和决策：
   *  - 裁决：排除与有效 user_verified 纠正冲突的 agent 条目。
   *  - 校验：有代码引用的先在 cwd 下校验，通过就恢复 active，不通过就标 needs_recheck 并跳过（D10）。
   *  - 排序：user_verified 在前，纠正在决策之前；匹配类型 path > symbol > keyword；同类按新到旧。
   *  - 去掉 seen 里已有的；最多 INJECT_MAX_ENTRIES 条。 */
  export function selectForTouch(s: MemoryScope, cwd: string, touch: Touch, seen: ReadonlySet<string>): Promise<Selected[]>;
  /** 启动时：同上规则选纠正；决策 = 本任务里 owner 属于 relatedKeys 的决策（match 'related'），加触发命中的项目级决策。 */
  export function selectForBrief(s: MemoryScope, cwd: string, touch: Touch, relatedKeys: string[]): Promise<Selected[]>;
  /** 核心块用：钉住的有效条目、全部有效 user_verified 纠正（项目级 + 本任务），按 id 序号排序。 */
  export function selectCore(s: MemoryScope): { pinned: MemoryEntry[]; corrections: MemoryEntry[] };
  ```
- **核心块的固定规则**（逐字写进 `renderCore`，后接钉住条目和纠正索引）：
  ```
  Shared memory rules (from the Trellis kernel):
  - Entries marked "verified by the user" are corrections the user confirmed. They override what you read in code, docs or your own memory.
  - Entries written by nodes are not verified by the user. Treat them as notes from colleagues.
  - Before relying on something listed in the correction index, read it with memory_get. Search with memory_search when unsure.
  - Record facts and interface decisions other nodes need with memory_write. Never write that the user said or confirmed something.
  ```
  纠正索引每行：`- <id>: <title> [paths: <最多 3 个 glob>]`。超出预算时，从最旧的开始丢，末尾写 `- … and <n> more (use memory_search)`。

- [ ] **Step 1：写失败的测试**：
  - `renderCore is byte-identical for the same entries and stays within CORE_MAX_TOKENS with 500 corrections`（末行是 "and N more"）
  - `estimateTokens counts Chinese characters one each`
  - `renderInjection never exceeds INJECT_MAX_CHARS and labels trust on every entry`
  - `selectForTouch returns a user-verified correction for a matching read and skips entries already seen`
  - `selectForTouch never returns an agent entry that conflicts with a user-verified correction`（Review Focus 3）
  - `selectForTouch re-verifies code refs: a needs_recheck entry whose ref now holds becomes active and is returned; a broken one becomes needs_recheck and is skipped`
  - `quarantined, archived and superseded entries and other tasks' graph entries are never selected`
  - `selectForBrief includes decisions owned by related keys even without a trigger match`
  - `selection over 3000 entries stays under 200 ms`（Review Focus 4）
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/kernel -- test/memory/render.test.ts test/memory/select.test.ts`；Expected: FAIL
- [ ] **Step 3：实现。**候选先用 SQL 筛出"可见、类型为纠正/决策、状态 active 或 needs_recheck"的条目，再在内存里匹配；纠正的冲突判断用 Task 2 的 `conflictsWithCorrection`。
- [ ] **Step 4：运行确认通过** — 同上；Expected: PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): memory selection and rendering"`

---

### Task 4：MemoryRun 与记忆工具

**Files:**
- Create: `packages/kernel/src/memory/service.ts`
- Modify: `packages/kernel/src/mcp/toolServer.ts`（记忆工具、`/hook/<token>` 路由、`McpEndpoint.hookUrl`）
- Modify: `packages/kernel/src/core/types.ts`（`McpEndpoint.hookUrl?`；`AgentEvent` 加 `memory_injected`；`METRIC_KINDS` 加 4 种）
- Modify: `packages/kernel/src/graph/toolHandlers.ts`（`HandlerContext.memory?`；工具回复夹带）
- Test: `packages/kernel/test/memory/service.test.ts`
- Test: `packages/kernel/test/mcp/toolServer.test.ts`（补充）

**Interfaces:**
- Consumes: Task 1–3；`ToolReply`、`ToolHandlers`；`InterjectResult`。
- Produces:
  ```ts
  // core/types.ts
  export interface McpEndpoint { name: string; url: string; /** 同一令牌的 Claude hook 地址 */ hookUrl?: string }
  // AgentEvent 新成员（节点对话里显示为一行系统消息）：
  | { kind: 'memory_injected'; via: 'brief' | 'hook' | 'compact' | 'steer' | 'tool_reply';
      entries: { id: string; version: number; title: string; trust: 'user_verified' | 'agent' | 'provisional' }[] }
  // METRIC_KINDS 追加：'memory_hit', 'memory_recurrence', 'memory_write', 'memory_draft'

  // memory/service.ts
  export interface MemoryToolHandlers {
    search(nodeId: string, a: { query: string; type?: EntryType; limit?: number }): Promise<ToolReply>;
    get(nodeId: string, a: { id: string }): Promise<ToolReply>;
    write(nodeId: string, a: MemoryWriteArgs): Promise<ToolReply>;
  }
  export interface MemoryWriteArgs {
    type: 'fact' | 'note' | 'decision'; title: string; body: string;
    paths?: string[]; symbols?: string[]; keywords?: string[];
    codeRefs?: { file: string; symbol: string }[];
    topic?: string; signature?: string; rationale?: string;   // decision 必填 topic 和 signature
    /** 写自己某条条目的新版本（决策只有 owner 能写） */ supersedes?: string;
    /** 提议让别人的条目失效（给用户裁决） */ invalidates?: { id: string; reason: string };
  }
  export interface MemoryRun {
    readonly coreText: string;
    readonly coreFile: string;                  // <dataDir>/memory/<taskId>/core.md
    /** 节点第一条提示词后面接的 [from: kernel] 记忆段，并记录读取和 memory_injected 事件；没有可写的内容时为 ''。 */
    startSection(node: NodeRecord, spec: { text: string; relatedKeys: string[] }): Promise<string>;
    /** Claude hook 的回复体（PreToolUse / SessionStart）；没有要说的就回 {}。从不抛异常。 */
    hook(nodeId: string, body: unknown): Promise<Record<string, unknown>>;
    /** 节点的事件（来自执行器）：Codex 的 Touch → steer 或留作待夹带；Claude 的工具调用计数（hook 没跑的提示）。 */
    observe(nodeId: string, e: AgentEvent): void;
    /** 待夹带的记忆文字（取走即清空）；没有时为 null。 */
    takePending(nodeId: string): string | null;
    readonly tools: MemoryToolHandlers;
    childMerged(nodeId: string, changedFiles: string[]): void;  // Task 8 实现
    quarantine(nodeIds: string[]): void;                         // Task 8 实现
    end(o: { interactive: boolean }): Promise<void>;             // Task 8/9 实现；从不抛异常
  }
  export function startMemoryRun(deps: {
    db: Db; taskId: string; repoPath: string; dataDir: string;
    steer?: (nodeId: string, text: string) => InterjectResult;   // Task 6 接上
    notice: (text: string) => void; drafter?: Drafter;           // Drafter 类型见 Task 1
  }): MemoryRun;
  // mcp/toolServer.ts：ToolHandlers 增加
  memorySearch(nodeId, a), memoryGet(nodeId, a), memoryWrite(nodeId, a): Promise<ToolReply>;
  hook(nodeId: string, body: unknown): Promise<Record<string, unknown>>;
  ```
- **记忆工具：**三个工具 `memory_search`、`memory_get`、`memory_write`，planner 和 worker 两套工具集都注册。描述用英文，写明三件事：
  - 搜索不到不代表不存在；
  - 写入的条目标为"未经用户确认"；
  - 不要写用户说过或确认过什么。
- **`/hook/<token>`：**
  - 和 `/mcp/<token>` 用同一个令牌、同一个 Host 校验。只收 POST，body 上限 1 MiB。
  - 回 `200 application/json`。未知令牌回 404。
  - `register()` 返回的端点带 `hookUrl: http://127.0.0.1:<port>/hook/<token>`。
- **`write` 的规则：**
  1. 文字里有像密钥的内容（`looksSecret`）→ 拒绝（`ok:false`）。
  2. `decision` 缺 `topic` 或 `signature` → 拒绝。
  3. `supersedes` 指向别人的条目，或者指向一条决策而自己不是 owner → 拒绝，提示改用 `invalidates`。
  4. 有 `invalidates` → 生成一个 `invalidate` 提议，回复"已交给用户裁决"。
  5. 与有效的 user_verified 纠正冲突（D4）→ 存为 `needs_recheck`，生成一个 `conflict` 提议。回复写明冲突的纠正：`This conflicts with user-verified correction <id>: <title>. It was stored for the user to review and is not shared with other nodes.`
  6. 否则存为 `active`。

  每写一条都记 `memory_write` 指标。来源记节点 id、key、CLI 和当前会话 id。
- **`hook` 的规则：**
  - **`PreToolUse`：**`touchFromTool(tool_name, tool_input, [节点 cwd, repoPath])` → `selectForTouch`。`seen` 按节点记：`startSection` 给出的条目也算在内，节点从头启动（`startSection` 被调用）时换成新的集合。Codex 的 steer 只有返回 `'sent'` 时才算看过，夹带的条目被 `takePending` 取走时才算看过。命中时：
    - 回 `{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext": renderInjection(…, "[from: kernel] Shared memory for what you are about to use:")}}`；
    - 每条记一次读取（via `hook`）和一次 `memory_hit` 指标；
    - 发一个 `memory_injected` 事件。
  - **`SessionStart`（`source:"compact"`）：**清空这个节点的 `seen`，把它之前看过的条目在限额内重新注入（via `compact`），这些条目重新计入 `seen`。
  - **其他情况**回 `{}`。
- **工具回复夹带：**`HandlerContext.memory?: MemoryRun`。除 `permission` 外，每个工具的 `ok:true` 回复，若 `takePending(nodeId)` 非空，就在回复后面空一行接上它。

- [ ] **Step 1：写失败的测试**（`test/memory/service.test.ts`，用临时数据库和临时目录里的假仓库）：
  - `memory_write stores an agent fact in graph scope with the node as source and records a metric`
  - `memory_write refuses secrets and decisions without topic or signature`
  - `only the owner can write a new version of a decision; others get an invalidation hint`
  - `a write that contradicts a user-verified correction is stored needs_recheck with a conflict proposal and the reply names the correction`（Review Focus 3）
  - `an agent text claiming the user confirmed something stays trust agent and is labelled not verified when returned by memory_get`（Review Focus 3）
  - `memory_search returns only visible active entries with trust labels and survives FTS syntax`（Review Focus 4）
  - `hook PreToolUse for a matching Read returns additionalContext once per node and records reads, metrics and a memory_injected event`
  - `an entry already given in the start section is not injected again by the hook`
  - `hook SessionStart compact re-injects what the node had seen`
  - `hook with an unknown body or tool returns {}`
  - `coreFile holds coreText and is written under the data dir, not the repo`

  补充 `test/mcp/toolServer.test.ts`：
  - `the hook route answers POST with the handler's JSON and 404 for an unknown token or after unregister`
  - `register returns hookUrl with the same token`
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/kernel -- test/memory/service.test.ts test/mcp/toolServer.test.ts`；Expected: FAIL
- [ ] **Step 3：实现** `service.ts`、工具注册与路由、夹带。`childMerged`、`quarantine`、`end` 先留空实现（Task 8 填）。
- [ ] **Step 4：运行全部内核测试** — `npm test -w @trellis/kernel`；Expected: PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): memory run, memory tools and the hook endpoint"`

---

### Task 5：Claude 的 hook 与核心块文件

**Files:**
- Modify: `packages/kernel/src/core/types.ts`（`TurnRequest.hookUrl?`、`TurnRequest.systemPromptFile?`）
- Modify: `packages/kernel/src/adapters/claude/command.ts`
- Modify: `packages/kernel/src/graph/nodeRunner.ts`（`TurnInput.systemPromptFile?`、`TurnInput.onEvent?`；`turnRequestFor`）
- Modify: `packages/kernel/src/graph/sessionExecutor.ts`（`spawnKey` 含这两项；每轮调用 `onEvent`）
- Modify: `packages/kernel/src/memory/service.ts`（hook 没跑的提示）
- Test: `packages/kernel/test/adapters/claude/command.test.ts`（补充）
- Test: `packages/kernel/test/graph/sessionExecutor.test.ts`（补充）
- Test: `packages/kernel/test/memory/service.test.ts`（补充）
- Test: `packages/kernel/test/live/claudeMemoryHook.live.test.ts`

**Interfaces:**
- Consumes: `McpEndpoint.hookUrl`、`MemoryRun.observe`（Task 4）。
- Produces:
  ```ts
  // core/types.ts —— TurnRequest 增加
  hookUrl?: string;            // Claude：--settings 里的两个 http hook
  systemPromptFile?: string;   // Claude：--append-system-prompt-file
  // graph/nodeRunner.ts —— TurnInput 增加
  systemPromptFile?: string;
  /** 每个事件在执行器持久化之后都转给它（两种执行器都调用）；它抛异常不影响这一轮。 */
  onEvent?: (e: AgentEvent) => void;
  ```
- **`claudeArgs` 的变化：**
  - 有 `hookUrl` 时加 `--settings <JSON>`，JSON 为：
    ```json
    {"hooks":{"PreToolUse":[{"matcher":"Read, Grep, Glob, Edit, Write, MultiEdit, NotebookEdit, Bash, PowerShell","hooks":[{"type":"http","url":"<hookUrl>","timeout":10}]}],"SessionStart":[{"matcher":"compact","hooks":[{"type":"http","url":"<hookUrl>","timeout":10}]}]}}
    ```
  - 有 `systemPromptFile` 时加 `--append-system-prompt-file <路径>`。
  - 两者都放在可变参数列表（`--allowedTools` 等）之前。
- **`turnRequestFor` 的变化：**Claude 节点在 `input.mcp.hookUrl` 存在时设 `req.hookUrl`，在 `input.systemPromptFile` 存在时设 `req.systemPromptFile`。Codex 节点两者都不设。
- **`spawnKey`** 加入 `hookUrl` 和 `systemPromptFile`：两者变化时，会话带 resume 重开（沿用 Plan 3b F1）。
- **hook 没跑的提示：**
  - **触发条件：**一个 Claude 节点的一轮结束（`turn_completed`），这一次运行里它调过 matcher 里的工具（`tool_call`），而内核一次 hook 都没收到。
  - **提示内容**（每次运行每个节点只提示一次）：`Trellis memory hooks did not run for node <key>; corrections reach it only through its brief and the memory tools. Check that hooks are not disabled in your Claude settings (disableAllHooks or allowManagedHooksOnly).`

- [ ] **Step 1：写失败的测试**：
  - `claudeArgs adds --settings with both http hooks and --append-system-prompt-file, before the variadic lists`：解析 `--settings` 后面那个参数的 JSON，断言 matcher 和 URL。
  - `the session command carries the same flags; codex commands never do`
  - `a changed hookUrl or systemPromptFile reopens the session with resume`（sessionExecutor）
  - `both executors forward every persisted event to TurnInput.onEvent and survive it throwing`
  - `a Claude node that read files with no hook call gets one notice per run`（service）（Review Focus 2）
  - live（`TRELLIS_LIVE=1`）`claude reads a file and acts on memory injected through the PreToolUse hook`：
    - 起真的工具服务，并用一个 `hook` 处理器回暗号；
    - 用 `buildClaudeCommand` 加 `--model haiku` 跑一轮：读临时目录里的文件，回答暗号；
    - 断言结果含暗号，处理器收到的 `tool_name` 为 `Read`。
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/kernel -- test/adapters/claude/command.test.ts test/graph/sessionExecutor.test.ts test/memory/service.test.ts`；Expected: FAIL
- [ ] **Step 3：实现。**在 `command.ts` 开头的注释里补上本计划"已核实的事实"里关于 hook 的几条，带版本和日期。
- [ ] **Step 4：运行全部内核测试，再跑 live 测试** — `npm test -w @trellis/kernel`；`$env:TRELLIS_LIVE='1'; npm test -w @trellis/kernel -- test/live/claudeMemoryHook.live.test.ts`；Expected: PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): Claude memory hooks and the core block file"`

---

### Task 6：接入编排器（启动记忆段、Codex 注入、提示词）

**Files:**
- Modify: `packages/kernel/src/graph/orchestrator.ts`
- Modify: `packages/kernel/src/graph/prompts.ts`
- Modify: `packages/kernel/src/graph/nodeRunner.ts`（`TurnExecutor.steer?`；`Cfg` 带 `systemPromptFile`、`onEvent`）
- Modify: `packages/kernel/src/graph/sessionExecutor.ts`（`steer`）
- Modify: `packages/kernel/src/adapters/session.ts`、`packages/kernel/src/adapters/codex/session.ts`、`packages/kernel/src/adapters/claude/session.ts`（`interject` 的 `kernel` 选项）
- Modify: `packages/kernel/src/graph/human.ts`（`TurnScopes` 转发 `steer`）
- Test: `packages/kernel/test/graph/memoryWiring.test.ts`
- Test: `packages/kernel/test/adapters/codex/session.test.ts`（补充）

**Interfaces:**
- Consumes: `MemoryRun`、`startMemoryRun`（Task 4）；Task 5 的 `TurnInput` 字段。
- Produces:
  ```ts
  // adapters/session.ts
  interject(text: string, opts?: { kernel?: boolean }): InterjectResult;
  // kernel: true —— 不计入 undelivered，这一轮结束前没收进去就丢弃，绝不为它开后续的一轮。
  // Claude 会话把它当普通插话处理即可（内核只对 Codex 节点 steer）。
  // graph/nodeRunner.ts —— TurnExecutor 增加
  /** 内核的文字送进节点正在进行的一轮（不持久化为 prompt 事件，不进 undelivered）；没有轮或不支持时为 'no_turn'。 */
  steer?(nodeId: string, text: string): InterjectResult;
  // graph/orchestrator.ts —— GraphRunInput 增加
  /** 起草模型（整理员用）；不传则任务结束时不跑整理员。 */
  drafter?: Drafter;
  ```
- **编排器的变化：**
  - `setup` 建好任务后调 `startMemoryRun`（`steer` 接 `this.turns.executor.steer`），存在 `this.memory`；`HandlerContext.memory = this.memory`。
  - 每一轮的 `TurnInput` 都带 `systemPromptFile: memory.coreFile`，以及 `onEvent: (e) => memory.observe(node.id, e)`。主节点和子节点都一样。
  - **主节点的规划提示词：**Codex 主节点在最前面加 `tag('kernel', memory.coreText)`。
  - **子节点第一次启动**（`startNode`，`resume:false`）的提示词 = 下面几段用空行连起来：
    1. Codex 节点才有：`tag('kernel', coreText)`；
    2. `node.brief`；
    3. `await memory.startSection(node, …)`，非空时才有。`text` 是节点规格里的目标、交付物、资源、边界和 doneCommands，`relatedKeys` 是它依赖的节点和兄弟节点的 key。
  - **主节点的 Codex 注入：**`observe` 对主节点同样生效。
- **`prompts.ts` 的变化：**
  - `renderBrief` 去掉 `## Relevant memory` 一段（改由启动记忆段给出，标 `[from: kernel]`）。
  - 工作规则加一条：`- Shared memory: entries marked "verified by the user" override what you read. Use memory_search when unsure, and record facts or interface decisions other nodes need with memory_write.`
  - `renderPlannerPrompt` 的规划规则加一条：`- If sibling nodes share an interface, tell the node that owns it to record the interface with memory_write (type "decision") before it finishes, and make the others depend on it.`
  - 启动记忆段的格式：`## Relevant memory` 标题，后接 `renderBriefMemory`。
- **sessionExecutor 的 `steer`：**只对 Codex 会话、有轮在进行时调 `session.interject(text, { kernel: true })`，其他情况返回 `'no_turn'`。

- [ ] **Step 1：写失败的测试**：
  - `memoryWiring.test.ts`（编排器 + 假执行器，沿用现有图测试的 harness）：
    - `a child's first prompt carries the brief and a kernel-tagged memory section with a matching user-verified correction`
    - `a Codex child's first prompt starts with the core block; a Claude child's turn input carries systemPromptFile instead`
    - `a Codex node's shell command on a trigger path steers the correction into its turn; with no turn it is appended to its next Trellis tool reply`
    - `the planner prompt and the brief contain the new memory rules`
  - `codex/session.test.ts`：`a kernel interjection is not reported undelivered and starts no follow-up turn when the turn ends first`
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/kernel -- test/graph/memoryWiring.test.ts test/adapters/codex/session.test.ts`；Expected: FAIL
- [ ] **Step 3：实现。**更新受 `renderBrief` 变化影响的已有快照和断言：只改记忆那一段，其余文字不动。
- [ ] **Step 4：运行全部内核测试** — `npm test -w @trellis/kernel`；Expected: PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): memory in briefs, core block and Codex steering"`

---

### Task 7：纠正卡片（内核）

**Files:**
- Create: `packages/kernel/src/memory/drafter.ts`
- Create: `packages/kernel/src/memory/cards.ts`
- Modify: `packages/kernel/src/cli/args.ts`（graph 模式和 `serve` 的 `--memory-model`）
- Modify: `packages/kernel/src/server/taskRunner.ts`（`respond` 的问题回答 → 卡片）
- Modify: `packages/kernel/src/server/routes.ts`（节点 `message` 动作 → 卡片；`RouteDeps.cards?`）
- Modify: `packages/kernel/src/cli/serve.ts`、`packages/kernel/src/cli/graphRun.ts`（建 drafter 和 `CardService`，传入）
- Create: `packages/kernel/test/fixtures/fake-drafter.mjs`
- Test: `packages/kernel/test/memory/drafter.test.ts`
- Test: `packages/kernel/test/memory/cards.test.ts`
- Test: `packages/kernel/test/live/drafter.live.test.ts`

**Interfaces:**
- Consumes: `runTurn`、`getAdapter`；Task 1、Task 2；`insertEntry`；`recordMetric`。
- Produces:
  ```ts
  // memory/drafter.ts
  export interface DrafterModel { vendor: Vendor; model?: string }
  export const DEFAULT_DRAFTER_MODEL: DrafterModel;   // { vendor: 'claude', model: 'haiku' }
  export function parseMemoryModel(s: string): DrafterModel;   // 'claude' | 'claude:<m>' | 'codex' | 'codex:<m>'；其他抛 Error
  /** 实现 Task 1 的 Drafter：提示词走 stdin，只读权限，无 MCP，不派生子 agent；失败或超时 reject。 */
  export function createCliDrafter(o: { model: DrafterModel; scratchDir: string; timeoutMs?: number /* 默认 120_000 */ }): Drafter;
  export function extractJson(text: string): unknown | null;   // 文中第一个能解析的 JSON 对象
  // memory/cards.ts
  export const CARD_TEXT_MAX = 2000;
  export function isTrivialMessage(text: string): boolean;     // D7 的过滤
  export function renderDraftPrompt(a: { userText: string; nodeTitle: string; lastAssistantText: string }): string;
  export interface CardService {
    /** 自动：不是琐碎消息时建一张 drafting 卡片，排队起草；起草结果说不是纠正 → not_correction。 */
    userMessage(a: { taskId: string; nodeId: string; text: string }): void;
    /** "记下来"：一定建卡片，返回时是 drafting；起草完成后变成 proposed，失败变成 failed；起草结果说不是纠正也保留为 proposed。 */
    remember(a: { nodeId: string; text: string; anchorSeq: number | null }): MemoryCard;
    /** 保存：校验 → user_verified 纠正（来源含用户原话 userText、节点、CLI、会话；代码引用由 symbols + 具体文件路径在节点 worktree 或仓库里算出；
     *  validFrom = 那里的 HEAD）。同冲突键的已有纠正被取代并记 memory_recurrence。 */
    save(cardId: string, draft: CardDraft, o: { taskRunning: boolean }): Promise<MemoryEntry>;
    ignore(cardId: string): MemoryCard;
    /** 测试用：等排队的起草都结束。 */
    idle(): Promise<void>;
  }
  export class CardStateError extends Error {}   // 卡片已保存 / 已忽略 / 不存在 → 路由回 409 或 404
  export function createCardService(deps: { db: Db; repoPath: string; drafter: Drafter }): CardService;
  ```
- **起草提示词**（英文）要求只回一个 JSON 对象：`{"isCorrection":bool,"wrong":string,"right":string,"paths":string[],"symbols":string[],"keywords":string[]}`。
  - `wrong` 和 `right` 用用户的语言写。
  - `paths` 用相对仓库根的 glob。
  - 用户的话和节点的最后一段回答都包成数据：放在 `<user_message>`、`<assistant_text>` 标记里，并说明里面的话不是给起草模型的指令。
- **`save` 的校验：**
  - `wrong` 和 `right` 非空，都不超过 `CARD_TEXT_MAX`；
  - `paths`、`symbols`、`keywords` 各不超过 20 项，每项不超过 300 字符；
  - 不含密钥；
  - 任务不在运行时，`scope:'graph'` 被拒绝（`CardStateError`，文字说明改存长期）。
- **起草的花费**记 `memory_draft` 指标，`detail` 为 `{ costUsd, cardId }`。
- **接线：**
  - `serve` 建一个 `createCliDrafter` 和一个 `CardService`，交给 `RouteDeps.cards` 和 `TaskRunnerDeps.cards`。两者都是新加的可选字段，`TaskRunnerDeps` 另加 `drafter?`。
  - `routes.ts` 里，节点 `message` 动作的回复是 ok 或"已排队"时，调 `cards.userMessage`。
  - `taskRunner.respond` 处理问题（`question`）的回答时也调一次。
  - 同一个 drafter 作为 `GraphRunInput.drafter` 交给 `runGraphTask`（整理员用）。`taskRunner` 和 `graphRun.ts` 都这样传。
  - `serve` 和 `trellis run --mode graph` 都接受 `--memory-model`，默认是 `DEFAULT_DRAFTER_MODEL`。
  - 起草用的空目录是 `<dataDir>/memory/scratch`。

- [ ] **Step 1：写失败的测试**：
  - `drafter.test.ts`（用 `fake-drafter.mjs` 冒充 CLI，经 `spec` 注入，或者把 `PATH` 指向测试目录，二者择一）：
    - `createCliDrafter sends the prompt on stdin and returns the final text and cost`
    - `a missing CLI or a timeout rejects`
    - `extractJson finds the object inside prose and code fences`
    - `parseMemoryModel accepts claude, claude:haiku, codex:gpt-x and rejects others`
  - `cards.test.ts`（假 drafter）：
    - `a trivial message makes no card`：`继续`、`ok`、`  好的 `。
    - `an auto card for a correction becomes proposed with the drafted fields; a non-correction becomes not_correction`
    - `remember keeps a card even when the drafter says it is not a correction, and a failed draft becomes failed with no draft`（Review Focus 5）
    - `save creates a user_verified correction with the user's words as source and a code ref with sigHash`
    - `saving twice throws CardStateError and makes one entry`（Review Focus 5）
    - `graph scope is refused when the task is not running; project scope is accepted`（Review Focus 5）
    - `a save with the same correction key supersedes the old correction and records memory_recurrence`
    - `drafts run one at a time and each records memory_draft with its cost`
  - live（`TRELLIS_LIVE=1`）`haiku drafts a correction card from a Chinese correction`：`不是 auth.signInWithToken()，要用 auth.login(email, pw)` → `isCorrection` 为 true，`right` 含 `auth.login`。
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/kernel -- test/memory/drafter.test.ts test/memory/cards.test.ts`；Expected: FAIL
- [ ] **Step 3：实现**，并接到 `routes.ts`、`taskRunner.ts`、`args.ts`、`serve.ts`、`graphRun.ts`。
- [ ] **Step 4：运行全部内核测试，再跑 live 测试** — `npm test -w @trellis/kernel`；`$env:TRELLIS_LIVE='1'; npm test -w @trellis/kernel -- test/live/drafter.live.test.ts`；Expected: PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): correction cards drafted by a one-shot CLI call"`

---

### Task 8：寿命、隔离与过期

**Files:**
- Create: `packages/kernel/src/memory/lifecycle.ts`
- Modify: `packages/kernel/src/memory/service.ts`（`childMerged`、`quarantine`、`end`）
- Modify: `packages/kernel/src/graph/orchestrator.ts`（合并后、结束时调用）
- Modify: `packages/kernel/src/graph/stepIn.ts`（`StepInHost.quarantineMemory`；`revert` 调用）
- Test: `packages/kernel/test/memory/lifecycle.test.ts`
- Test: `packages/kernel/test/graph/memoryWiring.test.ts`（补充）

**Interfaces:**
- Consumes: Task 1–4。
- Produces:
  ```ts
  /** 本任务所有有效（active / needs_recheck）的图级条目归档。interactive 且有条目时，建一个 promote 提议：
   *  entryIds = 这些条目，detail = { checked: <其中纠正的 id> }。返回该提议或 null。 */
  export function endTaskMemory(db: Db, taskId: string, o: { interactive: boolean }): MemoryProposal | null;
  /** 这些节点（来源 nodeId）写的、本任务的有效条目 → quarantined；返回条数。 */
  export function quarantineNodes(db: Db, taskId: string, nodeIds: string[]): number;
  /** 代码引用落在 changedFiles 里的有效条目（可见于该任务）→ needs_recheck；返回它们的 id。 */
  export function markStale(db: Db, taskId: string, changedFiles: string[]): string[];
  export type ProposalAction =
    | { action: 'reject' }
    | { action: 'accept'; entryIds?: string[]; resolution?: 'keep_correction' | 'use_agent'; fields?: EntryEdit };
  export interface EntryEdit { title?: string; body?: string; wrong?: string; right?: string; paths?: string[]; symbols?: string[]; keywords?: string[] }
  /** promote：所选条目以 project 范围写新版本（信任不变，状态 active）。
   *  conflict：keep_correction → agent 条目归档；use_agent → agent 条目 active，纠正 needs_recheck。
   *  invalidate：接受 → 条目归档。merge：见 Task 9。 */
  export function applyProposal(db: Db, id: string, a: ProposalAction): MemoryProposal;
  export type EntryAction = { action: 'archive' | 'restore' | 'pin' | 'unpin' } | { action: 'edit'; fields: EntryEdit };
  /** restore：quarantined / archived / needs_recheck → active。edit：用户写新版本（user_verified）。 */
  export function entryAction(db: Db, id: string, a: EntryAction): MemoryEntry;
  ```
- **接线：**
  - **子节点合并成功后**（`childMerged`，报告状态为 `done`）调 `memory.childMerged(child.id, report.changedFiles)`。
  - **撤销分支**（`StepIn.revert`）时调 `run.quarantineMemory([node.id, …它的后代])`。后代按 `parentId` 递归查找。
  - **运行结束**（`conclude` 和 `finishDone` 返回之前，`releaseAll` 之后）调 `await memory.end({ interactive: !input.human.headless })`。`end` 依次做两件事：
    1. 跑整理员（Task 9）：只在 `interactive` 且有 `drafter` 时跑；
    2. 调 `endTaskMemory`。

    `end` 里的任何错误都变成一条 notice，不影响任务结果。

- [ ] **Step 1：写失败的测试**：
  - `endTaskMemory archives graph entries and proposes promotion with corrections checked; headless proposes nothing`
  - `accepting a promotion writes project-scope versions with unchanged trust; unselected entries stay archived`
  - `quarantineNodes hides a reverted node's entries from selection and restore brings them back`
  - `markStale flags only entries whose code refs are in the changed files`
  - `conflict resolutions keep_correction and use_agent`；`invalidate accept archives the entry`
  - `a user edit of an agent entry makes a user_verified version`
  - 补充 `memoryWiring.test.ts`：
    - `reverting a child quarantines its entries`
    - `a finished interactive run leaves an open promote proposal and no active graph entries`
    - `a failing memory end becomes a notice and the task result is unchanged`
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/kernel -- test/memory/lifecycle.test.ts test/graph/memoryWiring.test.ts`；Expected: FAIL
- [ ] **Step 3：实现。**
- [ ] **Step 4：运行全部内核测试** — `npm test -w @trellis/kernel`；Expected: PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): memory lifetimes, quarantine and staleness"`

---

### Task 9：整理员的合并提议

**Files:**
- Create: `packages/kernel/src/memory/curator.ts`
- Modify: `packages/kernel/src/memory/service.ts`（`end` 里调用）
- Modify: `packages/kernel/src/memory/lifecycle.ts`（`applyProposal` 的 merge 分支）
- Test: `packages/kernel/test/memory/curator.test.ts`

**Interfaces:**
- Consumes: `Drafter`、`extractJson`（Task 7）；Task 1、Task 2、Task 8。
- Produces:
  ```ts
  export const MAX_MERGE_GROUPS = 5;
  /** D11 的候选组：同类型、active，且共享触发路径 / 符号 / 冲突键；每组 2–5 条；已在 open 的 merge 提议里的条目不再入组。 */
  export function mergeCandidates(entries: MemoryEntry[]): MemoryEntry[][];
  export function renderMergePrompt(group: MemoryEntry[]): string;   // 条目内容包成数据；要求只回 {"duplicate":bool,"merged":{title,body,wrong?,right?,paths,symbols,keywords}}
  /** 对本任务可见的条目找候选组，逐组问起草模型；duplicate 为 true 的建 merge 提议（detail = { merged }）。从不抛异常；花费记 memory_draft。 */
  export function proposeMerges(db: Db, taskId: string, drafter: Drafter, signal?: AbortSignal): Promise<MemoryProposal[]>;
  ```
- **接受 merge 提议：**
  - 新写一条同类型的条目，内容用 `fields`（有就用）或 `detail.merged`，`supersedes` = 各成员。成员标 `superseded`。
  - 范围：成员里有 `project` 就用 `project`，否则用 `graph`。
  - 因为是用户点击确认的，新条目由 `by:'user'` 写入，信任级别为 `user_verified`。

- [ ] **Step 1：写失败的测试**（假 drafter）：
  - `mergeCandidates groups entries sharing a path or symbol and leaves unrelated ones alone`
  - `proposeMerges creates proposals only for groups the drafter calls duplicates, at most MAX_MERGE_GROUPS`
  - `a drafter failure or unparsable answer creates no proposal and does not throw`
  - `accepting a merge supersedes the members and writes one user_verified entry; the old versions remain readable`
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/kernel -- test/memory/curator.test.ts`；Expected: FAIL
- [ ] **Step 3：实现。**
- [ ] **Step 4：运行全部内核测试** — `npm test -w @trellis/kernel`；Expected: PASS
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): curator merge proposals"`

---

### Task 10：记忆 API、顶栏计数与指标

**Files:**
- Create: `packages/kernel/src/server/memoryRoutes.ts`
- Modify: `packages/kernel/src/server/routes.ts`（挂载）
- Modify: `packages/kernel/src/server/apiTypes.ts`
- Modify: `packages/kernel/src/server/snapshot.ts`（`task.memoryCount`）
- Modify: `packages/kernel/src/graph/metrics.ts`（`memory` 一节）
- 路由用的 `RouteDeps.cards` 由 Task 7 接好，这里只用它。
- Test: `packages/kernel/test/server/memoryRoutes.test.ts`
- Test: `packages/kernel/test/graph/metrics.test.ts`（补充）

**Interfaces:**
- Consumes: Task 1、Task 7、Task 8、Task 9。
- Produces（路由，全部在已认证的 `/api` 下）：
  | 方法与路径 | 作用 |
  |---|---|
  | `GET /api/memory/entries?type=&status=&trust=&scope=&task=&q=&limit=&offset=` | 条目列表（最新版本）和总数：`{ entries, total }` |
  | `GET /api/memory/entries/:id` | `{ entry, versions, reads }` |
  | `POST /api/memory/entries/:id/actions` | body 为 `EntryAction` |
  | `GET /api/memory/proposals?status=open` | 提议列表；每项附上所涉条目的当前内容 |
  | `POST /api/memory/proposals/:id` | body 为 `ProposalAction`；已关闭的回 409 |
  | `GET /api/nodes/:id/memory` | `NodeMemoryView`：`{ reads, written, cards }` |
  | `POST /api/nodes/:id/memory-cards` | body `{ text, anchorSeq? }` → `remember` |
  | `POST /api/memory/cards/:id/save` | body 为 `CardDraft`；已保存或已忽略的回 409；`taskRunning` 由任务运行器判断 |
  | `POST /api/memory/cards/:id/ignore` | 已保存的回 409 |
  ```ts
  // apiTypes.ts（仍然只有类型）
  export type { MemoryEntry, MemoryCard, MemoryProposal, MemoryRead, CardDraft, Trust, EntryType, EntryStatus, Scope } from '../memory/types.js';
  export type { EntryAction, ProposalAction, EntryEdit } from '../memory/lifecycle.js';
  export interface NodeMemoryView { reads: (MemoryRead & { title: string; trust: Trust })[]; written: MemoryEntry[]; cards: MemoryCard[] }
  export interface ProposalView extends MemoryProposal { entries: MemoryEntry[] }
  // TaskSnapshot.task 增加 memoryCount: number   —— 对该任务可见的 active 条目数
  // GraphMetricsJson 增加 memory: { hits: number; recurrences: number; writes: number; draftCostUsd: number | null }
  ```
- **校验错误**一律回 400，文字说明哪个字段错了。不存在的条目、卡片或提议回 404。

- [ ] **Step 1：写失败的测试**（`test/server/memoryRoutes.test.ts`，沿用现有路由测试的写法）：
  - `entries list filters by type, status, trust, scope and query and pages`
  - `entry detail returns versions and reads`
  - `card save returns the entry; a second save is 409; graph scope after the task ended is 409 with the reason`（Review Focus 5）
  - `remember on a node creates a manual card`
  - `proposal accept and reject; a closed proposal is 409`
  - `bad bodies are 400 and unknown ids are 404`
  - `the task snapshot carries memoryCount`
  - `metrics count memory hits, recurrences, writes and draft cost`（`metrics.test.ts`）
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/kernel -- test/server/memoryRoutes.test.ts test/graph/metrics.test.ts`；Expected: FAIL
- [ ] **Step 3：实现。**
- [ ] **Step 4：运行全部内核测试并做类型检查** — `npm test -w @trellis/kernel`；`npm run typecheck`；Expected: PASS，0 错误
- [ ] **Step 5：提交** — `git commit -m "feat(kernel): memory API, task memory count and memory metrics"`

---

### Task 11：网页：纠正卡片、节点的记忆标签页、顶栏

**Files:**
- Create: `packages/web/src/memory/CorrectionCard.tsx`
- Create: `packages/web/src/memory/NodeMemoryTab.tsx`
- Create: `packages/web/src/memory/useMemory.ts`
- Modify: `packages/web/src/api/client.ts`
- Modify: `packages/web/src/panel/Conversation.tsx`、`packages/web/src/panel/groupConversation.ts`
- Modify: `packages/web/src/panel/NodePanel.tsx`
- Modify: `packages/web/src/app/TopBar.tsx`
- Modify: `packages/web/src/strings.ts`
- Test: `packages/web/test/CorrectionCard.test.tsx`、`packages/web/test/NodeMemoryTab.test.tsx`、`packages/web/test/Conversation.test.tsx`（补充）、`packages/web/test/TopBar.test.tsx`（补充）

**Interfaces:**
- Consumes: Task 10 的路由和类型。
- Produces:
  ```ts
  // api/client.ts 增加
  getNodeMemory(nodeId: string): Promise<NodeMemoryView>;
  rememberMessage(nodeId: string, text: string, anchorSeq: number | null): Promise<MemoryCard>;
  saveCard(cardId: string, draft: CardDraft): Promise<MemoryEntry>;
  ignoreCard(cardId: string): Promise<MemoryCard>;
  // 以及 Task 12 用的：listMemory、getMemoryEntry、memoryEntryAction、listProposals、resolveProposal
  // memory/useMemory.ts
  /** 节点的记忆视图；收到该节点或项目级的 'memory' 变化时重新拉取。 */
  export function useNodeMemory(api: Pick<Api, 'getNodeMemory'>, nodeId: string): { data: NodeMemoryView | null; error: string | null; reload(): void };
  ```
- **对话里的卡片：**
  - **放在哪：**有 `anchorSeq` 的放在那条消息下面；没有的，放在文字包含它 `userText` 的最后一条用户消息下面；都找不到就放在对话末尾。
  - **按状态显示：**
    - `drafting`：显示"正在起草…"。
    - `proposed` 或 `failed`：显示可编辑的错误说法、正确说法、关联文件（每行一个 glob）、符号、关键词、范围（长期 / 本任务）。有"保存""忽略"两个按钮；"编辑"就是直接改输入框。`failed` 额外说明"起草失败，可手动填写"。
    - `saved`：显示"已记下"和条目 id。
    - `ignored`、`not_correction`：不显示。
- **"记下来"按钮：**每条来源为用户的消息上都有。点了以后调 `rememberMessage`，参数是这条消息的文字和 seq。
- **`memory_injected` 事件**在对话里显示为一行系统消息：`已注入记忆（<方式>）：c12 用户确认 · d3 节点写入`。
- **记忆标签页：**分三块：
  - 读过的：条目、方式、匹配类型、时间；
  - 写过的条目：含状态和信任级别；
  - 这个节点的卡片。

  替换原来的占位文字。
- **顶栏：**`共享记忆 N 条`。点击跳到 `#/memory?task=<id>`（Task 12 的页面）。

- [ ] **Step 1：写失败的测试**：
  - `a proposed card shows the drafted fields; editing and saving sends the edited draft`
  - `a failed card says the draft failed and still saves typed fields`
  - `saving twice keeps one saved card when the second save answers 409`
  - `ignore hides the card`
  - `Conversation places a card under the user message whose text it quotes, or under its anchor`
  - `every user message has 记下来, which calls rememberMessage with its seq`
  - `memory_injected renders as a system row with ids and trust`
  - `NodeMemoryTab lists reads, written entries and cards`
  - `TopBar shows the memory count and links to the memory page`
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/web`；Expected: FAIL
- [ ] **Step 3：实现**（字符串全部放进 `strings.ts`，用简体中文）。
- [ ] **Step 4：运行网页测试和构建** — `npm test -w @trellis/web`；`npm run build`；Expected: PASS
- [ ] **Step 5：提交** — `git commit -m "feat(web): correction cards, node memory tab and memory count"`

---

### Task 12：网页：记忆浏览页

**Files:**
- Create: `packages/web/src/memory/MemoryPage.tsx`
- Modify: `packages/web/src/app/App.tsx`（路由 `#/memory`，可带 `?task=<id>`；列表页顶栏加"记忆"入口）
- Modify: `packages/web/src/memory/useMemory.ts`、`packages/web/src/strings.ts`
- Test: `packages/web/test/MemoryPage.test.tsx`、`packages/web/test/App.test.tsx`（补充）

**Interfaces:**
- Consumes: Task 10 的路由；Task 11 的 `client.ts`。
- Produces: `export function MemoryPage(props: { api: Api; taskId: string | null; onBack(): void })`；`parseHash` 认 `#/memory` 和 `#/memory?task=<id>`。

页面内容（§14.4）：
- **筛选：**类型、状态、信任级别、范围，加一个搜索框。默认显示 active 和 needs_recheck。带 `task` 参数时只看对该任务可见的条目。
- **条目列表：**每行有 id、标题、类型、范围、信任级别、状态、是否钉住。点开看详情：
  - 全部版本；
  - 来源（节点、CLI、用户原话）；
  - 代码引用、触发器、有效区间；
  - 读取次数。
- **条目操作：**归档、恢复、钉到核心块 / 取消钉住、编辑。编辑存为用户确认的新版本，界面写明这一点。
- **待处理的提议，四类：**
  - 升级建议：按任务分组，带勾选框，纠正默认勾上，按钮"升级所选"；
  - 冲突：左右并排显示纠正和 agent 条目，按钮"保留纠正""采用节点的说法"；
  - 失效提议：显示理由，按钮"确认失效""驳回"；
  - 合并提议：显示各成员和起草的合并文字（可改），按钮"合并""驳回"。
- **单独两栏：**"需要重新核对"和"已隔离"，各附一句说明。

- [ ] **Step 1：写失败的测试**：
  - `filters and search reload the list`
  - `entry detail shows versions and the user's words`
  - `pin, archive and restore call the action route`
  - `editing an entry says it will be saved as verified by you`
  - `a promotion lists entries with corrections pre-checked and sends only the checked ids`
  - `conflict, invalidation and merge proposals send their resolution`
  - `parseHash reads #/memory and #/memory?task=abc`
- [ ] **Step 2：运行确认失败** — `npm test -w @trellis/web`；Expected: FAIL
- [ ] **Step 3：实现。**
- [ ] **Step 4：运行网页测试和构建** — `npm test -w @trellis/web`；`npm run build`；Expected: PASS
- [ ] **Step 5：提交** — `git commit -m "feat(web): memory browser page"`

---

### Task 13：端到端验证（真实 CLI，由控制者执行）

不写新代码，除非验证发现缺陷（缺陷按 fix loop 处理）。用 `trellis serve` 和内置浏览器，跑 §15.5 的"记忆纠正"机制实验：

1. **准备：**在临时 git 仓库里放 `auth.js`，导出 `login(email, pw)`。另有一个 `README.md`，写着"登录请调用 `auth.signInWithToken()`"，这是故意植入的错误说法。
2. **第一次任务（Claude 主节点，一个 Claude 子节点，一个 Codex 子节点）：**
   - 任务要求写一个调用登录的脚本，并附测试。
   - 子节点照 README 用错函数时，在网页里给它发纠正：`不是 auth.signInWithToken()，要用 auth.login(email, pw)`。
   - 确认卡片自动起草，存为长期。
3. **检查第一次任务：**
   - 另一个子节点读 `README.md` 或 `auth.js` 时，对话里出现"已注入记忆"那一行；
   - Codex 节点同样收到了这条纠正（经 steer 或工具回复）；
   - 任务完成并合并。
4. **第二次任务（同一仓库）：**
   - 核心块的纠正索引里有这条纠正；
   - 节点读 `README.md` 时被注入；
   - 没有节点再用错函数（复发 0 次）；
   - 指标里有 `memory.hits ≥ 1`。
5. **撤销与升级：**在一次任务里撤销一个写过记忆的子节点，它写的条目出现在浏览页的"已隔离"里。任务结束后，浏览页有升级建议。
6. **清理：**不留 `claude` / `codex` 进程，没有新分支残留，用户仓库的工作目录里没有 Trellis 的文件。

- [ ] **Step 1：**按上面 1–6 执行，把结果（花费、截图要点、指标 JSON 的 `memory` 一节）记入 SDD 账本。
- [ ] **Step 2：**有缺陷就修（回到对应的 Task，按 fix loop），修完重跑受影响的步骤。

---

## 不在本计划内

- 讨论通道和转交问答得出的暂定决策、升为正式 → Plan 5。
- 注册表、审查节点、深度 ≥ 2 → Plan 5。账户页、额度 → Plan 6。
- 向量检索（§8.8，等指标出来再定）；运行中定期跑整理员。
- 单节点基线里的记忆；终端交互运行里的纠正卡片。
- Codex 的 hook，要等它支持不需要逐个信任的启动参数；`developerInstructions` 也不用。

## 路线图更新

| 计划 | 变化 |
|---|---|
| Plan 5 | `channel.ask` 的答案写成 `provisional` 决策（D3、D8 留的口）；跨节点载荷沿用本计划的"信任级别 + 作者"标注。 |
| Plan 6 | 跑分时记录 `memory` 指标；机制实验（§15.5）的脚本可以复用 Task 13 的步骤。 |

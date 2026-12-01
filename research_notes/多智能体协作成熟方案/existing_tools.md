# Existing tools that orchestrate multiple AI coding agents/CLIs (Claude Code, Codex CLI, Gemini CLI, ...) — landscape as of 2026-12-01

Scope note: the product being compared is a desktop wrapper around the Claude Code, Codex and Gemini CLIs (headless modes) with a master/sub-agent **graph UI**, a per-node panel (chat, change role/model, pause, rerun on another model, revert branch, view diff), **plan drafted as pending nodes for human approval**, **one git worktree/branch per writing node** with parents merging, children auto-waking parents, **cross-model review** for hallucination flagging, **shared cross-vendor memory**, and a code-based node identity registry.

Star counts, licenses and last-push dates below come from the public GitHub REST API queried on 2026-12-01 (unauthenticated; repos that redirected are listed under their new name). Langfuse, n8n, Dify, Flowise, LangGraph Studio, claude-code-router and task-master counts could not be retrieved (rate limit / decode error).

---

## Q1. Which tools run multiple coding agents in parallel, which support several vendors' CLIs, and how do they do it? (per-tool profiles)

### Takeaway
There is a crowded field (30+ tools) of "parallel agent managers" that put each agent in its own git worktree and support several vendors' CLIs: Emdash, Vibe Kanban, Agor, Nimbalyst, Paradev (ex-Superset), Claude Squad, agent-deck, AionUi, Multica and others. Almost all of them treat agents as **flat, independent sessions** shown as a list, kanban or terminal panes. Only a few model a **parent/child hierarchy**: Agor (session trees on a canvas), Claude Code agent teams (Claude-only), Codex subagents (OpenAI-only), AionUi teams and Warp Oz. None I found drafts the plan as pending graph nodes for human approval.

### Cited Findings

**A. Multi-vendor desktop/web managers (closest to the product)**

- **Agor (preset-io/agor)**
  - What it is: a "live spatial board", a 2D canvas where branches are cards and zones are regions. Sessions form trees with "fork/spawn genealogy". A fork copies context; a spawn starts a subsession with a "fresh context window" — [Agor README](https://raw.githubusercontent.com/preset-io/agor/main/README.md)
  - Vendors: Claude Code, Codex, Gemini CLI, OpenCode, GitHub Copilot and Cursor (beta), described as "interchangeable per session" — [Agor README](https://raw.githubusercontent.com/preset-io/agor/main/README.md)
  - How it wraps agents: it "drives the coding-agent CLIs and SDKs you already run", and the executor spawns agents "via their SDKs". ACP is not mentioned — [Agor README](https://raw.githubusercontent.com/preset-io/agor/main/README.md)
  - Isolation: "Every piece of work is a git branch with its own working directory" under `~/.agor/worktrees/`, with automatic dev-server port assignment — [Agor README](https://raw.githubusercontent.com/preset-io/agor/main/README.md)
  - Self-orchestration: an MCP endpoint lets agents "introspect sessions, branches, and boards, and drive the system themselves" (fork, spawn, schedule). A cron-style Scheduler runs templated prompts, and dropping a branch into a zone fires a templated prompt — [Agor README](https://raw.githubusercontent.com/preset-io/agor/main/README.md)
  - Collaboration: multiplayer cursors, spatial comments, a shared terminal and branch-scoped RBAC — [Agor README](https://raw.githubusercontent.com/preset-io/agor/main/README.md)
  - Platform: Node ≥ 22.12 plus Git; Docker Compose path; **Windows is not mentioned** — [Agor README](https://raw.githubusercontent.com/preset-io/agor/main/README.md)
  - License: **Business Source License 1.1**, "source-available, not open source". It converts to Apache-2.0 on 2029-01-15. The Additional Use Grant **forbids offering Agor's orchestration functionality to third parties as a product or service** — [Agor README](https://raw.githubusercontent.com/preset-io/agor/main/README.md)
  - Maturity: 1,499★, created 2025-10-04, pushed 2026-12-01 — [GitHub](https://github.com/preset-io/agor)

- **Emdash (generalaction/emdash, YC W26)**
  - What it is: a desktop app that keeps "every agent isolated in its own Git worktree and branch". You can review diffs, create PRs, inspect CI and merge from one place. It also supports SSH/SFTP remotes and pulls issues from 10 trackers (Linear, GitHub, Jira, GitLab and others) — [Emdash README](https://raw.githubusercontent.com/generalaction/emdash/main/README.md)
  - Vendors: the README names Claude Code, Codex, Cursor, OpenCode, Amp, Devin, Qwen Code, Droid and Copilot — [Emdash README](https://raw.githubusercontent.com/generalaction/emdash/main/README.md). A secondary comparison claims "25+" agents — [autonomous.ai](https://www.autonomous.ai/en-VN/ourblog/conductor-alternatives). The current README list does **not** name Gemini CLI, although earlier descriptions did — [search summary of emdash repos](https://github.com/generalaction/emdash)
  - Platform: macOS, **Windows (installer and portable)** and Linux — [Emdash README](https://raw.githubusercontent.com/generalaction/emdash/main/README.md)
  - Not described: parent/child orchestration or same-task comparison — [Emdash README](https://raw.githubusercontent.com/generalaction/emdash/main/README.md)
  - License and maturity: Apache-2.0, 6,330★, pushed 2026-12-01 — [GitHub](https://github.com/generalaction/emdash)

- **Vibe Kanban (BloopAI)**
  - What it is: a kanban board where tasks are assigned to coding agents, each running in its own git worktree, with one-click merge. Agents can run "in parallel or in sequence" — [YC listing](https://www.ycombinator.com/companies/vibe-kanban); [repo](https://github.com/BloopAI/vibe-kanban)
  - Vendors: Claude Code, Codex, Gemini CLI, Copilot, Amp, Cursor, OpenCode, Droid, CCR and Qwen Code — [repo](https://github.com/BloopAI/vibe-kanban)
  - Status: **Bloop (the company) announced its shutdown on 2026-04-10**. Vibe Kanban continues "as open source and community maintained", and remote/cloud features were removed after 30 days — [vibekanban.com shutdown post](https://vibekanban.com/blog/shutdown); [Nimbalyst blog](https://nimbalyst.com/blog/vibe-kanban-after-bloop-whats-next/)
  - Maturity: 28,876★, Apache-2.0, still pushed 2026-12-01 — [GitHub](https://github.com/BloopAI/vibe-kanban)

- **Crystal → Nimbalyst (stravu)**
  - Status: Crystal is deprecated; the repo says "Crystal is now Nimbalyst" — [stravu/crystal](https://github.com/stravu/crystal); [nimbalyst.com/crystal](https://nimbalyst.com/crystal)
  - What Nimbalyst does: runs Claude Code and Codex sessions in parallel worktrees, with a kanban board, diff review and task tracking — [Implicator review](https://www.implicator.ai/nimbalyst-claude-code-codex-mac-windows-linux/)
  - Platform: Electron; macOS, **Windows** and Linux, plus an iOS companion — [Implicator review](https://www.implicator.ai/nimbalyst-claude-code-codex-mac-windows-linux/)
  - License: MIT; free for individuals — [Implicator review](https://www.implicator.ai/nimbalyst-claude-code-codex-mac-windows-linux/); [dev.to open-sourcing post](https://dev.to/stravukarl/open-sourcing-nimbalyst-the-visual-workspace-for-building-with-codex-claude-code-and-more-99l)
  - Crystal maturity: 3,128★, MIT, last push 2026-02-26 — [GitHub](https://github.com/stravu/crystal)

- **Paradev (formerly Superset, superset-sh/superset → ParadevAI/Paradev)**
  - What it is: a desktop app with one worktree and branch per task. It works with Claude Code, Codex, OpenCode, Cursor Agent "or another CLI coding agent". Its docs admit that worktrees "do not sandbox processes or prevent merge conflicts" — [Paradev README](https://raw.githubusercontent.com/ParadevAI/Paradev/main/README.md)
  - Funding: an $11.5M seed round led by USV, announced with the rename (2026) — [Magica](https://magica.com/news/paradev-seed-funding-coding-agent-workspace)
  - Platform: macOS, with an experimental Linux AppImage — [OpenAlternative](https://openalternative.co/paradev)
  - Maturity: 17,039★, MIT — [GitHub](https://github.com/ParadevAI/Paradev)

- **Conductor (Melty Labs, YC)**
  - What it is: a Mac app that runs Claude Code and Codex (the landing page also lists Cursor) in "isolated workspaces" — [conductor.build](https://www.conductor.build)
  - Platform: macOS with Apple Silicon; Windows has a waitlist — [Morph](https://www.morphllm.com/conductor-ai-coding)
  - Billing: runs on the user's own Claude/Codex subscriptions or API keys — [Morph](https://www.morphllm.com/conductor-ai-coding)
  - Isolation: per-workspace worktree, branch, terminal and diff review — [The New Stack review](https://thenewstack.io/a-hands-on-review-of-conductor-an-ai-parallel-runner-app/)
  - License: closed source

- **AionUi (iOfficeAI)**
  - What it is: a "cowork" desktop GUI that auto-detects installed CLIs and connects them via **ACP** or an adapter. Backends include Claude Code, Codex, Gemini CLI, Qwen Code and others — [repo](https://github.com/iofficeai/aionui); [Zed ACP editors](https://zed.dev/acp/editor/aionui)
  - Multi-vendor teams: a **leader agent delegates to teammates**, for example a Claude leader with Gemini and Codex teammates. However, "all agents read/write the same folder" — **no worktree isolation** — [repo](https://github.com/iofficeai/aionui); [dev.to](https://dev.to/recca0120/aionui-one-interface-for-12-ai-agents-a-free-open-source-cowork-desktop-app-1mf2)
  - Maturity: 34,611★, Apache-2.0, pushed 2026-11-05 — [GitHub](https://github.com/iOfficeAI/AionUi)

- **Multica (multica-ai)**
  - What it is: "Turn coding agents into real teammates — assign tasks, track progress". It is issue-assignment style, and execution runs on the user's machines via a local daemon. It can be self-hosted or used at multica.ai — [repo](https://github.com/multica-ai/multica)
  - Vendors: Claude Code, Codex, Copilot CLI, OpenCode, Cursor Agent, Kimi, Kiro, Antigravity and others — [repo](https://github.com/multica-ai/multica)
  - Maturity: 58,672★, created 2026-01-13 — [GitHub](https://github.com/multica-ai/multica). One LinkedIn analysis says the top 4 contributors made about 97% of commits — [LinkedIn (single-person analysis)](https://cn.linkedin.com/in/lucycxy)

- **OpenHands Agent Canvas**
  - What it is: an open-source browser "control surface for agentic work" that runs the OpenHands agent or **third-party agents via ACP**: Claude Code, Codex, Gemini CLI, plus Pi and OpenCode on local backends only — [OpenHands docs](https://docs.openhands.dev/openhands/usage/agent-canvas/overview); [ACP agents doc](https://docs.openhands.dev/openhands/usage/agent-canvas/acp-agents)
  - Conversations can be branched. Isolation comes from Docker or cloud sandboxes; no worktrees or sub-agent tree are described — [OpenHands docs](https://docs.openhands.dev/openhands/usage/agent-canvas/overview)
  - OpenHands' own benchmarks claim its harness beats Claude Code and Codex on accuracy or cost with the same models (vendor claim) — [OpenHands blog](https://openhands.dev/blog/use-any-coding-agent-in-openhands-with-acp)
  - Maturity: OpenHands repo 94,691★, MIT — [GitHub](https://github.com/OpenHands/OpenHands)

**B. Terminal / TUI managers (tmux-based)**

- **Claude Squad (smtg-ai)**
  - What it is: a TUI that "manages multiple Claude Code, Codex, Gemini (and other local agents including Aider) in separate workspaces". It uses **tmux** sessions plus **git worktrees** — [README](https://raw.githubusercontent.com/smtg-ai/claude-squad/main/README.md)
  - Per-session controls: attach, pause (`c` commits and pauses), resume, push, and an experimental `--autoyes` — [README](https://raw.githubusercontent.com/smtg-ai/claude-squad/main/README.md)
  - Platform: no OS list; tmux is a prerequisite — [README](https://raw.githubusercontent.com/smtg-ai/claude-squad/main/README.md)
  - Maturity: 8,903★, AGPL-3.0, pushed 2026-11-13 — [GitHub](https://github.com/smtg-ai/claude-squad)

- **agent-deck (asheshgoplani)**
  - What it is: a Go TUI on tmux that "sits above" Claude Code, Codex, Gemini CLI, OpenCode, Aider and Pi — [README](https://raw.githubusercontent.com/asheshgoplani/agent-deck/main/README.md)
  - Features: session **fork** (Claude, OpenCode, Pi, and Codex via `codex fork`) and a phone-controllable "conductor" agent for the fleet — [README](https://raw.githubusercontent.com/asheshgoplani/agent-deck/main/README.md)
  - Integration depth varies by tool: Gemini has resume but no fork — [author's dev.to](https://dev.to/asheshgoplani/how-to-manage-multiple-claude-code-gemini-and-codex-sessions-in-one-terminal-1dci)
  - Platform: Windows requires WSL — [README](https://raw.githubusercontent.com/asheshgoplani/agent-deck/main/README.md)
  - Maturity: 1,342★, MIT — [GitHub](https://github.com/asheshgoplani/agent-deck)

- **Gas Town (Steve Yegge; now gastownhall/gastown)**
  - What it is: a Go plus **tmux** orchestrator for 20–30 parallel agents with role agents (Mayor = top-level coordinator; Polecats, Refinery, Witness, Deacon, Dogs, Crew). It is built on **Beads**, git-backed persistent work state — [Cloud Native Now](https://cloudnativenow.com/features/gas-town-what-kubernetes-for-ai-coding-agents-actually-looks-like/); [Maggie Appleton](https://maggieappleton.com/gastown)
  - Vendors: the docs mention Claude Code, Copilot "and other AI agents"; Codex support is unconfirmed — [pkg.go.dev](https://pkg.go.dev/github.com/steveyegge/gastown)
  - Hosted version: Kilo launched "Gas Town by Kilo" — [SD Times](https://sdtimes.com/softwaredev/gas-town-by-kilo-multi-agent-orchestrator-now-available/)
  - Maturity: gastown 18,958★ MIT; beads 29,286★ MIT — [GitHub](https://github.com/gastownhall/gastown); [GitHub](https://github.com/gastownhall/beads)

**C. Vendor-native multi-agent features (single vendor)**

- **Claude Code agent teams (experimental)**
  - Setup: enabled with `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`. A lead session spawns teammates (separate Claude Code instances). They share a **task list** with pending/in-progress/completed states and dependencies, and talk through file-based **mailboxes** (`~/.claude/teams/{team}/inboxes/{agent}.json`) — [Claude Code docs](https://code.claude.com/docs/en/agent-teams)
  - Per-teammate control: the user can select any teammate to read its transcript and message it directly. Esc interrupts it and `x` stops it — [Claude Code docs](https://code.claude.com/docs/en/agent-teams)
  - Plan approval: a teammate in plan mode sends a plan-approval request to the **lead**. It is auto-approved unless the teammate's mode was changed, and the user is not asked — [Claude Code docs](https://code.claude.com/docs/en/agent-teams)
  - Hooks: `TeammateIdle`, `TaskCreated` and `TaskCompleted` (exit code 2 = block and send feedback) — [Claude Code docs](https://code.claude.com/docs/en/agent-teams)
  - Limits: no nested teams, one team per session, a fixed lead, no resume of in-process teammates. **Teammates are not spawned in `-p`/Agent SDK (headless) sessions** — [Claude Code docs](https://code.claude.com/docs/en/agent-teams)
  - Models: Claude only, chosen per teammate — [Claude Code docs](https://code.claude.com/docs/en/agent-teams)

- **Claude Code subagents in headless streams**: subagent messages carry `parent_tool_use_id` (null for the main thread). With `--forward-subagent-text`, nested subagents at every depth are forwarded so "you can rebuild the full nesting tree" — [Claude Code headless docs](https://code.claude.com/docs/en/headless)

- **Claude Code desktop app**
  - Redesign of 2026-04-14: a session sidebar for many parallel sessions (filter by status, project or environment), auto-archive when the PR merges, a rebuilt diff viewer, side chats, an integrated terminal and editor, and local or cloud sessions — [Claude blog](https://claude.com/blog/claude-code-desktop-redesign)
  - Windows support and git isolation in the desktop app are reported by one secondary source, which another source contradicts — [Morph/Conductor alternatives search](https://www.morphllm.com/conductor-ai-coding)

- **OpenAI Codex app**
  - Launch: macOS app launched February 2026, with built-in per-agent **worktrees** so "several agents work on one repo without conflicts" — [OpenAI](https://openai.com/index/introducing-the-codex-app/)
  - Windows version: released 2026-03-04 with a native Windows sandbox (restricted tokens, ACLs) and works with PowerShell without WSL — [TechRadar](https://www.techradar.com/pro/openai-releases-a-windows-version-of-codex-coding-app); [Engadget](https://www.engadget.com/ai/openai-brings-its-codex-coding-app-to-windows-195345429.html)

- **Codex subagents**: GA on 2026-03-16 and only spawned on explicit request. `/agent` switches between threads — [Codex subagents docs](https://developers.openai.com/codex/subagents); [savedelete](https://savedelete.com/article/openai-codex-subagents-parallel-ai-coding/). A third-party source reports defaults of 6 concurrent threads and nesting depth 1 — [savedelete](https://savedelete.com/article/openai-codex-subagents-parallel-ai-coding/). App-server clients can set multi-agent delegation to disabled, explicit-only or proactive — [Codex changelog](https://developers.openai.com/codex/changelog). One user reports a Windows regression where the V2 `spawn_agent` dropped per-subagent model selection — [OpenAI forum](https://community.openai.com/t/codex-cli-can-no-longer-spawn-subagents-with-specific-models-or-reasoning/1386290)

- **Google Jules**: a cloud async agent. Jules Tools CLI `jules remote new --parallel N` starts up to 5 parallel sessions on the same prompt — [Jules changelog 2025-11-10](https://jules.google/docs/changelog/2025-11-10); [CLI reference](https://jules.google/docs/cli/reference/). The Jules API went public as an early preview (Oct 2025) — [TechCrunch](https://techcrunch.com/2025/10/02/googles-jules-enters-developers-toolchains-as-ai-coding-agent-competition-heats-up). Free plan: 15 tasks/day, 3 concurrent — [TechCrunch](https://techcrunch.com/2025/10/02/googles-jules-enters-developers-toolchains-as-ai-coding-agent-competition-heats-up)

- **Cursor 3 Agents Window (April 2026)**
  - Runs many agents in parallel locally, in worktrees, in the cloud or over SSH. `/best-of-n` runs the same task **across multiple models, each in its own worktree**, then compares — [Cursor 3.0 changelog](https://cursor.com/changelog/3-0)
  - Cursor 3.2 (2026-04-24) added worktrees to the Agents Window and `/multitask` async subagents — [Cursor 3.2 changelog](https://www.cursor.com/changelog/04-24-26)
  - Proprietary

- **GitHub Agent HQ / Mission Control**
  - Announced at Universe on 2025-10-28. Mission Control (web, VS Code, mobile, CLI) shows every agent session, lets you assign tasks, watch progress and review results — [GitHub blog](https://github.blog/news-insights/company-news/welcome-home-agents/); [SiliconANGLE](https://siliconangle.com/2025/10/28/github-tackles-vibe-coding-chaos-control-center-ai-coding-agents/)
  - Claude and Codex agents went to public preview on GitHub and VS Code in early Feb 2026 for Copilot Pro+ and Enterprise. "Assign multiple agents to a task" to compare Copilot, Claude and Codex — [GitHub blog](https://github.blog/news-insights/product-news/pick-your-agent-use-claude-and-codex-on-agent-hq/)
  - Cloud and PR-centric; no Gemini

- **Warp Oz**
  - Launched 2026-02-10 as a cloud-agent orchestration platform — [Warp press release](https://www.warp.dev/newsroom/2026/2/10/warp-launches-oz-the-orchestration-platform-for-cloud-coding-agents)
  - The 2026-05-19 multi-harness update runs **Claude Code, Codex and Warp Agent** as "the first truly multi-harness control plane for cloud agents". It can auto-orchestrate parallel subagents with a progress view and lets you steer each agent — [Warp blog](https://warp.dev/blog/multi-harness-cloud-agent-orchestration)
  - Memory: **cross-harness "Agent Memory" (research preview) that forms memories from Claude Code and Codex sessions** — [Warp blog](https://warp.dev/blog/multi-harness-cloud-agent-orchestration)
  - Gaps: no Gemini; plan approval and worktrees not mentioned; can be self-hosted (Docker/K8s) — [Warp blog](https://warp.dev/blog/multi-harness-cloud-agent-orchestration)

**D. IDE-extension orchestrators**

- **Kilo Code Agent Manager**
  - The old Orchestrator mode is **deprecated**: agents with full tool access now delegate with `task` directly — [Kilo docs](https://kilo.ai/docs/automate/agent-manager)
  - Agent Manager runs parallel, worktree-isolated sessions. "Multi-version" mode runs the same prompt in up to 4 worktrees, optionally with different models — [Kilo docs](https://kilo.ai/docs/automate/agent-manager); [Kilo blog](https://blog.kilo.ai/p/agent-manager-run-multiple-agents)
  - Maturity: 28,176★, MIT — [GitHub](https://github.com/Kilo-Org/kilocode)

- **Roo Code**: **shut down on 2026-05-15** (announced 2026-04-21); the team moved to Roomote (cloud). The repo is archived — [Morph](https://www.morphllm.com/roo-code); [Kilo blog](https://blog.kilo.ai/thank-you-roo); [GitHub (archived, 24,235★)](https://github.com/RooCodeInc/Roo-Code)

- **Cline**: 72,029★, Apache-2.0, active — [GitHub](https://github.com/cline/cline). It appears in the ACP agents list — [ACP agents](https://agentclientprotocol.com/get-started/agents)

**E. Defunct or pivoted**

- **Terragon**: a cloud background-agent orchestrator for Claude Code, Codex and other CLIs. Shutdown was announced 2026-01-16 and service ended 2026-02-09; the code was released as `terragon-oss` (Apache-2.0, "as-is") — [terragon-oss](https://github.com/terragon-labs/terragon-oss); [bra1ndump analysis](https://bra1ndump-website.pages.dev/blog/research/harness-engineering/terragon)
- **Omnara**: was a mobile/web command center wrapping Claude Code (`omnara`) and Codex (`omnara --agent codex`). The README now says that version is "no longer maintained" because wrapping Claude Code became "unfeasible to maintain with Claude Code's constant updates". It pivoted to a voice-first platform built on the Claude Agent SDK — [Omnara README](https://raw.githubusercontent.com/omnara-ai/omnara/main/README.md)
- **Imbue Sculptor**: a UI for Claude Code (and Codex models) with each agent in a **Docker container**. "Pairing Mode" mirrors container changes into the local IDE — [Imbue](https://imbue.com/sculptor/); [Pairing Mode docs](https://docs.imbue.com/features/pairing-mode); [changelog](https://docs.imbue.com/changelog). Repo: 288★, MIT, active — [GitHub](https://github.com/imbue-ai/sculptor)

**F. Long tail (maturity only; features not verified this session)**

| Repo | Stars | License | Last push | Note |
|---|---|---|---|---|
| [ruvnet/ruflo](https://github.com/ruvnet/ruflo) | 82,742 | MIT | 2026-12-01 | `ruvnet/claude-flow` now redirects here (renamed) |
| [manaflow-ai/cmux](https://github.com/manaflow-ai/cmux) | 29,049 | — | 2026-12-01 | created 2026-01-28 |
| [slopus/happy](https://github.com/slopus/happy) | 24,930 | MIT | 2026-12-01 | — |
| [winfunc/opcode](https://github.com/winfunc/opcode) | 22,477 | AGPL-3.0 | 2026-11-06 | — |
| [humanlayer/humanlayer](https://github.com/humanlayer/humanlayer) | 12,982 | Apache-2.0 | — | — |
| [RunMaestro/Maestro](https://github.com/RunMaestro/Maestro) | 3,646 | AGPL-3.0 | — | — |
| [SeemSeam/claude_codex_bridge](https://github.com/SeemSeam/claude_codex_bridge) | 3,639 | — | — | `bfly123/claude_code_bridge` redirects here |
| [AutoMaker-Org/automaker](https://github.com/AutoMaker-Org/automaker) | 3,224 | — | 2026-05-22 | — |
| [coder/xum](https://github.com/coder/xum) | 2,083 | AGPL-3.0 | — | `coder/mux` redirects here |
| [coollabsio/jean](https://github.com/coollabsio/jean) | 1,445 | Apache-2.0 | — | — |
| [kbwo/ccmanager](https://github.com/kbwo/ccmanager) | 1,281 | MIT | — | — |
| [johannesjo/parallel-code](https://github.com/johannesjo/parallel-code) | 1,112 | MIT | — | — |
| [nwiizo/ccswarm](https://github.com/nwiizo/ccswarm) | 156 | — | — | — |
| [anomalyco/opencode](https://github.com/anomalyco/opencode) | 230,443 | MIT | — | `sst/opencode` redirects here; an agent itself, also ACP-capable per [ACP agents](https://agentclientprotocol.com/get-started/agents) |

### Inferences

**Coverage matrix vs. the user's product.** ✓ = documented; ~ = partial; ✗ = not found; ? = unknown.

| Tool | Multi-vendor CLIs | Parent/child tree UI | Chat into any node | Plan approval by human | Worktree per agent | Cross-vendor shared memory | Cross-model review | Windows | OSS license |
|---|---|---|---|---|---|---|---|---|---|
| Agor | ✓ (CC, Codex, Gemini, OpenCode, Copilot, Cursor) | ✓ (canvas session trees, fork/spawn) | ✓ | ✗ | ✓ | ~ (MCP introspection of sessions, not a memory store) | ✗ | ? | ✗ BSL (no competing service) |
| Emdash | ✓ | ✗ (list) | ✓ | ✗ | ✓ | ✗ | ✗ | ✓ | ✓ Apache-2.0 |
| Vibe Kanban | ✓ | ✗ (kanban) | ✓ | ✗ | ✓ | ✗ | ✗ | likely (npx) | ✓ Apache-2.0 (company dead) |
| Nimbalyst | ~ (CC, Codex) | ✗ (kanban) | ✓ | ✗ | ✓ | ✗ | ✗ | ✓ | ✓ MIT |
| Paradev | ✓ | ✗ | ✓ | ✗ | ✓ | ✗ | ✗ | ✗ (mac + exp. Linux) | ✓ MIT |
| Conductor | ~ (CC, Codex, Cursor) | ✗ | ✓ | ✗ | ✓ | ✗ | ✗ | ✗ | ✗ |
| AionUi | ✓ via ACP | ~ (leader → teammates) | ✓ | ? | ✗ (shared folder) | ? | ✗ | likely | ✓ Apache-2.0 |
| Claude Squad / agent-deck | ✓ | ✗ (TUI list) | ✓ (attach) | ✗ | ✓ / ~ | ✗ | ✗ | ✗ (tmux/WSL) | AGPL / MIT |
| Claude agent teams | ✗ (Claude only) | ~ (lead + flat teammates, no nesting) | ✓ | ~ (lead approves, not human) | ✗ (manual) | ~ (task list + mailbox) | ✗ | ✓ (in-process) | ✗ |
| Codex app / subagents | ✗ (OpenAI only) | ~ | ✓ | ? | ✓ | ✗ | ✗ | ✓ | CLI Apache-2.0 |
| Warp Oz | ~ (CC, Codex, Warp) | ~ (subagent progress view) | ✓ (steer) | ✗ | ? | ✓ (preview) | ✗ | ✓ (Warp app) | ✗ |
| GitHub Agent HQ | ~ (Copilot, Claude, Codex) | ✗ | ~ (PR comments) | ? | n/a (cloud PRs) | ✗ | ~ (compare multiple agents) | web | ✗ |
| Cursor 3 | ~ (models, one harness) | ~ | ✓ | ? | ✓ | ✗ | ~ (best-of-n compare) | ✓ | ✗ |
| OpenHands Agent Canvas | ✓ via ACP | ✗ | ✓ | ? | ✗ (Docker sandboxes) | ✗ | ✗ | ? | (OpenHands MIT) |

Other inferences:
- Per-agent git worktrees and multi-vendor CLI support are already commodity features; more than ten tools do both. They are not a differentiator on their own.
- No tool combines a **multi-vendor** CLI fleet with a **true hierarchy** (master → sub-agents → sub-sub-agents) where children automatically wake the parent. Agor comes closest on hierarchy plus multi-vendor. Claude agent teams and Codex subagents do hierarchy only inside one vendor, and neither allows deep nesting (Claude: no nested teams; Codex: depth 1 by default).
- The wrapping technique strongly affects how long a tool survives. Terminal/PTY scraping (tmux) wrappers and wrappers coupled to the CLI's interactive UI break often; Omnara explicitly abandoned its Claude Code wrapper for this reason. Tools that consume structured protocols (stream-json, the Codex app-server, ACP, SDKs) are more robust. This favours building on headless/JSON or ACP surfaces, as the user plans.
- High churn: Terragon and Bloop/Vibe Kanban (company), Roo Code and Crystal (renamed) all died or pivoted within 2026. Many competitors are heavily funded or vendor-native (Codex app, Claude desktop, Cursor 3, Agent HQ).
- The research for this note was itself run in a Claude desktop session on Windows 11 that exposes session-management and worktree tools. That suggests Claude desktop's parallel sessions with worktrees do run on Windows, though this is a first-hand observation, not a published source.

### Gaps
- Could not verify features for ruflo (ex-claude-flow), cmux, opcode, Maestro, happy, humanlayer/CodeLayer, jean, parallel-code, ccmanager, xum (ex-coder/mux) or automaker. Only GitHub metadata was retrieved.
- Windows support was not confirmed for Agor, AionUi or Vibe Kanban. Conductor's current Windows status beyond the "waitlist" was not confirmed.
- Not found: whether Vibe Kanban, Emdash, Nimbalyst or Multica show any sub-task hierarchy.
- Not verified: Codex app plan-approval UX; Amp's current multi-agent UI (Amp's Oracle subagent uses an OpenAI model inside an otherwise Claude-centric agent, per [Amp](https://ampcode.com/news/oracle); [Amp docs](https://ampcode.com/docs/models-and-subagents)).
- Claude desktop on Windows plus worktree isolation: official docs not fetched; secondary sources conflict.

---

## Q2. Tools whose explicit purpose is multi-model collaboration (Claude + GPT + Gemini): consensus, second opinion, cross-model review

### Takeaway
Cross-vendor collaboration already exists as **building blocks**, not as a full product:
- PAL MCP (ex-Zen) `clink` and `consensus` tools let one CLI spawn another vendor's CLI as a subagent, or poll several models.
- Every Code (just-every/code, a Codex fork) races or reaches consensus between Claude, Gemini and GPT across worktrees.
- Cursor `/best-of-n`, Kilo multi-version and GitHub Agent HQ run the same task on several models for comparison.
- OpenAI ships a Codex plugin for Claude Code (per localized OpenAI docs).

None frames this as systematic hallucination flagging on a graph of nodes.

### Cited Findings
- **PAL MCP server (formerly Zen MCP, BeehiveInnovations)**
  - `clink` connects external CLIs (Gemini CLI, Codex CLI, Claude Code, Qwen Code). It can "Launch isolated CLI instances from within your current CLI", and "Each subagent returns only final results". Roles such as `planner` and `codereviewer` come with specialised prompts — [PAL README](https://raw.githubusercontent.com/BeehiveInnovations/pal-mcp-server/main/README.md)
  - `consensus` gathers "expert opinions from multiple AI models with stance steering" — [PAL README](https://raw.githubusercontent.com/BeehiveInnovations/pal-mcp-server/main/README.md)
  - Continuity: "Context carries forward seamlessly across tools and models", including context revival after a Claude context reset — [PAL README](https://raw.githubusercontent.com/BeehiveInnovations/pal-mcp-server/main/README.md)
  - Providers: Gemini, OpenAI, Azure, xAI, OpenRouter, Ollama and others, activated by credentials in `.env` — [PAL README](https://raw.githubusercontent.com/BeehiveInnovations/pal-mcp-server/main/README.md)
  - Maturity: 11,870★, pushed 2026-11-23. The README says Apache-2.0 but GitHub's license detector reports NOASSERTION — [GitHub](https://github.com/BeehiveInnovations/pal-mcp-server)
- **Every Code (just-every/code)**
  - A "community-driven fork of openai/codex" that orchestrates Claude, Gemini and GPT agents:
    - `/plan`: consolidated plan
    - `/solve`: agents race
    - `/code`: "Creates multiple worktrees then implements the optimal solution" (consensus)
    - `/auto`: "Auto Drive"
  - Auto Review runs in a separate worktree and reviews code-changing turns in the background — [README](https://raw.githubusercontent.com/just-every/code/main/README.md)
  - Auth: ChatGPT sign-in or `OPENAI_API_KEY`; companion CLIs are Claude Code, Gemini CLI, Qwen and Antigravity — [README](https://raw.githubusercontent.com/just-every/code/main/README.md)
  - Maturity: 4,057★, Apache-2.0, pushed 2026-10-29 — [GitHub](https://github.com/just-every/code)
- **Codex plugin for Claude Code**: OpenAI's localized docs point users of the deprecated `codex mcp-server` to "Codex App Server or the Codex plugin for Claude Code" — [OpenAI docs (zh-Hans)](https://developers.openai.com/zh-Hans/docs/mcp-server). A community port of "codex-plugin-cc" to Gemini CLI uses ACP in place of the app-server protocol — [dev.to](https://dev.to/sakibsadmanshajib/i-ported-codex-plugin-cc-to-gemini-cli-heres-how-acp-replaces-app-server-protocol-10cp)
- **Claude Code Bridge** (bfly123/claude_code_bridge → SeemSeam/claude_codex_bridge): 3,639★; a Claude/Codex bridge, features not verified this session — [GitHub](https://github.com/SeemSeam/claude_codex_bridge)
- **Same task on several models**:
  - Cursor `/best-of-n` runs a task across multiple models in separate worktrees — [Cursor 3.0 changelog](https://cursor.com/changelog/3-0)
  - Kilo "multi-version" runs up to 4 worktrees, optionally with different models — [Kilo blog](https://blog.kilo.ai/p/agent-manager-run-multiple-agents)
  - GitHub Agent HQ lets you "assign multiple agents to a task, and see how Copilot, Claude, and Codex reason about tradeoffs" — [GitHub blog](https://github.blog/news-insights/product-news/pick-your-agent-use-claude-and-codex-on-agent-hq/)
  - Jules `--parallel` (≤5, same model) — [Jules changelog](https://jules.google/docs/changelog/2025-11-10)
- **Amp**: the "Oracle" is a read-only subagent backed by an OpenAI reasoning model (o3 at launch, later GPT-5.x), used for planning and review inside Amp — [Amp news](https://ampcode.com/news/oracle); [Amp docs](https://ampcode.com/docs/models-and-subagents)
- **Aider**: the architect/editor split (one model reasons, another edits) is a long-standing pattern. Aider's repo was last pushed 2026-05-22 (50,339★, Apache-2.0), so activity has slowed — [GitHub](https://github.com/Aider-AI/aider). The architect-mode docs were not re-fetched this session.

### Inferences
- The user's "Claude reviews Codex output → flag hallucinations" can be built cheaply today, either with PAL-style `clink` calls or by spawning `claude -p` on a Codex branch diff. The novelty would be making review a **first-class node type** in the graph, with its verdict attached to the reviewed node, rather than an ad-hoc tool call.
- "Best-of-N across vendors" (Cursor, Kilo, Every Code, Agent HQ) is the most common existing form of multi-model collaboration. Role-based division by vendor strength (Claude = code, GPT = UI, Gemini = writing) with a configurable role → model map is not offered as a configurable feature anywhere I found. Every Code hardwires model roles per command.

### Gaps
- No primary source fetched for OpenAI's "codex-plugin-cc" (official repo or announcement). Its exact capabilities (review, delegate) are unverified.
- Could not find any tool that measures or flags hallucinations via cross-model disagreement as an explicit feature; only consensus and review patterns exist.
- Other "second opinion" MCP servers were not catalogued individually.

---

## Q3. Graph-style visualisation of agent runs — is there a live, interactive tree of coding-agent sessions you can chat into?

### Takeaway
Two families exist, and neither fully matches.
1. **Agent-framework studios** (LangGraph Studio, CrewAI, AutoGen Studio) offer interactive graphs with interrupts, state editing and fork. They only work for agents written in those frameworks, not for Claude Code, Codex or Gemini CLI sessions.
2. **Hook-based Claude Code observability dashboards** (Tarsa, Agent Flow, agents-observe, Claude Code Agent Monitor, disler's observability) render live subagent trees or DAGs, but they are mostly **read-only** and Claude-only.

Agor's canvas of session trees, where you can open and chat into sessions, is the only multi-vendor "graph you can talk to" I found.

### Cited Findings
- **LangGraph Studio**:
  - You can set interrupts before or after nodes, "Edit node state" and **Fork** a new run from that node's checkpoint. Interrupt payloads render as typed forms — [LangChain docs: interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts); [time travel](https://docs.langchain.com/oss/javascript/langgraph/use-time-travel)
  - The original desktop app was macOS-only; the project now recommends web Studio against a local LangGraph server — [langgraph-studio repo](https://github.com/langchain-ai/langgraph-studio)
- **AutoGen**: the microsoft/autogen repo is now **archived** (61,963★) — [GitHub](https://github.com/microsoft/autogen)
- **CrewAI**: active, 61,410★, MIT — [GitHub](https://github.com/crewAIInc/crewAI)
- **AgentOps**: 5,981★, MIT; last push 2026-06-25 — [GitHub](https://github.com/AgentOps-AI/agentops)
- **Tarsa (elcronos/tarsa)**: hook-based with no proxy. It shows a live **DAG of agents** with time-travel replay and serves a dashboard on localhost:8100. It claims to be the only tool in its comparison table with a real-time agent graph — [Tarsa](https://github.com/elcronos/tarsa); [site](https://elcronos.github.io/tarsa/)
- **Agent Flow (patoles/agent-flow)**: an interactive node graph of agent execution, also packaged as a VS Code extension, with hooks auto-configured — [GitHub](https://github.com/patoles/agent-flow)
- **agents-observe (simple10)**: plugin hooks including subagent start/stop stream to a React UI that shows the parent/subagent hierarchy — [README](https://raw.githubusercontent.com/simple10/agents-observe/main/README.md)
- **Claude Code Agent Monitor**: a collapsible per-session agent tree over WebSocket — [site](https://hoangsonww.github.io/Claude-Code-Agent-Monitor/)
- **disler/claude-code-hooks-multi-agent-observability**: a real-time hook-event dashboard — [docs index](https://docsearch.algolia.com/mcp/docs/repo/disler/claude-code-hooks-multi-agent-observability)
- **Catacomb**: its author removed the graph view because it was "unusable on large sessions" and switched to a collapsible tree (session → prompt → turn → tool) — [pkg.go.dev](https://pkg.go.dev/github.com/realkarych/catacomb@v0.0.1)
- **Agor**: a canvas with session trees ("fork/spawn genealogy") where colleagues can "step in" to live sessions — [Agor README](https://raw.githubusercontent.com/preset-io/agor/main/README.md)
- **Headless data for building such a tree**: Claude Code's `parent_tool_use_id` plus `--forward-subagent-text` lets you "rebuild the full nesting tree" — [Claude headless docs](https://code.claude.com/docs/en/headless). Codex app-server has `thread/fork` and per-thread events — [Codex app-server docs](https://learn.chatgpt.com/docs/app-server)

### Inferences
- An interactive graph of coding-agent nodes you can chat into, re-model, pause and revert is open territory outside Agor. Agor's canvas is board-and-branch oriented (cards = branches, zones = workflow stages), not a strict master/sub-agent tree that auto-wakes parents.
- The Catacomb experience is a UX warning: force-directed graphs become unreadable on big sessions. A collapsible tree or DAG with collapsed tool calls is the safer default.
- The framework studios' "interrupt → edit state → fork" model is a good design reference for the user's "pause / rerun with another model / revert branch" node actions.

### Gaps
- n8n, Flowise and Dify were not investigated in depth (GitHub API rate-limited). No evidence found that they visualise coding-CLI sessions; they are workflow builders, not coding-agent session monitors.
- Langfuse trace-graph features not verified this session.
- CrewAI AMP / Studio UI details not fetched.

---

## Q4. Technical facts about the wrappable surfaces (late 2026)

### Takeaway
All three CLIs now expose **structured, resumable, programmatic** interfaces:
- **Claude Code**: `claude -p --output-format stream-json` with `--input-format stream-json`, `--resume`, `parent_tool_use_id` subagent tagging, hooks and the Agent SDK.
- **Codex**: `codex exec --json` / `exec resume`, plus a richer JSON-RPC **app-server** with thread/turn/item, fork, steer, interrupt and approval requests. `codex mcp-server` appears to be deprecated in favour of the app-server.
- **Gemini CLI**: `gemini -p --output-format json|stream-json`, `--resume`, `--yolo`, and `--acp` for ACP mode.
- **ACP** (Zed) now covers Gemini natively and Claude and Codex via adapters, giving one uniform protocol.

### Cited Findings

**Claude Code** ([headless docs](https://code.claude.com/docs/en/headless))
- Output and streaming:
  - `-p/--print` with `--output-format text|json|stream-json`
  - `--include-partial-messages` (with `--verbose`) streams token deltas
  - `--json-schema` gives structured output in `structured_output`
  - The JSON result includes `total_cost_usd` and a per-model cost breakdown
- Sessions: `--continue` and `--resume <session_id>`, or a path to a `.jsonl` transcript. Sessions can be resumed from any directory by ID.
- Stream events:
  - `system/init` reports model, tools, MCP servers, plugins and a `capabilities` array for feature detection
  - `system/api_retry` reports retries
  - `permission_denied` messages appear when prompts are disabled
- Subagents: messages carry `parent_tool_use_id`; `--forward-subagent-text` forwards nested subagent text and thinking at all depths.
- Permissions: `--allowedTools` and `--permission-mode auto|dontAsk|acceptEdits`. `--permission-prompt-tool` (MCP) or a `PermissionRequest` hook answers prompts programmatically; `--permission-prompts none` serves unattended runs.
- `--bare`: skips hooks, skills, plugins, MCP, CLAUDE.md and auto-memory discovery, and **never reads OAuth credentials** (needs `ANTHROPIC_API_KEY`). It is "recommended for scripted and SDK calls" and "will become the default for `-p` in a future release".
- Interrupting a run: SIGTERM exits with code 143 and leaves the turn unfinished; SIGINT or the SDK's `interrupt()` ends the turn cleanly.
- The Agent SDK (Python/TypeScript) provides "the same tools, agent loop, and context management that power Claude Code".

**Claude Code agent teams**: these need an **interactive** session. In `-p` or Agent SDK sessions Claude "doesn't spawn teammates" — [agent-teams docs](https://code.claude.com/docs/en/agent-teams)

**Codex CLI non-interactive** ([non-interactive docs](https://learn.chatgpt.com/docs/non-interactive-mode))
- `codex exec --json` emits JSONL events:
  - `thread.started`, `turn.started`, `turn.completed`, `turn.failed`, `item.*`, `error`
  - Item types cover agent messages, reasoning, command executions, file changes, MCP tool calls, web searches and plan updates
- Other flags:
  - `--output-schema <file>`
  - `-o/--output-last-message`
  - `--sandbox workspace-write|danger-full-access` (default read-only)
  - `--full-auto` is no longer supported; `--approve-for-me` replaces it
  - `--ephemeral`
- Resume: `codex exec resume --last` or `codex exec resume <SESSION_ID>`. The resumed session keeps its working directory and sandbox.

**Codex app-server** ([app-server docs](https://learn.chatgpt.com/docs/app-server))
- Transport: JSON-RPC 2.0 over stdio by default; experimental WebSocket and Unix-socket listeners.
- Primitives: Thread → Turn → Item.
- Methods:
  - `thread/start`, `thread/resume`, `thread/fork`, `thread/list`, `thread/read`
  - `turn/start`, `turn/steer` (inject input into an active turn), `turn/interrupt`
  - `model/list`
- Notifications: `item/agentMessage/delta`, `turn/completed`, `thread/status/changed`, and others.
- Server→client requests: `item/permissions/requestApproval`, `tool/requestUserInput`, `mcpServer/elicitation/request`.
- It powers the VS Code extension, and `codex --remote` connects the TUI to it.

**Codex MCP server**: `codex mcp-server` exposes `codex` and `codex-reply` tools for the OpenAI Agents SDK — [OpenAI guide](https://developers.openai.com/codex/guides/agents-sdk); [mcp-server doc](https://learn.chatgpt.com/docs/mcp-server). Localized OpenAI pages mark it **deprecated** in favour of the App Server; English pages did not show the notice — [zh-Hans doc](https://developers.openai.com/zh-Hans/docs/mcp-server)

**Codex subagents**: multi-agent delegation can be set to disabled, explicit-only or proactive per thread/turn through app-server clients — [Codex changelog](https://developers.openai.com/codex/changelog)

**Gemini CLI**
- Headless mode starts in a non-TTY environment or with `-p`:
  - `--output-format json|stream-json`; stream events are `init` (carries session ID and model), `message`, `tool_use`, `tool_result`, `error` and `result` (with aggregated stats) — [Gemini CLI headless reference](https://www.geminicli.com/docs/cli/headless)
  - `--yolo` auto-approves tools — [Daytona guide](https://www.daytona.io/docs/en/guides/gemini/gemini-cli-run-tasks-stream-logs-sandbox/)
  - Headless runs should use `GEMINI_API_KEY`, because the default browser OAuth hangs non-interactive runs — [Daytona guide](https://www.daytona.io/docs/en/guides/gemini/gemini-cli-run-tasks-stream-logs-sandbox/)
- Session resume: `gemini -r latest|<index>|<id>` — [Google Developers Blog](https://developers.googleblog.com/en/pick-up-exactly-where-you-left-off-with-session-management-in-gemini-cli/)
  - There is no `--continue` flag. Older wrappers said `--resume` did not work with `-p`; newer wrappers use `--resume <id> -p` — [gate4agent 0.2.26](https://docs.rs/crate/gate4agent/0.2.26/source/src/pipe/cli/gemini.rs); [gate4agent 0.2.3](https://docs.rs/crate/gate4agent/0.2.3/source/src/pipe/cli/gemini.rs)
- ACP mode is `gemini --acp` (JSON-RPC over stdio); `--experimental-acp` is a legacy spelling — [Gemini CLI ACP mode](https://geminicli.com/docs/cli/acp-mode/)

**Agent Client Protocol (ACP)**
- Origin: Zed created ACP; Gemini CLI was the reference implementation, launched 2025-08-27 — [Zed blog](https://zed.dev/blog/bring-your-own-agent-to-zed); [zed.dev/acp](https://zed.dev/acp)
- Claude Code adapter: now `agentclientprotocol/claude-agent-acp` (2,835★, Apache-2.0; `zed-industries/claude-code-acp` redirects there) — [GitHub](https://github.com/agentclientprotocol/claude-agent-acp); [Zed blog](https://zed.dev/blog/claude-code-via-acp)
- Codex adapter: `zed-industries/codex-acp` was archived after 2026-07-22 (873★); the package is now published as `@agentclientprotocol/codex-acp` — [GitHub](https://github.com/zed-industries/codex-acp); [Zed blog](https://zed.dev/blog/codex-is-live-in-zed)
- Spec repo: 4,792★ — [GitHub](https://github.com/agentclientprotocol/agent-client-protocol)
- Agents listed as ACP-capable — [ACP agents page](https://agentclientprotocol.com/get-started/agents):
  - Claude Agent (via adapter), Codex CLI (via adapter), Gemini CLI, GitHub Copilot (preview), Cursor, OpenCode
  - Cline, Goose, Junie, Kiro CLI, Qwen Code, Factory Droid, OpenHands, Kimi CLI, Mistral Vibe and about 40 more
- ACP clients include Zed, OpenHands Agent Canvas and AionUi — [OpenHands ACP docs](https://docs.openhands.dev/openhands/usage/agent-canvas/acp-agents); [Zed: AionUi](https://zed.dev/acp/editor/aionui). Toad, a terminal ACP front-end, has 3,522★ (AGPL-3.0, last push 2026-05-26) — [GitHub](https://github.com/batrachianai/toad)

### Inferences
- **The surfaces are uneven in features:**
  - Codex app-server is the richest for a node panel: fork, steer, interrupt, and approval requests from server to client.
  - Claude's stream-json is rich in subagent-tree data (`parent_tool_use_id`) and cost data. It handles approvals through `--permission-prompt-tool`, hooks or the SDK's `canUseTool`.
  - Gemini's headless stream is the thinnest. Its ACP mode is the more interactive surface.
- **ACP as one adapter layer is viable but lossy.** ACP gives one adapter for all three vendors (Gemini native, Claude and Codex through adapters), but it may hide vendor features such as Claude's subagent tree and Codex `turn/steer`. A hybrid looks practical: ACP for uniform chat, permissions and diffs, plus native surfaces where depth matters.
- **Do not rely on Claude agent teams inside a headless wrapper.** They don't spawn in `-p`/SDK mode, so cross-node orchestration must live in the user's own orchestrator, not inside a vendor's team feature.
- **Plan for version churn.** Claude Code docs cite minimum versions in the v2.1.2xx–2.1.3xx range for many headless behaviours. Feature-detect via `system/init.capabilities` rather than parsing versions.

### Gaps
- Not verified: Gemini CLI `--input-format stream-json` (bidirectional streaming input), because the official GitHub headless.md returned 503.
- Gemini CLI subagent / parent-child tagging in stream events: not found.
- Exact Codex `exec --json` field names: the official page lists categories only; third-party crates disagree on whether messages are named `agent_message` or `assistant_message` — [unified-agent-api-codex](https://docs.rs/crate/unified-agent-api-codex/0.3.4/source/src/events.rs); [openai/codex PR #4525](https://github.com/openai/codex/pull/4525)

---

## Q5. Subscription/auth implications and ToS considerations of wrapping the CLIs

### Takeaway
- **Anthropic** explicitly permits an end user signing in to the **unmodified Claude Code binary** with their own subscription, including inside third-party products. It forbids third parties offering Claude.ai login in their own apps, handling Claude tokens, or routing other users' requests through subscription credentials. **Agent SDK products should use API keys.** It began enforcing against third-party harnesses in 2026.
- **OpenAI** is the most permissive: ChatGPT sign-in works in Codex, and since September 2026 subscription allowance can be used in participating third-party tools. It still recommends API keys for automation.
- **Google** has suspended accounts that used consumer OAuth through third-party harnesses (OpenClaw/Antigravity, Feb 2026). Headless Gemini runs should use `GEMINI_API_KEY`.

### Cited Findings
- **Anthropic, primary source** — [Claude Code legal & compliance](https://code.claude.com/docs/en/legal-and-compliance):
  - On OAuth: OAuth "is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to support ordinary use of Claude Code and other native Anthropic applications."
  - On developers: developers building products, "including those using the Agent SDK, should use API key authentication". Anthropic "does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users". Developers "may not collect, store, or intermediate Claude.ai credentials or session tokens".
  - On the binary: this "does not … prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription, including where a platform hosts Claude Code".
  - Offering Claude Code in a product requires the Commercial Terms. "The Claude Code binary must not be modified". Built-in auth methods must not be removed. Vendors may not pay for, resell or intermediate end users' Claude usage.
  - Usage limits: advertised limits "assume ordinary, individual usage of Claude Code and the Agent SDK".
  - Naming: "Claude Code" and Anthropic names or logos may not be used in your own product name.
- **Anthropic, behaviour**: `claude --bare` never reads OAuth or the keychain and needs `ANTHROPIC_API_KEY` — [headless docs](https://code.claude.com/docs/en/headless)
- **Anthropic, enforcement timeline (secondary)**:
  - 2026-01-09: server-side checks blocked third-party tools spoofing the Claude Code client — [VentureBeat](https://venturebeat.com/technology/anthropic-cracks-down-on-unauthorized-claude-usage-by-third-party-harnesses)
  - 2026-02-19/20: terms clarified to ban subscription OAuth in third-party harnesses — [The Register](https://www.theregister.com/2026/02/20/anthropic_clarifies_ban_third_party_claude_access)
  - 2026-04-04: reported full blocking, affecting OpenCode among others — [search summary of multiple reports](https://alternativeto.net/news/2026/2/anthropic-officially-bans-using-subscription-authentication-for-third-party-claude-use). Dates vary between sources.
- **OpenAI**:
  - `codex exec` reuses saved CLI auth by default. `CODEX_API_KEY` is recommended for automation. ChatGPT-managed auth in CI should be used "only on trusted runners", not for public repos — [Codex non-interactive docs](https://learn.chatgpt.com/docs/non-interactive-mode)
  - September 2026: "Sign in with ChatGPT" expanded so Plus/Pro allowance can be spent in participating third-party tools (Amp, Devin, Lovable, OpenClaw named). Usage stops at the cap rather than switching to third-party billing — [The New Stack](https://thenewstack.io/sign-in-with-chatgpt/)
  - Every Code (a Codex fork) uses ChatGPT sign-in directly — [README](https://raw.githubusercontent.com/just-every/code/main/README.md)
- **Google**:
  - Users of Antigravity/Gemini OAuth through OpenClaw saw 403 ToS suspensions in Feb 2026. Google cited capacity abuse; a DeepMind spokesperson said the aim was to align use with ToS rather than ban permanently — [The Register](https://www.theregister.com/2026/02/23/google_antigravity_compute_burden/); [VentureBeat](https://venturebeat.com/orchestration/google-clamps-down-on-antigravity-malicious-usage-cutting-off-openclaw-users); [Google AI forum](https://discuss.ai.google.dev/t/account-restricted-without-warning-google-ai-ultra-oauth-via-openclaw/122778)
  - Headless Gemini should use `GEMINI_API_KEY` — [Daytona guide](https://www.daytona.io/docs/en/guides/gemini/gemini-cli-run-tasks-stream-logs-sandbox/)
- **Existing wrappers' practice**:
  - Conductor bills through the user's own Claude/Codex subscriptions or API keys — [Morph](https://www.morphllm.com/conductor-ai-coding)
  - OpenHands Agent Canvas: ACP subscription logins work only when the backend runs on the same machine as that login — [OpenHands docs](https://docs.openhands.dev/openhands/usage/agent-canvas/overview)
  - Emdash notes that code and prompts go to each provider's cloud — [search summary of Emdash repo](https://github.com/generalaction/emdash)

### Inferences (not legal advice)
- **Least-risk pattern on Anthropic's side**: a local desktop app that spawns the **official, unmodified `claude` / `codex` / `gemini` binaries** on the user's own machine, with each user logging in through the vendor's own flow. This matches the case Anthropic explicitly allows.
- **What crosses the line**: using the Claude **Agent SDK** inside a distributed product with subscription OAuth, extracting or storing tokens, or proxying through a server.
- **Volume risk**: heavy automated multi-node fan-out on a Pro/Max plan may exceed "ordinary, individual usage". Offering an API-key mode for every vendor is prudent.
- **Gemini**: CLI-with-own-login appears tolerated, but Google's enforcement was abrupt and poorly documented. The API-key path is safer for headless fan-out.
- **Naming**: avoid using "Claude Code" (or vendor names and logos) in the product's name.

### Gaps
- Not fetched: the current Google Gemini CLI / Gemini Code Assist terms text on third-party wrapping, or an official Google whitelist of permitted clients.
- Unknown whether OpenAI's September 2026 third-party "Sign in with ChatGPT" programme requires partner approval. Whether a local wrapper of the official Codex binary needs anything beyond the user's own login was not confirmed.
- No vendor statement specifically addresses "one local app orchestrating multiple vendors' official CLIs"; the conclusion above is inferred from general terms.

---

## Q6. What gap remains? Is there a tool that already combines multi-vendor CLIs + interactive graph UI + plan approval + shared memory? Which is closest?

### Takeaway
No tool found combines all of: multi-vendor CLI fleet, **hierarchical master/sub-agent graph you can chat into**, **human approval of a plan expressed as pending nodes**, **per-node worktree with parent merge**, **children auto-waking parents**, **cross-model review nodes**, and **shared cross-vendor memory**.

The closest are:
- **Agor**: multi-vendor, canvas with session trees, worktrees, agents spawning agents via MCP. It lacks plan approval and cross-model review, Windows is unclear, and its BSL license blocks a competing hosted service.
- **Warp Oz**: multi-harness, orchestrated subagents, cross-harness memory preview. Cloud and commercial; no Gemini.
- **AionUi**: multi-vendor leader/teammate teams via ACP, Apache-2.0, but no worktree isolation.
- Building blocks: **PAL MCP / Every Code** for cross-model review and consensus; **Claude agent teams** for task-list, mailbox and plan-approval mechanics (Claude-only).

### Cited Findings
- **Agor's coverage**:
  - Has: multi-vendor per session, fork/spawn session trees on a canvas, a worktree per branch, MCP endpoint so agents "drive the system themselves", scheduler, zones, multiplayer — [Agor README](https://raw.githubusercontent.com/preset-io/agor/main/README.md)
  - License: BSL 1.1, with no offering of orchestration "to third parties as a product or service" until the 2029 change date — [Agor README](https://raw.githubusercontent.com/preset-io/agor/main/README.md)
- **Warp Oz's coverage**: Claude Code + Codex + Warp Agent with auto-orchestrated subagents, a progress view and per-agent steering; cross-harness Agent Memory in research preview. Plan approval and worktrees not mentioned — [Warp blog](https://warp.dev/blog/multi-harness-cloud-agent-orchestration)
- **AionUi's coverage**: a Claude leader can delegate to Gemini and Codex teammates via ACP, but all agents share one folder — [AionUi repo](https://github.com/iofficeai/aionui)
- **Claude agent teams' coverage**:
  - Has: shared task list with dependencies, mailbox messaging, plan approval requests (lead-approved), quality-gate hooks, direct messaging to any teammate — [Claude docs](https://code.claude.com/docs/en/agent-teams)
  - Lacks: no nesting, Claude-only, interactive-only (not in `-p`) — [Claude docs](https://code.claude.com/docs/en/agent-teams)
- **Shared memory approaches**:
  - Gas Town / Beads: git-backed persistent work state — [Cloud Native Now](https://cloudnativenow.com/features/gas-town-what-kubernetes-for-ai-coding-agents-actually-looks-like/)
  - PAL: cross-model conversation continuity — [PAL README](https://raw.githubusercontent.com/BeehiveInnovations/pal-mcp-server/main/README.md)
  - Warp: Agent Memory — [Warp blog](https://warp.dev/blog/multi-harness-cloud-agent-orchestration)
- **Plan approval as human gate**: Claude agent teams route plan approval to the lead, not the user — [Claude docs](https://code.claude.com/docs/en/agent-teams). No other tool in this survey documented a human-approves-the-plan-graph step.
- **Fork bases with permissive licenses and Windows support**:
  - Emdash (Apache-2.0, Windows installer) — [Emdash README](https://raw.githubusercontent.com/generalaction/emdash/main/README.md)
  - Vibe Kanban (Apache-2.0, community-maintained after the company shut down) — [vibekanban.com](https://vibekanban.com/blog/shutdown)
  - Nimbalyst (MIT, Windows) — [Implicator](https://www.implicator.ai/nimbalyst-claude-code-codex-mac-windows-linux/)
  - AionUi (Apache-2.0) — [GitHub](https://github.com/iOfficeAI/AionUi)
  - terragon-oss (Apache-2.0, unmaintained) — [GitHub](https://github.com/terragon-labs/terragon-oss)

### Inferences
**Remaining differentiators for the user's product** (none found shipped together, and most not found at all):
1. A strict master → sub-agent → sub-sub-agent **tree as the primary UI**, with live status and **auto-wake of parents** on child completion across vendors.
2. **Plan-as-pending-nodes** with human approve/edit/reject before execution.
3. **Per-node model/role swap and "rerun this node on another vendor"**, with the node's branch reverted or forked. Cursor, Kilo and Agent HQ do best-of-N at the task level, not per node in a tree.
4. **Cross-model review as a node type** that produces hallucination flags attached to the reviewed node.
5. A **vendor-neutral memory layer** shared by Claude, Codex and Gemini nodes. Only Warp Oz (cloud, preview) claims this.
6. A **code-based node identity registry**: not seen anywhere.
7. **Windows-first desktop**: most tmux-based tools and Conductor/Paradev exclude Windows; Emdash, Nimbalyst, the Codex app and Claude desktop are the Windows-capable competitors.

**Build / fork / extend options:**
- (a) **Extend Agor**: closest feature-wise, but BSL forbids competing commercial hosting, and its canvas paradigm (branches as cards) differs from the tree paradigm.
- (b) **Fork Emdash or Vibe Kanban** for the Electron/Tauri shell, multi-CLI detection and worktree/diff/PR plumbing, then add the tree UI, orchestration and memory.
- (c) **Build fresh on ACP plus native headless surfaces**, borrowing PAL's `clink`/consensus ideas for review. The mechanics of Claude agent teams (task list with dependencies, mailbox, idle notifications, hooks) are a good spec to replicate vendor-neutrally.

**Competitive risk**: vendors are moving into this space. Claude desktop sessions, the Codex app with subagents, Cursor 3, Agent HQ and Warp Oz all shipped in 2026, and several independents died within months (Terragon, Bloop, Roo Code, Omnara's wrapper). A wrapper's moat is the multi-vendor tree, review and memory layer, not parallel worktrees.

### Gaps
- Agor's roadmap (plan approval, review nodes, Windows) was not checked; its docs site (agor.live) was not fetched.
- Whether any closed product (e.g., Factory, Devin, Augment) offers a multi-vendor graph UI was not investigated. Factory Droid appears as an ACP agent and in Vibe Kanban/Emdash provider lists, but its own orchestration UI was not reviewed.
- Multica's and Paradev's newest features (hierarchies, plan review) were not verified beyond README summaries.

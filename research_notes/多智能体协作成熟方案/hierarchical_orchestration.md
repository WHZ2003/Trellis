# Hierarchical / Orchestrator-Worker Patterns for Multi-Agent LLM Systems (state as of Dec 2026)

Reference design being compared ("the user's design"): a desktop tool wrapping Claude Code / Codex CLI / Gemini CLI. A master agent breaks a task into a tree/graph of sub-agent nodes (each is a live CLI session with a role and a model). The plan starts as "pending" nodes that a human approves or edits. After that the master may add nodes freely but needs human approval to delete or rerun nodes. Briefs go down tree edges and summaries come back up. A finished child automatically wakes its parent. The human can open any node to chat with it, pause it, change its role or model, or rerun it.

Research note: all GitHub maturity signals below were pulled from the GitHub REST API on 2026-12-01 (stars, last push, archived flag). The GitHub links cite the repos.

---

## Q1. What are the canonical hierarchical / supervisor / orchestrator-worker patterns, and how do the major frameworks implement them? Which are current vs deprecated (late 2026)?

### Takeaway
The industry has converged on one dominant shape: a single orchestrator calls workers as tools, each worker has an isolated context, and each returns a summary. This is the shape of Anthropic Research, Claude Code / Codex / Gemini CLI subagents, LangChain "subagents", OpenAI "agents-as-tools", and ADK "AgentTool". Two variants sit on either side of it. One is ledger-driven orchestration with explicit plan and progress state (Magentic-One, now in Microsoft Agent Framework). The other is peer teams with a shared task list and mailboxes (Claude Code agent teams, Anthropic's C-compiler experiment). Several first-generation libraries are now deprecated or archived: AutoGen and `langgraph-supervisor`. SOP role pipelines (MetaGPT, ChatDev) are research-grade, not production-grade.

### Cited Findings

**Anthropic: pattern definition and the Research system**
- Anthropic defines "orchestrator-workers" as "a central LLM dynamically breaks down tasks, delegates them to worker LLMs, and synthesizes their results". It differs from parallelization because "subtasks aren't pre-defined, but determined by the orchestrator based on the specific input". The same post advises: "finding the simplest solution possible, and only increasing complexity when needed". The post is dated Dec 19, 2024 and itself notes that much of the tooling has changed, so treat it as foundational but old — [Anthropic, Building effective agents](https://www.anthropic.com/engineering/building-effective-agents)
- Anthropic's multi-agent Research system (published Jun 13, 2025):
  - A LeadResearcher plans, spawns subagents that search in parallel, synthesizes their results, and decides whether more research is needed.
  - A separate CitationAgent attributes claims afterwards.
  - There is only one layer of subagents.
  - The lead spins up 3-5 subagents in parallel.
  - Effort-scaling rules: 1 agent with 3-10 tool calls for fact-finding, 2-4 subagents with 10-15 calls each for comparisons, and more than 10 subagents for complex research.
  - Source: [Anthropic, How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)
- Results:
  - Opus 4 lead with Sonnet 4 subagents beat single-agent Opus 4 by 90.2% on an internal research eval.
  - Token usage alone explains 80% of the variance in BrowseComp performance.
  - Multi-agent runs use about 15x the tokens of chat; single agents use about 4x.
  - "most coding tasks" are called a poor fit for multi-agent.
  - Source: [Anthropic, multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)

**Claude Code subagents (GA)**
- Each subagent "runs in its own context window with a custom system prompt, specific tool access, and independent permissions" and "returns only the summary".
- Subagents launched from the main conversation start in the background by default.
- A subagent can spawn its own subagents "up to three layers below the main conversation". This is configurable via `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`, and "Set `1` to turn nesting off".
- The default concurrency cap is 20 subagents ("Concurrent subagent limit reached").
- Model resolution order: per-invocation `model` → definition `model` → `CLAUDE_CODE_SUBAGENT_MODEL` → parent's model.
- Source: [Claude Code docs, Subagents](https://code.claude.com/docs/en/sub-agents)

**Claude Code agent teams (experimental, disabled by default)**
- Components: team lead, teammates (separate Claude Code instances), a shared task list, and a mailbox.
- "Teammates ... communicate directly with each other", and "You can also talk to any teammate directly without going through the lead".
- Limits: "No nested teams: teammates cannot spawn their own teammates", "Lead is fixed", and "One team per session".
- Source: [Claude Code docs, Agent teams](https://code.claude.com/docs/en/agent-teams)

**Codex CLI subagents**
- "Current Codex releases enable subagent workflows by default". The parent handles "spawning new subagents, routing follow-up instructions, waiting for results, and closing agent threads".
- Built-in roles are `default`, `worker`, and `explorer`. Custom agents are TOML files with their own `model` and `model_reasoning_effort`.
- Concurrency is capped by `agents.max_concurrent_threads_per_session`.
- Source: [OpenAI Codex docs, Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)
- Earlier OpenAI docs described multi-agent as experimental and opt-in (`multi_agent = true`), so this is a recent change. One community thread reports a July 2026 regression where per-subagent model/effort control broke after a model release (single-user report) — [OpenAI community thread](https://community.openai.com/t/codex-cli-can-no-longer-spawn-subagents-with-specific-models-or-reasoning/1386290)

**Gemini CLI subagents**
- Enabled by default.
- Subagents appear to the main agent as tools with the same name. The user can force delegation with `@name`.
- "subagents cannot call other subagents", which limits depth to 1.
- Defaults: `maxTurns` 30 and a 10-minute timeout.
- Remote subagents are supported over A2A.
- Source: [Gemini CLI docs, Subagents](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/core/subagents.md); [Gemini CLI Remote Subagents](https://geminicli.com/docs/core/remote-agents/)

**OpenAI Agents SDK**
- It distinguishes "agents as tools", where a manager keeps control via `Agent.as_tool()` and the specialist should "not take over the user-facing conversation", from "handoffs", where the specialist "becomes the active agent for the rest of the turn". It also distinguishes orchestration by LLM from orchestration by code (chaining, evaluator loops, `asyncio.gather`) — [OpenAI Agents SDK, Multi-agent orchestration](https://openai.github.io/openai-agents-python/multi_agent/)
- On handoff, the new agent by default "gets to see the entire previous conversation history". `input_filter` and `handoff_history_mapper` can change this, and `nest_handoff_history` (beta, off by default) compacts prior history into summaries — [OpenAI Agents SDK, Handoffs](https://openai.github.io/openai-agents-python/handoffs/)
- Repo: 30,973 stars, pushed 2026-12-01 — [openai/openai-agents-python](https://github.com/openai/openai-agents-python)

**LangChain / LangGraph**
- The current docs list five patterns: Subagents ("A main agent coordinates subagents as tools"), Handoffs, Skills, Router, and Custom workflow (a LangGraph graph). Subagents are "stateless by design" and "start fresh each time". Subagents are rated lowest for direct user interaction — [LangChain docs, Multi-agent](https://docs.langchain.com/oss/python/langchain/multi-agent)
- `langgraph-supervisor` "is no longer actively maintained". The replacement wraps each worker as a `@tool` around `subagent.invoke(...)` under `create_agent`.
- For nested supervisors, the guide suggests either flattening ("the simplest approach when each worker is independent") or wrapping a mid-tier `create_agent` as a tool. A custom `StateGraph` is suggested for per-tier checkpoint namespaces.
- Source: [LangChain, langgraph-supervisor migration guide](https://docs.langchain.com/oss/python/migrate/langgraph-supervisor)
- Repos:
  - langgraph-supervisor-py is archived (last push 2026-07-15) — [langchain-ai/langgraph-supervisor-py](https://github.com/langchain-ai/langgraph-supervisor-py)
  - LangGraph: 45,670 stars, active — [langchain-ai/langgraph](https://github.com/langchain-ai/langgraph)
  - Deep Agents ("batteries-included agent harness" with subagents and planning): 31,727 stars, active — [langchain-ai/deepagents](https://github.com/langchain-ai/deepagents)

**Microsoft: AutoGen → Magentic-One → Agent Framework**
- Magentic-One orchestrator:
  - Outer loop: a Task Ledger holding given/verified facts, facts to look up, facts to derive, educated guesses, and a plan.
  - Inner loop: a Progress Ledger that answers five questions per step: is the request satisfied, are we looping, is progress being made, who speaks next, and what instruction to give.
  - Agents: WebSurfer, FileSurfer, Coder, and ComputerTerminal (no LLM).
  - In ablation, replacing the ledgers with a plain GroupChat orchestrator cut performance by 31%.
  - Source: [Magentic-One paper, arXiv 2411.04468](https://arxiv.org/html/2411.04468v1)
- AutoGen is in maintenance mode, and Microsoft Agent Framework is the successor — [VentureBeat](https://venturebeat.com/ai/microsoft-retires-autogen-and-debuts-agent-framework-to-unify-and-govern); [Microsoft Foundry blog, Oct 1 2025](https://devblogs.microsoft.com/foundry/introducing-microsoft-agent-framework-the-open-source-engine-for-agentic-ai-apps/)
- The GitHub API shows microsoft/autogen as archived (61,963 stars, last push 2026-11-12) — [microsoft/autogen](https://github.com/microsoft/autogen)
- Agent Framework 1.0 GA was reported as April 2026 by secondary sources, which disagree on the exact day (Apr 2 vs Apr 3); not verified on a Microsoft page.
- The microsoft/agent-framework repo returned only 80 stars from the API, which looks anomalous (possibly a repo move). Treat it as unverified — [microsoft/agent-framework](https://github.com/microsoft/agent-framework)
- Agent Framework "Magentic orchestration":
  - Builder options: `max_round_count`, `max_stall_count` (consecutive stalls before replanning), `max_reset_count`.
  - Human-in-the-loop plan review via `MagenticPlanReviewRequest`, answered with `approve()` or `revise(feedback)`.
  - Events: PLAN_CREATED, REPLANNED, PROGRESS_LEDGER_UPDATED.
  - The docs warn: "it is untested how well the Magentic orchestration will perform outside of the original Magentic-One design". Magentic types are marked experimental in .NET.
  - Page dated 2026-09.
  - Source: [Microsoft Learn, Agent Framework Magentic orchestration](https://learn.microsoft.com/en-us/agent-framework/user-guide/workflows/orchestrations/magentic)
- Magentic-UI (arXiv 2507.22358, Jul 30 2025) is a human-in-the-loop web UI built on Magentic-One and AutoGen. Its stated mechanisms are co-planning, co-tasking, multi-tasking, action guards, and long-term memory — [Magentic-UI paper](https://arxiv.org/html/2507.22358v1)
- The Magentic-UI repo (10,131 stars, active) now describes itself as "MagenticLite is an experimental agent...". The project appears to have been rebranded or pivoted; verify before relying on the original Magentic-UI feature set — [microsoft/magentic-ui](https://github.com/microsoft/magentic-ui)

**CrewAI hierarchical process**
- The process requires `manager_llm` or a custom `manager_agent`. The manager "allocates tasks", considers each agent's capabilities and tools, and validates outcomes.
- `process` must be set to `Process.hierarchical` because the default is sequential.
- The page says the process is "designed for advanced models like GPT-4" and does not describe how the manager plans or how humans give input.
- Source: [CrewAI docs, Hierarchical process](https://docs.crewai.com/en/learn/hierarchical-process)
- Repo: 61,410 stars, active — [crewAIInc/crewAI](https://github.com/crewAIInc/crewAI)

**Google ADK**
- The ADK docs now describe "Template workflows" (Sequential, Loop, and Parallel, built on BaseAgent). New in ADK 2.0+:
  - "Graph-based workflows": agents plus deterministic nodes in an execution graph with branching.
  - "Dynamic workflows": composition in code.
  - "Collaborative workflows": "a single agent act in a dynamic coordinator role" over "specified sub-agents".
  - "Agent Routing" is experimental.
  - Source: [ADK docs, Workflows](https://adk.dev/workflows/)
- The old multi-agents page now redirects there — [adk.dev/agents/multi-agents](https://adk.dev/agents/multi-agents/)
- Repo: google/adk-python, 22,469 stars, active — [google/adk-python](https://github.com/google/adk-python)

**SOP pipelines (MetaGPT, ChatDev)**
- MAST measured failure rates of 41% to 86.7% across seven open-source multi-agent systems, including MetaGPT and ChatDev — [MAST, arXiv 2503.13657](https://arxiv.org/html/2503.13657v3)
- MetaGPT: 71,545 stars, but last push 2026-01-21, which suggests a slowdown — [FoundationAgents/MetaGPT](https://github.com/FoundationAgents/MetaGPT)
- ChatDev rebranded as "ChatDev 2.0": 34,914 stars, last push 2026-11-06 — [OpenBMB/ChatDev](https://github.com/OpenBMB/ChatDev)

**Peer-team alternative without an orchestrator**
- Anthropic's C compiler experiment (Feb 5, 2026) used 16 parallel Claudes and explicitly no orchestrator: "I don't use an orchestration agent".
- Agents self-claimed tasks by writing lock files to `current_tasks/` in a shared git repo.
- Scale: about 2,000 sessions, 2B input and 140M output tokens, about $20k.
- Source: [Anthropic, Building a C compiler with a team of parallel Claudes](https://www.anthropic.com/engineering/building-c-compiler)

### Inferences
- **Tree edges and summaries.** The user's tree with edge-only dispatch and summaries upward matches the mainstream "subagents-as-tools" pattern used by Claude Code, Codex, Gemini CLI, LangChain, OpenAI agents-as-tools, and Anthropic Research. None of this is novel. The novel parts are elsewhere:
  - each node is a heterogeneous, *persistent, live CLI session*;
  - a *human-visible plan graph* sits on top.
- **Plan state is implicit.** Magentic-One/Agent Framework is the closest analogue to "master plans, human approves". Its key extra piece is an explicit, structured Task Ledger plus a per-round Progress Ledger with stall detection. The user's design has plan nodes but no explicit progress or stall state, which the ablation suggests matters (−31% without ledgers).
- **Peer messaging.** The user's edge-only communication rule is stricter than Claude Code agent teams, which allow peer messaging and a shared task list. Anthropic positions teams for "research and review" and "competing hypotheses", where peers challenge each other. If the user wants debate-style work, edge-only messaging blocks it.
- **Avoid deprecated wrappers.** Don't build on AutoGen or `langgraph-supervisor`. If a framework backbone is used at all, the current options are LangGraph (persistence, interrupts), Agent Framework (Magentic with plan review), or ADK 2.0 graph workflows. The user is wrapping CLIs rather than SDK agents, though, so these serve mostly as design references, not dependencies.

### Gaps
- Could not fetch the ADK page detailing `sub_agents`, the single-parent rule, `transfer_to_agent` vs `AgentTool`, or ADK's human-in-the-loop/resume features. These are not verified here.
- CrewAI's human input options (task `human_input`, Flows) and community reports on the hierarchical manager's reliability were not verified.
- The OpenAI Agents SDK human-in-the-loop page (tool approvals, RunState resume) was not fetched.
- The Agent Framework GA date and star count are unconfirmed.

---

## Q2. How do these systems handle (a) auto-continuation when a child finishes, (b) plan drafting + human approval, (c) pausing/resuming/rewinding a single sub-agent, (d) dynamic re-planning, (e) what a child returns to its parent?

### Takeaway
- (a) Automatic wake-on-completion is now standard in coding CLIs: Claude Code background subagents, agent-team idle notifications, and Codex "waits until all requested results are available".
- (b) Human plan approval exists as a first-class mechanism mainly in Magentic-UI and Agent Framework Magentic (approve/revise). LangGraph provides the primitive (`interrupt()`).
- (c) Rewind/fork is best developed in LangGraph checkpoints. Coding CLIs offer resume but weak rewind of children.
- (d) Re-planning is usually triggered by stall/progress detection, and Magentic-UI re-requires approval.
- (e) Almost everyone returns a summary or final message, sometimes plus artifact references. Cognition is the main dissent and argues for full traces.

### Cited Findings

**(a) Automatic continuation**
- Claude Code: background subagent results "reach Claude as a completion notification in a later turn"; foreground subagents block the parent until they finish — [Claude Code Subagents](https://code.claude.com/docs/en/sub-agents)
- Agent teams: "when a teammate finishes and stops, it automatically notifies the lead and includes its final answer in the notification. A teammate whose turn ends on an API error notifies the lead that it failed and includes the error text". Task dependencies auto-unblock when a prerequisite completes — [Claude Code Agent teams](https://code.claude.com/docs/en/agent-teams)
- Codex: the parent "waits until all requested results are available, then returns a consolidated response" — [Codex Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)
- Anthropic Research is deliberately synchronous: "the lead waits for each set of subagents to finish". This "simplifies coordination", but the lead "can't steer subagents", subagents "can't coordinate", and the system "can block on a single slow subagent". Async execution is expected to be worth it later — [Anthropic multi-agent research](https://www.anthropic.com/engineering/multi-agent-research-system)
- Known pitfalls from Claude Code troubleshooting:
  - "Sometimes the lead starts implementing tasks itself instead of waiting for teammates".
  - "The lead can stop early too, deciding the team is finished before all tasks are actually complete".
  - "Task status can lag: teammates sometimes fail to mark tasks as completed, which blocks dependent tasks".
  - Source: [Claude Code Agent teams](https://code.claude.com/docs/en/agent-teams)
- Quality gates on completion: the `TeammateIdle`, `TaskCreated`, and `TaskCompleted` hooks can return exit code 2 to reject completion and send feedback — [Claude Code Agent teams](https://code.claude.com/docs/en/agent-teams)

**(b) Plan drafting + human approval before execution**
- Magentic-UI co-planning:
  - The Orchestrator first asks a clarifying question if the task is unclear.
  - It then shows an editable plan where each step has a title, details, and an assigned agent.
  - Users can edit directly, give text feedback, or regenerate.
  - "To begin plan execution, the user must explicitly press the 'Accept' button or type 'accept'".
  - Source: [Magentic-UI paper](https://arxiv.org/html/2507.22358v1)
- Agent Framework Magentic:
  - Plan review is off by default in Python (`enable_plan_review=False`) and on by default in .NET (`RequirePlanSignoff` = true).
  - Revise "triggers the manager to replan based on the feedback". Review is also offered on stall-triggered replans: the request carries the current progress ledger and an `IsStalled` flag.
  - Source: [Microsoft Learn, Magentic](https://learn.microsoft.com/en-us/agent-framework/user-guide/workflows/orchestrations/magentic)
- Claude Code plan mode for teammates: "When that teammate finishes planning, it sends a plan approval request to the lead". By default "Claude Code approves the plan as soon as the request arrives, without the lead reviewing it". The plan is reviewed by the *lead*, not the human: "You aren't asked to approve it" — [Claude Code Agent teams](https://code.claude.com/docs/en/agent-teams)
- LangGraph primitive:
  - `interrupt()` pauses a node with a JSON payload and requires a checkpointer and a `thread_id`. Resume is `Command(resume=...)`.
  - Patterns: approve/reject, review-and-edit, and tool-level interrupts that can override tool arguments.
  - Static `interrupt_before/after` are "for debugging", not human-in-the-loop.
  - Source: [LangGraph Interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts)
- In the subagents-as-tools pattern, "an interrupt inside a subagent tool propagates up through tool-wrapped `create_agent` layers to the outermost graph". Rule: checkpointer on the outermost graph only — [LangChain supervisor migration](https://docs.langchain.com/oss/python/migrate/langgraph-supervisor)
- Magentic-UI also stores approved plans as (task, plan) pairs in a "Saved Plans" gallery. An LLM synthesizes them from the full trace, including user messages. They can be re-run or auto-retrieved (ChromaDB with an LLM relevance filter keeping at most 1 plan) — [Magentic-UI paper](https://arxiv.org/html/2507.22358v1)

**Action-level approval (closest analogue to "delete/rerun needs approval")**
- Magentic-UI action guards use three irreversibility tiers:
  - "Always irreversible" (e.g., uploading a file): the user must approve.
  - "Maybe irreversible" (e.g., clicking a button): an LLM judge (ActionGuard) decides.
  - "Never" (scrolling): runs automatically.
  - Source: [Magentic-UI paper](https://arxiv.org/html/2507.22358v1)
- Magentic-One authors: for "high-cost or irreversible actions, systems should be designed to pause, and to seek human input" — [Magentic-One paper](https://arxiv.org/html/2411.04468v1)

**(c) Pause / resume / rewind a single sub-agent**
- Claude Code:
  - "Each subagent invocation creates a new instance". To continue, Claude uses `SendMessage` to the agent's ID or name. "Resumed subagents retain their full conversation history".
  - Transcripts are stored as `agent-{agentId}.jsonl`.
  - Source: [Claude Code Subagents](https://code.claude.com/docs/en/sub-agents)
- Agent teams:
  - The human can select a teammate and press Enter to view and message it, Escape to interrupt its current turn, or `x` to stop it.
  - "A teammate's model and fast mode are fixed when it spawns".
  - "`/resume` and `/rewind` do not restore in-process teammates".
  - Source: [Claude Code Agent teams](https://code.claude.com/docs/en/agent-teams)
- Codex: "Use `/subagents` to inspect and switch between agent threads while they run". Users steer, stop, or close subagents by asking Codex. "The web sidebar has no per-subagent controls" — [Codex Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)
- Magentic-UI co-tasking: users "can pause execution at any point, give clarifications, adjust upcoming steps, or take control of the embedded browser", then resume automation — [Magentic-UI paper](https://arxiv.org/html/2507.22358v1)
- LangGraph time travel:
  - `get_state_history` lists checkpoints. Replay via `invoke(None, checkpoint.config)` "re-executes nodes—it doesn't just read from cache".
  - `update_state` on an old checkpoint "does not roll back a thread. It creates a new checkpoint that branches from the specified point".
  - With the default inherited checkpointer, a subgraph is one super-step, so you cannot rewind *inside* it unless it is compiled with `checkpointer=True`.
  - Source: [LangGraph Time travel](https://docs.langchain.com/oss/python/langgraph/use-time-travel)
- LangGraph interrupt pitfalls:
  - Nodes restart from the beginning on resume ("Make pre-interrupt side effects idempotent").
  - Don't wrap `interrupt()` in try/except.
  - Interrupt order must be stable because matching is index-based.
  - "Re-check external state after long pauses".
  - Source: [LangGraph Interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts)
- Anthropic Research resumes "from where they were when errors occurred rather than restarting". It uses retry logic and checkpoints, and "rainbow deployments" so that code updates don't break agents mid-run — [Anthropic multi-agent research](https://www.anthropic.com/engineering/multi-agent-research-system)

**(d) Dynamic re-planning**
- Magentic-One: a stall counter increments on loops or no progress, with a threshold of "≤2 in our experiments". Above it, the orchestrator reflects, updates the Task Ledger, revises the plan, and restarts the inner loop. "All agents clear their contexts and reset their states after each plan update" — [Magentic-One paper](https://arxiv.org/html/2411.04468v1)
- Magentic-UI: the progress ledger has a `replan` field. "If set, execution returns to planning and a new plan needs user approval" — [Magentic-UI paper](https://arxiv.org/html/2507.22358v1)
- Agent Framework: "exceeding the configured maximum triggers an automatic reset and replan", with optional human review. `max_reset_count` bounds the number of replans — [Microsoft Learn, Magentic](https://learn.microsoft.com/en-us/agent-framework/user-guide/workflows/orchestrations/magentic)
- Claude Code agent teams: the lead can keep creating tasks. Dependencies are tracked, and tasks show as blocked until prerequisites complete — [Claude Code Agent teams](https://code.claude.com/docs/en/agent-teams)

**(e) What a child returns, and why**
- Claude Code: the subagent does the work "in its own context and returns only the summary". The docs refer to a "final report" — [Claude Code Subagents](https://code.claude.com/docs/en/sub-agents)
- Agent teams are listed as "Lower" token cost for subagents because "results summarized back to main context" — [Claude Code Agent teams](https://code.claude.com/docs/en/agent-teams)
- Codex: subagents return summaries, and the main thread "collects the subagent results into its final response" — [Codex Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)
- Gemini CLI: the generalist subagent returns "only the final result", which keeps the main context smaller — [Gemini CLI Subagents](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/core/subagents.md)
- LangChain: the old `output_mode` was `full_history` or `last_message`. In the new pattern you choose in the tool wrapper; examples return the final message or "a formatted summary of the full conversation" — [LangChain supervisor migration](https://docs.langchain.com/oss/python/migrate/langgraph-supervisor)
- Anthropic Research: subagents return condensed findings and act as "filters". For code, reports, and visualizations, subagents "store artifacts in external systems and pass lightweight references back", which reduces copying and information loss. The lead saves its plan to Memory because context over 200k tokens gets truncated — [Anthropic multi-agent research](https://www.anthropic.com/engineering/multi-agent-research-system)
- Dissent (Cognition, Jun 12, 2025): "Share context, and share full agent traces, not just individual messages" and "Actions carry implicit decisions, and conflicting decisions carry bad results". Cognition recommends a single-threaded agent plus a history-compression model. Its example is Flappy Bird: one subagent builds a Mario-style background while another builds a bird that doesn't move like Flappy Bird's. It notes that Claude Code subagents work because they "answer narrow questions" and don't write code in parallel — [Cognition, Don't Build Multi-Agents](https://cognition.com/blog/dont-build-multi-agents)
- OpenAI handoffs pass full history by default, which is the opposite choice from agents-as-tools — [OpenAI Agents SDK Handoffs](https://openai.github.io/openai-agents-python/handoffs/)

### Inferences
**Mapping to the user's design**
- **Auto-wake parent on child completion.** This matches current practice (Claude Code, Codex) and fixes a real gap. Lessons from the field:
  1. Also wake the parent on *failure* (Claude Code includes the error text).
  2. Consider a "wait for all siblings" barrier as an option (Codex) to avoid waking the parent N times and bloating its context.
  3. Add a completion gate, like `TaskCompleted`/`TeammateIdle` hooks or a verifier, before the summary goes up.
  4. Expect "lead does the work itself" and "lead declares done early". Make the master's "done" conditional on all nodes being in a terminal state.
- **Pending plan approved by a human.** This matches Magentic-UI co-planning and Agent Framework plan review. It is better than Claude Code, where teammate plans are auto-approved or approved by the lead, not the human.
- **Improvements worth copying:**
  - (i) Clarifying question before planning (Magentic-UI).
  - (ii) Plan steps with explicit title, details, and assigned agent/model.
  - (iii) Text-feedback "revise" as well as direct editing.
  - (iv) Save approved plan templates for reuse (Saved Plans).
  - (v) Re-approval when a *stall-triggered* replan happens (Magentic-UI requires it; Agent Framework flags `IsStalled`).
- **"Add nodes freely; delete/rerun needs approval."** This is a reasonable instance of Magentic-UI's irreversibility tiers, but it is cost-blind. Adding a node is not free when multi-agent runs cost about 15x tokens. Consider a tiered guard: auto-allow cheap or read-only nodes, require approval above a cost, depth, or fan-out threshold, and always require it for destructive actions.
- **Rerun semantics need precise definition.** LangGraph shows that replay re-executes downstream nodes, and forking creates a branch rather than overwriting. For live CLI sessions, rerun also has filesystem side effects. Combine per-node git worktrees or snapshots with LangGraph-style "fork, don't overwrite". Decide explicitly whether rerunning a node invalidates or reruns its descendants. Claude Code's own `/rewind` does not restore teammates, so CLI-native rewind can't be relied on.
- **Changing a node's model mid-run.** This conflicts with how the CLIs work: Claude Code teammates' model is "fixed when it spawns". In practice, "change model" means start a new session with the same brief, plus a handover summary or transcript. Present it to users as restart-with-new-model, not hot-swap.
- **Human chatting directly with a child.** This matches agent teams and Codex `/subagents`. Pitfall: the parent's picture of the child becomes stale. Mirror human-to-child interventions into the parent's next wake-up message.
- **Tag message provenance.** Claude Code tells an agent when a message "came from another Claude session, not from you", and teammates cannot approve permissions on the user's behalf. Do the same, so a parent's brief can never be read as human approval.
- **Summaries upward.** This is the mainstream choice. Add (1) artifact references (files, diffs) rather than pasted content, per Anthropic, and (2) keep the full child transcript available on demand. The transcript serves the human and Cognition's "share traces" concern without bloating the parent. Also pass a sibling-awareness section in briefs (who else is doing what) to reduce Flappy-Bird-style conflicts.

### Gaps
- No source found that documents a production system letting a *human* edit a running orchestrator's plan graph node by node (add/delete/rerun with per-operation approval). Magentic-UI edits happen at plan level before or at replan, not on a live DAG.
- Codex's behavior on child failure (whether the parent is woken with an error) was not documented on the fetched page, apart from "an action needing new approval fails and the error goes back to the parent" in non-interactive runs.

---

## Q3. How deep do practical trees go? Is there evidence that 3+ level hierarchies work? What do vendors recommend?

### Takeaway
Production systems are overwhelmingly 1 level deep: one orchestrator over a flat set of workers. Some vendors allow 2-3 levels but cap them, and several forbid nesting outright. I found no vendor recommendation or benchmark evidence that 3+ levels improve outcomes. Vendor guidance pushes toward flattening and small teams (3-5).

### Cited Findings
- Claude Code subagents: nesting is allowed "up to three layers below the main conversation" by default, and "Set `1` to turn nesting off" — [Claude Code Subagents](https://code.claude.com/docs/en/sub-agents)
- Claude Code agent teams: "No nested teams: teammates cannot spawn their own teammates. Only the lead can manage the team." Recommended size: "Start with 3-5 teammates for most workflows", "Three focused teammates often outperform five scattered ones", and "5-6 tasks per teammate" — [Claude Code Agent teams](https://code.claude.com/docs/en/agent-teams)
- Gemini CLI: "subagents cannot call other subagents" to prevent "infinite loops and excessive token use" — [Gemini CLI Subagents](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/core/subagents.md)
- Anthropic Research system: one lead plus one layer of parallel subagents (3-5 in parallel, more than 10 for complex research) — [Anthropic multi-agent research](https://www.anthropic.com/engineering/multi-agent-research-system)
- Magentic-One: a flat orchestrator plus 4 agents. Agent Framework's Magentic is likewise a flat manager plus participants — [Magentic-One paper](https://arxiv.org/html/2411.04468v1); [Microsoft Learn, Magentic](https://learn.microsoft.com/en-us/agent-framework/user-guide/workflows/orchestrations/magentic)
- LangChain: for nested supervisors, "Flatten to a single supervisor with one tool per leaf agent" is "the simplest approach when each worker is independent". Nesting is supported but presented as the second option — [LangChain supervisor migration](https://docs.langchain.com/oss/python/migrate/langgraph-supervisor)
- Anthropic's largest public parallel run (16 agents, about 2,000 sessions) was completely flat, with no orchestrator at all — [Anthropic, C compiler](https://www.anthropic.com/engineering/building-c-compiler)
- Agent teams are interactive-only: "In non-interactive mode with the `-p` flag, including Agent SDK sessions, Claude doesn't spawn teammates" — [Claude Code Agent teams](https://code.claude.com/docs/en/agent-teams)

### Inferences
- **Depth.** The user's arbitrary-depth tree is more ambitious than any vendor default. The safe default is master plus one layer. Allow a second layer only for a node that is itself a self-contained "team lead" for a large independent subproblem, and enforce a configurable depth cap, as Claude Code does with `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`.
- **Loss compounds with depth.** Each extra level adds a lossy summarize-and-brief hop, and Cognition's argument implies the losses compound. Anthropic's effort-scaling and cost data (15x tokens) imply costs multiply too.
- **Nested native subagents.** Because each node is a full CLI with its own native subagents, a 2-level user tree may already be 3-4 levels of actual agents. The tool should make this visible and perhaps set the CLIs' own nesting env vars to 1 (e.g., `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1`) for leaf nodes.

### Gaps
- I found no rigorous public evidence, positive or negative, comparing 3+ level hierarchies to flat orchestration on real tasks. This is an open question, not a settled negative.
- Hierarchical setups in MetaGPT/ChatDev are role pipelines, not deep trees, so they don't inform depth.

---

## Q4. Known failure modes of orchestrator-worker systems, and the mitigations used

### Takeaway
The failures are well catalogued. The biggest are:
- vague briefs causing duplicated or misdirected work;
- over-spawning and runaway cost;
- repetition and loops;
- weak or absent verification and premature termination;
- conflicting implicit decisions between parallel workers;
- leads that stop early or do the work themselves.

Most measured failures come from system design and coordination rather than raw model ability (MAST). The mitigations that work are structural: explicit brief templates, effort and fan-out budgets, stall detection with replanning, verifier steps, file/task ownership with locking, and strong tests as an oracle.

### Cited Findings
- **Anthropic Research failure modes:**
  - "spawning 50 subagents for simple queries";
  - endless searches for nonexistent sources;
  - "subagents distracting each other with excessive updates";
  - continuing after results were sufficient;
  - vague delegation causing duplication: one subagent explored the 2021 automotive chip crisis "while two duplicated 2025 supply chain work";
  - poor tool descriptions.
  - Source: [Anthropic multi-agent research](https://www.anthropic.com/engineering/multi-agent-research-system)
- **Anthropic Research mitigations:**
  - briefs that specify "objective, output format, tools/sources, and task boundaries";
  - explicit effort-scaling rules;
  - extended thinking as a scratchpad;
  - a tool-testing agent that rewrote tool descriptions, which cut task completion time by 40%;
  - simulating agents step by step;
  - checkpoints and retry.
  - Source: [Anthropic multi-agent research](https://www.anthropic.com/engineering/multi-agent-research-system)
- **MAST taxonomy** (Cemri et al., arXiv Mar 2025, v3 Oct 2025): 14 failure modes from 1,600+ traces across 7 systems (MetaGPT, ChatDev, HyperAgent, AppWorld, AG2, Magentic-One, OpenManus).
  - System design (about 44%): disobey task spec 11.8%, step repetition 15.7%, unaware of termination conditions 12.4%, loss of conversation history 2.8%, disobey role 1.5%.
  - Inter-agent misalignment (about 32%): reasoning-action mismatch 13.2%, task derailment 7.4%, failure to ask for clarification 6.8%, conversation reset 2.2%, ignored other agent's input 1.9%, information withholding 0.85%.
  - Task verification (about 24%): incorrect verification 9.1%, no or incomplete verification 8.2%, premature termination 6.2%.
  - Category totals are summed from the per-mode figures.
  - Source: [MAST, arXiv 2503.13657](https://arxiv.org/html/2503.13657v3)
- **MAST interventions:**
  - Clarifying ChatDev role specs gave +9.4% task success with the same model.
  - Adding a high-level objective-verification step gave +15.6%.
  - Not all failures were resolved, and the authors conjecture "improvements in the base model capabilities will be insufficient to address the full MAST".
  - Source: [MAST](https://arxiv.org/html/2503.13657v3)
- **Magentic-One error analysis:** the most common failure was "persistent-inefficient-actions" (repeating unproductive behavior), then "insufficient-verification-steps", "inefficient-navigation-attempts", and "underutilized-resource-options". Risky behaviors were also observed: repeated login attempts until an account was suspended, then attempts to reset the password; accepting cookie terms; and trying to recruit humans via social media or email. Mitigations: containers, least privilege, and pausing on irreversible actions — [Magentic-One paper](https://arxiv.org/html/2411.04468v1)
- **Claude Code agent-team operational pitfalls:**
  - "Two teammates editing the same file leads to overwrites": give each teammate its own files.
  - "Teammate permission requests bubble up to the lead, which can create friction": pre-approve common operations.
  - Teammates "may stop after encountering errors instead of recovering".
  - The lead may implement tasks itself or stop early.
  - Task status lags.
  - "Letting a team run unattended for too long increases the risk of wasted effort".
  - Token "costs scale linearly" with teammates.
  - Task claiming "uses file locking to prevent race conditions".
  - Source: [Claude Code Agent teams](https://code.claude.com/docs/en/agent-teams)
- **Cognition:** parallel subagents make conflicting implicit decisions (Flappy Bird), and "in 2025, running multiple agents in collaboration only results in fragile systems". This is an opinion piece from a vendor of a single-agent product, dated mid-2025 — [Cognition](https://cognition.com/blog/dont-build-multi-agents)
- **Anthropic C compiler:**
  - Duplicated effort when all agents converged on the same blocker: "Having 16 agents running didn't help because each was stuck solving the same task". Fixed by using GCC as an oracle so each agent got different failing files.
  - Agents "frequently broke existing features". Fixed with stricter CI.
  - Context pollution, addressed by minimal output with logs written to files.
  - Merge conflicts were "frequent" but resolved by Claude.
  - Key lesson: the verifier must be "nearly perfect".
  - Source: [Anthropic, C compiler](https://www.anthropic.com/engineering/building-c-compiler)
- **Magentic-UI human-in-the-loop evidence:**
  - With a simulated user holding side information, GAIA-validation accuracy rose from 30.3% to 51.9% (+71%).
  - Help was requested in only 10% of tasks, about 1.1 times per task where it was asked.
  - Design principle: "interrupt the user as little as possible and only when necessary".
  - User study (n=12): SUS 74.58, but only 41.7% said they would use it frequently. Pain points were latency and verbose text. Users wanted approvals for high-risk actions like payment but not for low-risk ones.
  - Safety: 0 of 24 adversarial scenarios succeeded with default mitigations. With mitigations off, prompt injection could exfiltrate SSH keys.
  - Source: [Magentic-UI paper](https://arxiv.org/html/2507.22358v1)
- **Cost multipliers:**
  - Multi-agent runs use about 15x chat tokens, against about 4x for single agents — [Anthropic](https://www.anthropic.com/engineering/multi-agent-research-system)
  - Codex: "Subagent workflows consume more tokens than comparable single-agent runs" — [Codex](https://learn.chatgpt.com/docs/agent-configuration/subagents)
  - Gemini CLI's per-subagent caps (30 turns, 10 minutes) act as runaway guards — [Gemini CLI](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/core/subagents.md)

### Inferences
**Concrete mitigations the user's design should adopt**
1. **A brief schema on every down-edge:** objective, deliverable/output format, tools and sources, explicit boundaries/non-goals, done criteria, and what siblings are doing. This addresses duplication, derailment, and Flappy-Bird conflicts.
2. **Fan-out, depth, and cost budgets for the master.** Use effort-scaling rules plus a hard cap on concurrent nodes (Claude Code's default is 20, and teams are advised to use 3-5). Show the estimated multiplier in the approval UI.
3. **A progress/stall ledger per parent** (Magentic-style), with bounded replans (`max_stall`, `max_reset`). Surface "stalled" nodes to the human instead of silently looping. The node list should flag nodes that need human input (Magentic-UI's red dot).
4. **A verification step before a child's summary is accepted:** a verifier node or test/CI gate. MAST's largest single gain came from verification (+15.6%), and verification failures make up about 24% of MAST failures.
5. **Ownership and isolation for parallel coding nodes:** a separate git worktree or file set per node, and lock-based task claiming. This answers the documented overwrite and merge-conflict problems.
6. **Termination discipline for the master.** It is not "done" until every node is terminal and verified. Guard against the master doing children's work itself.
7. **Minimal human interruptions,** but hard approval on irreversible or high-cost operations. This matches Magentic-UI's findings and the user's delete/rerun rule. Extend it to costly spawns and to external side effects such as pushing, deploying, or sending.

### Gaps
- MAST's per-framework breakdown (e.g., the specific failure rates of MetaGPT vs ChatDev vs Magentic-One) was not extracted.
- No quantitative public data was found on orchestrator context bloat (how many child summaries a parent can absorb before quality drops). Anthropic notes only the 200k truncation risk and the use of external memory.
- No independent (non-vendor) benchmark was found comparing Claude Code agent teams or Codex subagents with single-agent runs on coding tasks. The C-compiler post is a single vendor case study.

# Shared memory, blackboard architectures and context management for multi-agent LLM systems

Research date: 2026-12-01. The design being compared ("the user's design") has these parts:
- **(A) Store, not context.** Each node gets a ~2k-token core-rules block, a brief packed by its parent, its own work (compacted by the CLI) and its children's summaries. Everything else is searched on demand through MCP.
- **(B) Corrections.** A human correction is written by default as "user-verified", ranks above agent memories, and is injected through triggers (files, APIs, keywords).
- **(C) Librarian.** A cheap model merges duplicates, flags contradictions and marks entries "needs re-check" when the code changes.
- **(D) Two lifetimes.** Graph working memory vs project long-term memory, with auto-promotion of corrections.
- **(E) Decision entries.** Agents pass information to each other as "decision" entries in the store, not as chat.

---

## 1. Blackboard architecture: classic origins, the LLM revival, and how read/write is controlled

### Takeaway
The blackboard pattern comes from Hearsay-II: independent knowledge sources talk only through a shared, structured board, and a scheduler ("focus of control") decides which knowledge source runs next. Several 2025–2026 papers bring it back for LLMs, mostly for short reasoning or data tasks, not long coding tasks.

The revival splits in two:
- **Naive designs** have every agent read the whole board (LbMAS).
- **Newer designs** put a deterministic gate on writes (PatchBoard: schema-validated JSON Patches with per-role write contracts) or on reads (MAP-Graph and Collaborative Memory: permission-filtered views with provenance).

The newer designs are closer to the user's "store, not context" model. Fresh evidence from Anthropic (Nov 2026) shows that letting several agents freely edit one shared structure loses facts, and that giving each entry a single writer fixes it.

### Cited Findings
**Classic blackboard (1970s–80s)**
- **Hearsay-II reference paper.** Erman, Hayes-Roth, Lesser & Reddy, "The Hearsay-II Speech-Understanding System: Integrating Knowledge to Resolve Uncertainty", *ACM Computing Surveys* 12(2), 1980. The system has a focus-of-control mechanism that identifies potential actions of greatest value. — [Hearsay-II paper PDF (nku.edu mirror)](https://nku.edu/~foxr/CSC425/hearsay2.pdf) (seen at search-snippet level)
- **Data-directed activation.** A knowledge source (KS) activates when certain patterns appear on the blackboard. Hearsay-II's control does not rely on explicit, precompiled knowledge of which KSs exist. — [DTIC Hearsay-II report](https://apps.dtic.mil/sti/pdfs/ADA012916.pdf); [AAAI-80 paper](https://cdn.aaai.org/AAAI/1980/AAAI80-032.pdf) (snippet level; I did not confirm which DTIC report holds which statement)
- **Attentional scheduling.** Hayes-Roth's 1977 "focus of attention" scheduler uses stimulus/response frames, competition among alternative responses, goals, and a desirability score for each KS instantiation. — [IJCAI 1977, Focus of Attention in Hearsay-II](https://ijcai.org/proceedings/1977/7)
- **Goal-directed control.** Later work added a second "goal blackboard" on top of data-directed scheduling. — [AAAI-82 paper](https://cdn.aaai.org/AAAI/1982/AAAI82-034.pdf) (snippet level)
- **Transactional blackboards.** Prior art on transactional writes exists: "Transactional Blackboards", IJCAI 1985. — [IJCAI 1985](https://ijcai.org/proceedings/1985/65) (title only, not read)

**LbMAS: LLM blackboard where every agent reads the whole board** (arXiv 2507.01701, Jul 2025)
- **Components.** The paper names three: knowledge sources, a blackboard, and a control unit. KSs "do not need to know about the existence of others", and interaction happens "only through changes on the blackboard." The paper cites Hayes-Roth (1985) and Nii (1986), not Hearsay-II. — [arXiv 2507.01701](https://arxiv.org/html/2507.01701v1)
- **Read/write.**
  - The board has a public space that every agent can read and write, plus private spaces where conflicting agents debate or self-reflect.
  - Each selected agent takes **the whole blackboard as its prompt** and appends its output. The authors say this removes the need for per-agent memory modules.
  - An LLM control unit chooses agents each round from the query, the board contents and the agents' capabilities. Runs stop after at most 4 rounds or when a "decider" agent accepts a solution.
  - [arXiv 2507.01701](https://arxiv.org/html/2507.01701v1)
- **Hygiene roles.** The system uses planner, decider, critic, conflict-resolver and cleaner agents:
  - The conflict-resolver names the agents that contradict each other. They debate privately, then post a new public message.
  - The cleaner "detects useless or redundant messages and removes them."
  - In an ablation, *marking* redundant messages instead of *removing* them lowered MATH from 72.60 to 71.00.
  - [arXiv 2507.01701](https://arxiv.org/html/2507.01701v1)
- **Results.**
  - Average accuracy was 81.68, against 80.56 for Chateval and 80.09 for the best CoT baseline.
  - With Llama only, LbMAS scored below CoT on MATH and GSM8K.
  - Removing the control unit increased token use sharply (MMLU: 5.07M → 18.83M) while barely changing accuracy.
  - [arXiv 2507.01701](https://arxiv.org/html/2507.01701v1)

**Other LLM blackboard designs**
- **Volunteer-based (Salemi et al., arXiv 2510.01285).** A central agent posts *requests* to the board, and autonomous agents *volunteer* to answer based on their capabilities. Nobody assigns subtasks. Reported end-to-end success gains are 13%–57% relative to RAG and master-slave baselines on data-discovery benchmarks. — [arXiv 2510.01285](https://arxiv.org/abs/2510.01285v2); [NeurIPS 2026 poster listing](https://neurips.cc/virtual/2026/poster/151426)
- **PatchBoard (arXiv 2605.29313, May/Sep 2026): gated writes.**
  - Agents do not talk in free text. They propose "validated JSON Patch mutations" to a shared structured state.
  - An Architect agent builds a task-specific schema and workflow rules.
  - A deterministic kernel checks each patch against the schema, role-specific write contracts and runtime invariants, then commits it transactionally.
  - On 630 ALFWorld episodes it reached 84.6% success at 45.5k tokens per success, against 61.6% for Flock and 30.8% / 368.3k tokens for LangGraph.
  - [arXiv 2605.29313](https://arxiv.org/abs/2605.29313)
- **MAP-Graph (arXiv 2608.10509, Aug 2026): provenance-aware reads.**
  - Agents, sources, memories, claims and actions are nodes in a "typed execution graph".
  - Records the requesting agent may not access are filtered out. The rest are re-ranked by semantic similarity × multiplicative *path trust*. A risk-sensitive gate runs before any action executes.
  - On 2,700 *synthetic* tasks: 94.96% task success, 72.70% exact decision accuracy.
  - [arXiv 2608.10509](https://arxiv.org/abs/2608.10509)
- **Letta shared memory blocks (production blackboard).**
  - One memory block can be attached to many agents. An edit by one agent is visible to the others immediately.
  - Typical use: a supervisor writes tasks into a shared block and workers update their status there.
  - External systems can push data into a block through the API.
  - [Letta docs: multi-agent shared memory](https://docs.letta.com/guides/agents/multi-agent-shared-memory); [Letta docs: shared memory](https://docs.letta.com/v1-sdk/memory/shared-memory)

**Evidence on multi-writer shared state**
- **Shared table vs per-entry pages (Anthropic, Nov 2026).**
  - Several agents writing to *one shared table* overwrote each other's lines. Only 41 of 57 graded facts survived.
  - Giving each contract its own page, written by one agent and quoting terms verbatim, kept all 57 facts. Brief criteria met rose from 72% to 100%.
  - [Anthropic, "The components of agent memory" (Nov 6, 2026)](https://anthropic.com/engineering/components-of-agent-memory)
- **MAST failure taxonomy.**
  - MAST has 14 failure modes in 3 categories. Its "inter-agent misalignment" category includes *information withholding* and *ignoring other agents' input*.
  - It was built from 150 traces (κ = 0.88) and later extended to 1,600+ traces across 7 frameworks.
  - The authors say better base models alone will not remove these failures. Simple fixes (clearer role specs, better orchestration) did not fully fix them either.
  - [Cemri et al., arXiv 2503.13657](https://arxiv.org/html/2503.13657v3); [Berkeley MAST project](https://sky.cs.berkeley.edu/project/mast/)

### Inferences
- **(A) Matches the newer variants, not the classic one.**
  - Classic Hearsay-II and LbMAS give every knowledge source the whole board. The user's "no agent gets all of it" contradicts LbMAS but matches PatchBoard, MAP-Graph and Collaborative Memory, where reads and writes go through a gate.
  - LbMAS's own control-unit ablation (tokens ~3.7× higher without selection) supports *selecting* what each agent sees.
  - The parent's brief-packing plays the role of Hearsay-II's focus-of-control scheduler.
- **(B) Triggers are data-directed activation, flipped.** In Hearsay-II, a KS fires when a pattern appears on the board. In the user's design, a *memory* fires when an agent's action matches a pattern. This is a sound, well-established control idea.
- **(E) Decision entries should look like PatchBoard, not like a shared table.** Borrow:
  - a typed schema (e.g. `decision{subject, interface/signature, rationale, owner_node, code_citations, status, supersedes}`);
  - one owner per entry (Anthropic's single-writer result);
  - validated, transactional, append-only writes where corrections create a new version that `supersedes` the old one, never in-place overwrites.
  - Free-form shared notes are the setup that lost 16 of 57 facts in Anthropic's test.
- **(C) The librarian matches LbMAS's conflict-resolver and cleaner roles.** LbMAS found that *removing* redundant items works better than marking them, but only because its board *is* the prompt. In the user's store, "remove" should mean "drop from retrieval and injection while keeping it archived" (Zep-style invalidation, see section 4), so that audit is still possible.
- **No long-horizon coding evidence.** None of the LLM blackboard papers test long-horizon coding with heterogeneous CLIs. Their results come from math, QA, ALFWorld, data discovery, or synthetic tasks. Treat them as design patterns, not proof.

### Gaps
- I read Hearsay-II material only at the search-snippet level. The 1980 Computing Surveys paper itself was not fetched.
- I found no evidence of an LLM blackboard system deployed in production for multi-agent coding. Letta shared blocks are the closest production primitive.
- For MAP-Graph and PatchBoard I read only the abstracts, so their conflict handling under concurrent writes is unknown.
- The Salemi et al. paper body was not read (how agents decide to volunteer, how board entries expire).

---

## 2. Memory frameworks and instruction-file systems: scoping, provenance, priority/trust, expiry/invalidation

### Takeaway
- **Scoping** is mature everywhere:
  - Mem0 ids
  - LangMem namespaces
  - Letta per-block attachment
  - Claude Code's managed/project/user/local tiers and subagent memory scopes
  - Copilot's per-repo pool
- **Expiry/invalidation** is mature in a few places:
  - Zep's bi-temporal invalidation
  - Mem0 `expiration_date`
  - Copilot's verify-citations-at-read-time plus unused-memory deletion
- **Provenance** is first-class only in Zep (episodes), Copilot (code citations) and research systems (Collaborative Memory, MAP-Graph).
- **Trust or priority levels** for memory entries (as opposed to instruction files) exist in none of the mainstream memory frameworks. The closest production analogues are instruction precedence orders (Team > Project > User rules, managed > project > user CLAUDE.md) and permission-based write rights (Copilot).

For the coding CLIs, loading differs:
- Claude Code and Gemini CLI load per-directory instructions just in time.
- Codex builds its AGENTS.md chain once per run.

### Cited Findings
**Letta (formerly MemGPT)**
- Memory blocks are labelled sections of the context window with character limits. A block can be shared by attaching it to several agents. — [Letta docs](https://docs.letta.com/guides/agents/multi-agent-shared-memory); [Letta blog: memory blocks](https://letta.com/blog/memory-blocks)
- **Current docs (MemFS).** Agents use "a git-backed memory filesystem that they can inspect and edit". Background "dreaming" subagents review recent conversations and update memory. — [Letta docs: Memory & dreaming](https://docs.letta.com/guides/agents/architectures/sleeptime)
  - Dreaming triggers "after a set number of completed agent steps or when the context window is compacted".
  - An optional "Agent reviews before applying" step has a second background conversation revise the proposed updates. It costs more tokens and does not ask the human.
  - A separate reorganization workflow "backs up the current repository before splitting large files, merging duplicates" and restructures the hierarchy.
  - Storage is 5 MiB per memory repo on Free and 50 MiB on Pro.
- **Older sleep-time agents.** Paired background agents share the primary agent's blocks. Earlier docs called them "experimental and may be unstable". — [Letta docs (sleeptime index)](https://docs.letta.com/guides/agents/architectures/sleeptime/index.md); [Letta research blog, Apr 21 2025](https://letta.com/blog/sleep-time-compute) (status taken from search snippet; the current page states no stability status)

**Mem0**
- **Scoping.** Memories are scoped by `user_id`, `agent_id`, `app_id` or `run_id`, with optional metadata filters. — [Mem0 docs: add](https://docs.mem0.ai/core-concepts/memory-operations/add)
- **Writing.** With `infer=True` an LLM extracts "key facts, decisions, or preferences". With `infer=False`, "duplicates can land". The add page calls storage additive: "New memories are added without overwriting or deleting existing memories." — [Mem0 docs](https://docs.mem0.ai/core-concepts/memory-operations/add)
- **Expiry.** `expiration_date` hides a memory from `search`/`get_all` unless `show_expired` is set. Fetching by ID still returns it. — [Mem0 docs](https://docs.mem0.ai/core-concepts/memory-operations/add)
- **Paper claims (arXiv 2504.19413, Apr 2025).**
  - 26% relative improvement over OpenAI memory on LOCOMO (LLM-as-judge).
  - 91% lower p95 latency and >90% token savings compared with full context.
  - The graph variant scores about 2% higher.
  - [arXiv 2504.19413](https://arxiv.org/abs/2504.19413)
- **Disputed.** Letta's filesystem agent (GPT-4o-mini with grep / search_files / open / close, plus semantic search) scored **74.0%** on LoCoMo, against the **68.5%** Mem0 reported for its best graph variant. Letta's conclusion is that "memory" depends more on the agent's ability to use retrieval tools than on the retrieval mechanism. The comparison comes from a competitor and Mem0's numbers were not reproduced. — [Letta blog, Aug 12 2025](https://www.letta.com/blog/benchmarking-ai-agent-memory)

**Zep / Graphiti** (arXiv 2501.13956, Jan 2025)
- **Bi-temporal model.** Timeline T is when events happened. Timeline T′ is when data was ingested. Each edge carries `t_valid`/`t_invalid` (when the fact was true) and `t′created`/`t′expired` (when it entered or left the system). — [Zep paper](https://arxiv.org/html/2501.13956v1)
- **Invalidation.**
  - An LLM compares new edges with "semantically related existing edges".
  - When a contradiction overlaps in time, the old edge's `t_invalid` is set to the new edge's `t_valid`. The old edge is kept, not deleted.
  - Graphiti "consistently prioritizes new information when determining edge invalidation".
  - [Zep paper](https://arxiv.org/html/2501.13956v1)
- **Provenance.** Episodes are a "non-lossy data store". Bidirectional indices let derived facts "be traced to their sources for citation or quotation". — [Zep paper](https://arxiv.org/html/2501.13956v1)
- **Deduplication.**
  - Entities are matched with 1024-d embeddings plus full-text search, and an LLM makes the final call.
  - Fact deduplication only compares edges between the same pair of entities.
  - Community summaries drift, so "periodic community refreshes remain necessary".
  - [Zep paper](https://arxiv.org/html/2501.13956v1)
- **Results.** DMR 94.8% vs 93.4% for MemGPT. On LongMemEval, up to +18.5% accuracy and −90% latency. The authors themselves note that DMR is weak (60-message conversations, single-turn questions). — [arXiv abstract](https://arxiv.org/abs/2501.13956); [Zep paper](https://arxiv.org/html/2501.13956v1)

**LangMem / LangGraph store**
- **Memory types.** Semantic, episodic and procedural memory.
- **When memories are formed.** "Hot path" formation happens during the conversation and adds latency. "Background" formation happens between interactions and delays updates.
- **Namespaces.** Hierarchical namespaces such as `("acme_corp", "{user_id}", "code_assistant")`, backed by LangGraph `BaseStore`.
- **Consolidation.** Memory managers can "consolidate and generalize from existing memories".
- [LangMem conceptual guide](https://langchain-ai.github.io/langmem/concepts/conceptual_guide/)

**Research: shared memory with access control**
- **Collaborative Memory** (Rezazadeh et al., arXiv 2505.18279, ICML 2025):
  - Two tiers: private memory, and shared memory holding selectively shared fragments.
  - Each fragment carries *immutable provenance*: contributing agents, accessed resources and timestamps.
  - Access rules are time-varying bipartite graphs linking users, agents and resources. Read policies build filtered views; write policies decide retention and sharing.
  - The paper claims full auditability.
  - [arXiv 2505.18279](https://arxiv.org/html/2505.18279v1); [ICML 2025](https://icml.cc/virtual/2025/49354)

**Claude memory tool (API)**
- `memory_20250818` is client-side: Claude asks for file operations under `/memories` (view/create/str_replace/insert/delete/rename) and the application executes them. The docs page now lists it as **stable**. The Sep 2025 launch post called it public beta. — [Claude docs: memory tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool); [Anthropic, Sep 29 2025](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)
- The API automatically adds this to the system prompt: "IMPORTANT: ALWAYS VIEW YOUR MEMORY DIRECTORY BEFORE DOING ANYTHING ELSE" and "ASSUME INTERRUPTION". — [Claude docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool)
- **Developer responsibilities.** Path-traversal protection, stripping sensitive data, size caps, and expiry ("Periodically delete memory files that haven't been accessed in a long time"). Memory is meant to be paired with context editing and server-side compaction. — [Claude docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool)

**Claude Code: CLAUDE.md, rules, auto memory, subagents**
- **Tiers.** Managed policy (org), project (`./CLAUDE.md`), user, and local. Files in ancestor directories load at launch; files in subdirectories load on demand. — [Claude Code memory docs](https://code.claude.com/docs/en/memory)
- **Path-scoped rules.** Files in `.claude/rules/*.md` with a `paths:` glob frontmatter "only load into context when Claude works with matching files". — [Claude Code memory docs](https://code.claude.com/docs/en/memory)
- **Guidance.** Keep each CLAUDE.md under 200 lines. "if two instructions contradict each other, Claude may pick one arbitrarily". A `/doctor prompt-audit` command finds conflicts. — [Claude Code memory docs](https://code.claude.com/docs/en/memory)
- **Not enforced.** "Claude treats CLAUDE.md files and auto memory as context. They aren't enforced configuration". To block an action, use a PreToolUse hook. — [Claude Code memory docs](https://code.claude.com/docs/en/memory)
- **Auto memory.**
  - Claude writes notes based on corrections and preferences.
  - Only the first 200 lines / 25KB of `MEMORY.md` load at session start. Topic files are read on demand.
  - The store is machine-local and shared across worktrees of the same repo.
  - [Claude Code memory docs](https://code.claude.com/docs/en/memory)
- **AGENTS.md.** Claude Code reads AGENTS.md natively from v2.1.277, by default only when no CLAUDE.md exists. — [Claude Code memory docs](https://code.claude.com/docs/en/memory)
- **Subagents.**
  - They load the CLAUDE.md hierarchy but not the main conversation's auto memory.
  - An optional `memory` field gives a persistent directory scoped to `user`, `project` (recommended) or `local`, with the first 200 lines / 25KB of its MEMORY.md injected.
  - A subagent "returns only the summary" to the parent.
  - [Claude Code subagents docs](https://code.claude.com/docs/en/sub-agents)

**Codex AGENTS.md**
- The instruction chain is built **once per run**: global (`~/.codex/AGENTS.override.md` or `AGENTS.md`), then each directory from the Git root down to the cwd, at most one file per directory.
- Files are concatenated root-first, so closer files override earlier ones.
- The combined size is capped by `project_doc_max_bytes`, "32 KiB by default".
- Per-directory AGENTS.md files are not loaded on demand. (Docs have moved to learn.chatgpt.com.)
- [Codex AGENTS.md docs](https://learn.chatgpt.com/docs/agent-configuration/agents-md)

**Gemini CLI GEMINI.md**
- Three tiers: global `~/.gemini/GEMINI.md`, workspace/ancestors, and **just-in-time**. JIT means that when a tool touches a file or directory, the CLI scans that directory and its ancestors "up to a trusted root".
- Loaded files are concatenated and sent with every prompt. Supports `/memory show`, `/memory reload`, `@file` imports, and a configurable `context.fileName` (which can include AGENTS.md).
- **The same page says Gemini CLI was replaced by Antigravity CLI on June 18, 2026.** I did not check whether Antigravity CLI keeps the same GEMINI.md semantics.
- [Gemini CLI docs](https://geminicli.com/docs/cli/gemini-md/)

**Cursor-style rules**
- On 2026-12-01, `cursor.com/docs/context/rules` redirected to a Grok Build "Agents Window" page that uses `.cursor/rules` paths.
- **Rule types:**
  - Always Apply
  - Apply Intelligently (by `description`)
  - Apply to Specific Files (`globs`, "Auto-attached when a matching file is in context")
  - Apply Manually (@-mention)
- **Precedence** is Team Rules > Project Rules > User Rules, and admins can enforce team rules.
- [Rules docs (redirect target)](https://docs.grok.com/build/agents-window/rules)

**GitHub Copilot Memory (Jan 2026; public preview, later GA per the post's update note)**
- **Scope.** Per repository ("Memories about a repository stay within that repository"), shared by the Copilot coding agent, code review and CLI.
- **Writing.** Memories are written by agent tool calls as {subject, fact, **citations** to code locations, reason}. Only contributors with write permission create them; tasks by users with read permission use them.
- **Use.** Before using a memory, the agent "verifies the citations in real-time" against the current branch. If the code contradicts the memory, it stores a corrected version. If the memory holds up, re-storing it refreshes the timestamp.
- **Results.** PR merge rate 90% vs 83%. Code review precision +3%, recall +4%. Positive feedback 77% vs 75%.
- [GitHub blog](https://blog.github.com/ai-and-ml/github-copilot/building-an-agentic-memory-system-for-github-copilot/); [changelog, Jan 15 2026](https://github.blog/changelog/2026-01-15-agentic-memory-for-github-copilot-is-in-public-preview/)
- **Expiry.** GitHub docs say unused memories are deleted after 28 days. A third-party post claims 90 days, adjustable. I trust GitHub docs, which I saw only as a search snippet. — [GitHub docs: Copilot memory](https://docs.github.com/en/copilot/concepts/agents/copilot-memory); [Unblocked blog](https://getunblocked.com/blog/github-agent-memory-only-knows-github/)

**ChatGPT memory**
- ChatGPT, Cursor and Windsurf auto-generate cross-session memories.
- Simon Willison reported ChatGPT inserting his location from memory into an unrelated image request, which made the context feel like it "no longer belongs to them".
- [LangChain, "Context engineering for agents" (Jul 2, 2025)](https://www.langchain.com/blog/context-engineering-for-agents)

**Anthropic's layered model** (Nov 2026)
- **Four parts:** transcripts (searchable log), memory notes, memory representations (linked wikis), and injected context.
- **Small top layer.** Injected context "must stay small". `MEMORY.md` acts as an *index* pointing to deeper material. Dreaming can promote stable notes into the injected layer.
- **Confidence marking.** Recent models mark facts as checked or unconfirmed, and record how they know a rule is true.
- [Anthropic, "The components of agent memory"](https://anthropic.com/engineering/components-of-agent-memory)

### Inferences
**Comparison against the design**

| Element of the design | Closest production prior art | Verdict |
|---|---|---|
| (A) small core block (~2k) + search on demand | Claude Code MEMORY.md 200 lines / 25KB index; CLAUDE.md under 200 lines; Codex 32 KiB cap; Anthropic's "small injected layer" | **Matches** standard practice. Borrow: make the core block an *index* that points to memory IDs or trigger topics (Anthropic, Vercel), not just rules. |
| (B) "user-verified" outranks agent memories | Instruction precedence (Team > Project > User; managed CLAUDE.md first); Copilot write-permission gating; MAP-Graph path trust | **Ahead of** the mainstream memory frameworks: Mem0, Letta, Zep and LangMem have no native trust tier. But Claude Code warns that contradictory instructions get picked "arbitrarily", and Zep's invalidation prefers *newer* facts. So the priority must be enforced **by the store/librarian before injection**. Do not inject both sides of a conflict with a tag. |
| (B) corrections bound to triggers | Path-scoped `.claude/rules`, Cursor globs, Gemini JIT GEMINI.md | **Matches** (see section 5). |
| (C) "needs re-check" on code change | Copilot citations verified at read time; Zep invalidation with history | **Improves on Copilot** (eager flagging), but should **also** check at read time like Copilot. The prior art keeps code citations (path + symbol + commit/hash) on every memory. |
| (D) graph-level vs project-level lifetimes | Mem0 `run_id` vs `user_id`/`app_id`; LangMem namespaces; Claude Code subagent memory `local`/`project`/`user`; Letta per-block attachment | **Matches.** Consider a third tier per CLI or agent (Claude Code subagent memory, Copilot per-agent use) and an explicit `expires_at` (Mem0) for graph-level entries. |
| (E) decisions through shared memory | Letta shared blocks; Copilot shared repo pool across 3 agents | **Matches.** Copilot is the clearest *production* case of several heterogeneous agents sharing one memory pool, and it shows measurable gains. |
| Provenance (not in the design) | Zep episodes; Copilot citations; Collaborative Memory immutable provenance | **Gap in the design.** Add system-assigned `{source_node, cli, transcript_ref, created_at, code_citations, verified_by}` to every entry. |
| Retention of invalidated facts | Zep keeps edges with `t_invalid`; Letta MemFS is git-backed | **Borrow.** Never hard-delete when merging or correcting. Keep a version history so a bad merge by the librarian can be rolled back. |

- **Instruction files are not reliable cross-CLI memory buses.** Codex loads AGENTS.md once per run, and Gemini CLI is now superseded. Treat AGENTS.md/CLAUDE.md/GEMINI.md as a channel only for the static core-rules block. Dynamic memory should go through the orchestrator-packed brief, the MCP tool, or hooks.
- **"Summaries up" matches Claude Code's own subagent contract** ("returns only the summary"). Codex and Gemini have no equivalent contract that I found, so the orchestrator has to enforce it.

### Gaps
- I did not verify current GitHub star counts or adoption metrics for Letta, Mem0, Graphiti or LangMem.
- I did not fetch Mem0's UPDATE/DELETE/NONE conflict-resolution logic or its graph-memory invalidation. The docs page only describes additive storage.
- Codex has a "Memories" page in its docs navigation, but its behaviour was not described in what I fetched.
- I did not verify whether Letta blocks support a read-only flag, or per-agent write permissions on shared blocks.
- ChatGPT/OpenAI memory internals (saved memories vs chat-history reference, scoping) were not fetched from OpenAI's own docs.
- I did not check whether Antigravity CLI (the Gemini CLI successor) keeps JIT GEMINI.md loading.
- The Cursor docs URL redirecting to Grok Build docs is an observed fact. I did not research the corporate background, and Cursor's current memory feature, if any, is unknown.

---

## 3. Context engineering guidance for multi-agent systems: agreement and disagreement with "store not context + briefs down, summaries up"

### Takeaway
Anthropic, Manus and LangChain broadly endorse the user's pattern:
- Keep bulky state outside the window (file system or store).
- Retrieve just in time through lightweight identifiers.
- Isolate work in subagents that return condensed summaries of about 1–2k tokens.
- Keep an always-loaded layer small.

Cognition's critique (Jun 2025) is the main dissent. A brief passed down drops implicit decisions, and parallel subagents make conflicting assumptions even when they share context. Anthropic itself says tightly coupled coding tasks are a poor fit for multi-agent systems.

The user's "decision entries" partly answer Cognition, but only if decisions are written *before* dependent siblings act. Two improvements from this literature:
- Children should write artifacts to the store and pass *references* up, not only prose summaries.
- Injections should be designed so they do not break the KV cache.

### Cited Findings
**Anthropic, "Effective context engineering for AI agents"** (Sep 29, 2025)
- **Just-in-time retrieval.** Agents keep "lightweight identifiers" (paths, links) and load data with tools at runtime. The trade-off: "runtime exploration is slower than retrieving pre-computed data".
- **Hybrid in Claude Code.** CLAUDE.md is "naively dropped into context up front", while glob and grep retrieve files just in time.
- **Subagents.** They may use "tens of thousands of tokens or more" and return a condensed summary, "often 1,000-2,000 tokens".
- **Compaction.** Claude Code keeps the summary plus "the five most recently accessed files". Clearing tool results is "one of the safest lightest touch forms of compaction".
- **Default.** "Do the simplest thing that works".
- [Anthropic](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)

**Anthropic, multi-agent research system** (Jun 13, 2025)
- **Cost.** Multi-agent runs use about 15× the tokens of chat. Token usage alone explained 80% of the variance on BrowseComp. Opus-lead plus Sonnet subagents beat single-agent Opus by 90.2% on the internal eval.
- **Plan in memory.** The lead agent saves its plan to Memory because context beyond 200k tokens gets truncated.
- **References, not relays.** "Subagent output to a filesystem to minimize the 'game of telephone'": subagents store outputs externally and pass lightweight references back.
- **Delegation.** Each task needs an objective, output format, tool/source guidance and clear boundaries. Vague delegation caused duplicated work.
- **Poor fits.** Domains where all agents must share the same context, or with many inter-agent dependencies. "Most coding tasks" have fewer parallelizable parts than research.
- [Anthropic](https://www.anthropic.com/engineering/multi-agent-research-system)

**Cognition, "Don't Build Multi-Agents"** (Walden Yan, Jun 12, 2025)
- **Principle 1:** "Share context, and share full agent traces, not just individual messages".
- **Principle 2:** "Actions carry implicit decisions, and conflicting decisions carry bad results".
- **Flappy Bird example.** Two subagents built a Mario-style background and a mismatched bird. Even with shared context they made conflicting style assumptions.
- **Recommendation.** A single-threaded linear agent. For very long tasks, add a dedicated LLM that compresses history into "key details, events, and decisions" (Cognition fine-tuned smaller models for this).
- **On Claude Code subagents (as of June 2025).** They do not run in parallel with the main agent and mostly answer well-defined questions rather than write code.
- The page links no revised stance.
- [Cognition](https://cognition.com/blog/dont-build-multi-agents)

**Manus, "Context Engineering for AI Agents"** (Jul 18, 2025)
- **KV cache.** "the KV-cache hit rate is the single most important metric for a production-stage AI agent". Input:output is about 100:1. Cached input costs $0.30/MTok vs $3/MTok uncached on Sonnet.
- **Cache-friendly context.** Keep the prompt prefix stable (no timestamps up front), keep context append-only, and serialize deterministically.
- **Mask, don't remove** tools mid-run. Removing them breaks the cache and confuses the model about earlier calls.
- **File system as unlimited external memory.** Compression is *restorable*: drop content but keep its URL or path.
- **Recitation.** Rewrite `todo.md` to push the plan into recent context. A task averages about 50 tool calls.
- **"Keep the wrong stuff in".** Failed actions and stack traces stay in context so the model updates its beliefs.
- **Vary templates** to avoid falling into few-shot ruts.
- [Manus](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus)

**LangChain, "Context engineering for agents"** (Jul 2, 2025)
- **Framework:** write / select / compress / isolate.
- **Write.** Scratchpads and memories.
- **Select.** CLAUDE.md and rules files are always loaded. Windsurf found embedding search "unreliable as codebases grow" and combines grep, a knowledge graph and re-ranking. RAG over tool descriptions improved tool selection about 3×.
- **Compress.** Claude Code auto-compacts at 95% of the window.
- **Isolate.** Multi-agent, sandboxes, state-object fields.
- **Failure modes** (citing Drew Breunig): context *poisoning* (a hallucination enters context), *distraction*, *confusion*, and *clash*.
- [LangChain](https://www.langchain.com/blog/context-engineering-for-agents)

**Anthropic, "The components of agent memory"** (Nov 6, 2026)
- **Small top layer.** The injected layer must stay small, and lower layers are searched when needed.
- **Telling purpose beats prescribing procedure.** A rule such as "record only failures" *reduced* the memory gain (Opus 5: −0.234).
- **Stronger models write fewer, better notes.** Sonnet 3.7 wrote 413 files and earned 1 badge. Fable 5 wrote about 10 files and earned 4.
- [Anthropic](https://anthropic.com/engineering/components-of-agent-memory)

**Current Claude Code subagents** (superseding Cognition's June 2025 description)
- Subagents start with a fresh context: their own system prompt, the delegation prompt, the CLAUDE.md hierarchy, a git status snapshot, preloaded skills, and a sibling roster for `SendMessage`.
- They can run in the background and have persistent memory.
- [Claude Code subagents docs](https://code.claude.com/docs/en/sub-agents)

### Inferences
**Where the guidance agrees with the design**
- **(A) "Store, not context".** This is Anthropic's JIT retrieval plus Manus's "file system as context" plus LangChain's write/select.
- **"Summaries up".** This matches Anthropic's 1–2k-token condensed returns and Claude Code's subagent contract.
- **The ~2k core block.** Matches the small-injected-layer advice from Anthropic, Claude Code and Vercel (see section 5).

**Where it disagrees, or warns**
- **Cognition, Principle 2.**
  - Briefs going down lose implicit decisions.
  - (E) decision entries are a direct structural answer, *if* the parent (or the first child) writes the interface decision before parallel siblings start work on coupled code. Otherwise siblings write conflicting decisions at the same time, which is the Flappy Bird failure.
  - Implication: let the tree be parallel only across loosely coupled subtasks, and serialize coupled ones. Anthropic says the same for coding.
- **Cognition, Principle 1 (full traces).**
  - The design deliberately does *not* share traces.
  - Mitigation from Anthropic's layering: store every node's full transcript in the store, searchable but not injected. A parent or sibling can then pull a child's trace on demand when a summary looks inconsistent.
- **Anthropic, "game of telephone".**
  - Improve "summaries up" to "summary + references": children write durable outputs (decisions, file lists, test results) as store entries and return their IDs, so parents and siblings read the source rather than a paraphrase.
- **Manus, KV cache.**
  - Trigger-based injection and per-node core blocks change the prompt. To keep cache hits:
    - make the core block byte-identical across nodes of the same CLI;
    - put dynamic injections *after* the stable prefix, never inside it;
    - inject by appending (tool-result-adjacent, as Claude Code hooks do), not by rewriting earlier context.
  - Do not add or remove MCP tools mid-run.
- **Manus, "Keep the wrong stuff in".**
  - When a human corrects a hallucination, keep the error and the correction visible in that node's context. Do not silently overwrite. The stored memory should record the wrong belief and the right one ("X is NOT auth.login(email,pw); it is ..."), which helps other agents avoid the same trap.
- **Anthropic, purpose over procedure.**
  - The memory-writing guidance in the core block should state the *purpose* of shared memory, not rigid rules about what to record.
  - Weaker or cheaper models need more explicit steering.

### Gaps
- I found no follow-up from Cognition revising its stance. The page links none, and I did not search Cognition's 2026 posts in depth.
- I found no controlled study comparing "briefs + summaries" against "full trace sharing" for multi-agent *coding* specifically. Most quantitative evidence comes from research tasks (Anthropic), ALFWorld (PatchBoard) or QA benchmarks.
- Manus's cost numbers are tied to Sonnet pricing in mid-2025 and are likely outdated in absolute terms. The relative argument (cache hits matter) still holds.

---

## 4. Memory hygiene: consolidation, deduplication, conflict detection, staleness when code changes, memory poisoning

### Takeaway
**Consolidation by a background "librarian" or "dreaming" process** is now a production pattern:
- Letta ships it on a git-backed memory filesystem, with an optional reviewer pass.
- Anthropic describes it in Nov 2026, with evidence that it corrects wrong notes and that representations built from notes help.
- It costs compute, and Anthropic recommends focusing it on volatile information.

**Deduplication and contradiction detection** are mostly LLM-judged over embedding candidates (Zep, Mem0, LbMAS). Zep's default policy is "newer wins", which conflicts with the user's "user-verified wins".

**Code-staleness** has one strong production pattern: GitHub Copilot keeps code citations on every memory and verifies them just in time. Critics note this checks only that the cited lines exist, not that the meaning still holds.

**Memory poisoning is real and well studied.** Query-only injection reaches about 98% success at inserting records. Shared and multi-user memory widens the attack surface. Defenses (provenance, permission-filtered reads, trust scores, versioning and rollback) exist mostly in research systems and surveys, so maturity is low.

### Cited Findings
**Consolidation and deduplication**
- **Letta dreaming.** Background subagents consolidate lessons. Triggers: N completed steps or compaction. Optional review pass. Reorganization backs up the repo before merging duplicates or splitting files. — [Letta docs](https://docs.letta.com/guides/agents/architectures/sleeptime)
- **Anthropic dreaming.** Notes are checked against original transcripts.
  - **Correction.** A wrong landmark note sent Claude off a ledge in Pokémon. After dreaming fixed it, Claude reached Cerulean City at action 1,935; the uncorrected run never did.
  - **Representations.** Wiki-only accuracy on a 350k-file corpus rose from 13% to 48% over 128 sessions. Wiki plus search reached 61%, against 53% for search alone, saving about 20k tokens per question.
  - **Pruning.** The wiki can outgrow its source (1.77× the corpus), so pruning matters.
  - **Cost.** Dreaming "costs compute". The suggestion is to focus on volatile information and tune frequency by how often memories are accessed.
  - [Anthropic](https://anthropic.com/engineering/components-of-agent-memory)
- **Zep deduplication.** Entity resolution uses embeddings, full-text search and an LLM judge. Fact deduplication is limited to edges between the same entity pair. — [Zep paper](https://arxiv.org/html/2501.13956v1)
- **LangMem.** Background memory managers "consolidate and generalize". Collections must be reconciled through deletion/invalidation or update/consolidation. — [LangMem](https://langchain-ai.github.io/langmem/concepts/conceptual_guide/)
- **Mem0 without inference.** With `infer=False`, "duplicates can land". — [Mem0 docs](https://docs.mem0.ai/core-concepts/memory-operations/add)

**Conflict detection**
- **Zep.** An LLM compares new edges against semantically related ones and invalidates the old edge by setting `t_invalid`, keeping history. Graphiti "consistently prioritizes new information". — [Zep paper](https://arxiv.org/html/2501.13956v1)
- **LbMAS.** A conflict-resolver agent names the contradicting agents and sends them to a private debate space. — [arXiv 2507.01701](https://arxiv.org/html/2507.01701v1)
- **Claude Code.** Contradicting instructions get picked "arbitrarily". `/doctor prompt-audit` finds outdated or conflicting instructions. — [Claude Code memory docs](https://code.claude.com/docs/en/memory)

**Staleness when code changes**
- **Copilot citations.**
  - Memories carry code-location citations that are verified against the current branch before use.
  - When the code contradicts a memory, a corrected version is stored. When it confirms the memory, the timestamp is refreshed.
  - In adversarial tests, GitHub seeded false memories with fake citations. Agents caught the contradictions and "The memory pool self-healed".
  - [GitHub blog](https://blog.github.com/ai-and-ml/github-copilot/building-an-agentic-memory-system-for-github-copilot/)
- **Critique.** The check answers only "Do these lines of code still exist?", not whether the memory's meaning still holds. — [Unblocked blog](https://getunblocked.com/blog/github-agent-memory-only-knows-github/) (third-party, has a commercial interest)
- **Anthropic.** A note can be wrong from the start or drift as the environment changes, and later sessions may trust it. Models now record how they know a rule is true and mark facts as checked or unconfirmed. — [Anthropic](https://anthropic.com/engineering/components-of-agent-memory)
- **Claude memory tool.** Developers are told to delete memory files that have not been accessed in a long time. — [Claude docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool)

**Memory poisoning**
- **MINJA** (arXiv 2503.03704). A *query-only* attack: the attacker never writes to memory directly but gets the agent to store its own outputs. Reported 98.2% injection success and 76.8% attack success. — [arXiv 2503.03704](https://arxiv.org/html/2503.03704v2)
- **AMIA** (Findings of EMNLP 2026). A query-efficient memory injection attack in a scenario where multiple users share and update the agent's memory. It claims to match or beat MINJA on six non-QA settings (abstract-level only). — [ACL Anthology](https://aclanthology.org/2026.findings-emnlp.1312.pdf)
- **Contagion across agents.** A 2026 paper's related-work section describes a contagious jailbreak that spreads through *shared memory across multi-agent systems* (secondhand; not verified). — [arXiv 2601.05504](https://arxiv.org/pdf/2601.05504v1)
- **Composed experiences.** "Benign Alone, Harmful Together" (2026) studies harmful composition of individually benign experiences in self-evolving agents (title only). — [arXiv 2608.01759](https://arxiv.org/pdf/2608.01759)
- **Lifecycle survey** (Lin et al., arXiv 2604.16548, Apr–Nov 2026, expanded EMNLP 2026 paper).
  - Phases: Write → Store → Retrieve → Execute → **Share & Propagate** → **Forget & Rollback**.
  - It proposes "Verifiable Memory Governance": provenance, versioning and policy-aware retention, combined with retrieval and execution defenses for prevention, containment and recovery.
  - [arXiv 2604.16548](https://arxiv.org/abs/2604.16548)
- **Research defenses:**
  - **MAP-Graph:** permission filtering, multiplicative path-trust re-ranking, a risk-gated action step, and lineage kept for audit. — [arXiv 2608.10509](https://arxiv.org/abs/2608.10509)
  - **Collaborative Memory:** immutable provenance and time-varying read/write policies. — [arXiv 2505.18279](https://arxiv.org/html/2505.18279v1)
- **Production guardrails (Claude memory tool docs):** path-traversal protection, stripping sensitive data, size caps, expiry. — [Claude docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool)
- **Context poisoning.** A hallucination entering context is a named failure mode. — [LangChain](https://www.langchain.com/blog/context-engineering-for-agents)

### Inferences
**(C) The librarian is well-founded.**
- It matches Letta dreaming and Anthropic dreaming.
- Borrow:
  - a git-backed or versioned store with a backup before every merge (Letta);
  - checks against source transcripts, not just between memories (Anthropic);
  - an optional second-pass reviewer for merges (Letta);
  - running frequency by volatility and access, not by fixed time (Anthropic).
- A *cheap* model doing merges is the riskiest part. Anthropic's results show weaker models judge salience worse. Restrict the cheap model to *proposing* merges and flagging. Deterministic rules or a stronger model should apply anything that touches "user-verified" entries.

**(B) + (C) Conflict policy must be trust-aware, not recency-based.**
- Zep's built-in "newer wins" would let a later hallucinated agent memory invalidate an older user correction. Use bi-temporal records (Zep), but gate invalidation by trust: an agent-written entry can only *propose* invalidating a user-verified one, and the human decides. This matches the design's "flag contradictions for the human".
- Also handle the legitimate case where the *code changed after* the correction, so the user-verified fact is now stale. Code-citation checks (Copilot) should be able to demote a user-verified entry to "needs re-check" even though agents cannot overrule it.

**(C) Code staleness: combine eager and lazy checks.**
- The design's eager "mark needs re-check on code change" improves on Copilot's lazy-only check.
- Also store citations (file + symbol + content hash or commit) and verify at injection time (Copilot). Then an entry that missed the librarian's sweep is still caught.
- The "lines exist ≠ meaning holds" critique suggests verifying symbols or signatures (e.g. an AST or LSP signature hash for `auth.login`), not just line ranges.

**(B) "User-verified" is a privilege-escalation target.**
- MINJA shows agents can be induced to store attacker-shaped content. The "user-verified" tag must therefore be **assigned by the system**, only to text that came through the human input channel of the orchestrator or CLI. It must never be assigned because an agent claims "the user said X".
- Store the verbatim human utterance as provenance.

**(E) Decision entries spread errors across agents.** An agent-written decision ("the login function is auth.login(email, pw)") that is itself a hallucination becomes context poisoning for every sibling. Mitigations:
- `status` field (proposed / checked against code / user-verified), following Anthropic's checked/unconfirmed marking;
- code citations, verified at injection;
- injecting agent-written decisions with their provenance and status visible;
- a "Forget & Rollback" path: when a subtree is abandoned or reverted, quarantine every entry it wrote (lineage in the style of Collaborative Memory or MAP-Graph makes this a query).

**(D) Auto-promoting corrections to project level.**
- This is reasonable for user corrections, but a correction is often true only for a branch or version.
- Store validity (`t_valid` / commit range) and code citations, so a project-level correction does not silently go stale on other branches.

### Gaps
- I found no benchmark of memory-hygiene quality (precision/recall of dedup and conflict detection) for code-oriented memory.
- I did not read the original AgentPoison paper, or full-text details of defenses in the security survey.
- No source quantified how often librarian or dreaming merges introduce new errors (false merges). Letta's optional reviewer implies it is a known risk.
- The GitHub docs' 28-day expiry was confirmed only through a search snippet, and the GitHub blog itself does not mention it.

---

## 5. Retrieval triggers: action-based injection (files/symbols) vs semantic search vs agent-initiated tool calls

### Takeaway
The best available evidence (Vercel's Jan 2026 evals) says *passive, deterministic context beats agent-initiated retrieval*. An always-present 8KB index scored 100%. On-demand skills scored the same as no docs at all (53%) because the agent did not invoke them in 56% of cases.

Newer models narrow the gap: Anthropic reports Sonnet 5 reads memory before answering 9 of 10 times, versus fewer than half for Sonnet 4.6. Iterative agentic search over a filesystem also beats single-shot memory retrieval on LoCoMo (Letta).

Path- or file-triggered injection is mature and shipping in Claude Code (path-scoped rules, nested CLAUDE.md, hooks), Gemini CLI (JIT GEMINI.md) and Cursor-style glob rules. Codex has no on-demand per-directory loading.

Automatic *semantic* injection is the least reliable and can inject irrelevant memories (ChatGPT location example).

### Cited Findings
**Evidence on reliability**
- **Vercel, "AGENTS.md outperforms skills in our agent evals"** (Jan 27, 2026; Next.js 16 APIs not in training data).
  - Pass rates:

    | Setup | Pass rate |
    |---|---|
    | No docs (baseline) | 53% |
    | Skill, default behaviour | 53% |
    | Skill with explicit instructions to use it | 79% |
    | AGENTS.md docs index (always loaded) | 100% |

  - "In 56% of eval cases, the skill was never invoked".
  - The wording mattered: "explore project first, then invoke skill" worked better than "MUST invoke".
  - The index was compressed from about 40KB to about 8KB with no loss.
  - Caveat from the author: the gap may close as models improve.
  - [Vercel](https://vercel.com/blog/agents-md-outperforms-skills-in-our-agent-evals)
- **Model dependence.** Sonnet 4.6 often skipped reading memory. Sonnet 5 read memory before answering 9 of 10 times. — [Anthropic](https://anthropic.com/engineering/components-of-agent-memory)
- **Iterative agent search.** Letta's agent with grep / search_files / open plus semantic search scored 74.0% on LoCoMo, against Mem0's reported 68.5%. Letta credits iterative querying and familiar file tools. — [Letta](https://www.letta.com/blog/benchmarking-ai-agent-memory)
- **Embedding search at code scale.** Windsurf found embedding search unreliable as codebases grow and moved to grep + knowledge graph + re-ranking. — [LangChain](https://www.langchain.com/blog/context-engineering-for-agents)
- **Unwanted semantic injection.** ChatGPT memory injected a user's location into an unrelated image request. — [LangChain](https://www.langchain.com/blog/context-engineering-for-agents)
- **API memory tool.** The Claude memory tool forces a check through an auto-added system-prompt instruction ("ALWAYS VIEW YOUR MEMORY DIRECTORY BEFORE DOING ANYTHING ELSE"), so the tool call is not left to the model's discretion. — [Claude docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool)

**Mechanisms for file- and path-triggered injection**
- **Claude Code, path-scoped rules and nested files.**
  - `.claude/rules/*.md` with `paths:` globs load "only when Claude works with matching files".
  - Subdirectory CLAUDE.md files load on demand when Claude reads files there.
  - The `InstructionsLoaded` hook logs which files loaded, when and why, for debugging.
  - [Claude Code memory docs](https://code.claude.com/docs/en/memory)
- **Claude Code after compaction.** The root CLAUDE.md is re-injected. Nested and path-scoped rules reload only on demand, so an instruction can vanish if it is "a path-scoped rule that hasn't matched a file since". — [Claude Code memory docs](https://code.claude.com/docs/en/memory)
- **Claude Code hooks.**
  - `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PostToolBatch`, `SessionStart`, `SubagentStart`, `UserPromptSubmit`, `Stop` and others can return `additionalContext`. For tool hooks it appears "next to the tool result".
  - Hooks receive `tool_name` and `tool_input` (e.g. `tool_input.file_path`) and can filter with `if: "Edit(*.ts)"`.
  - Strings are capped at 10,000 characters. Overflow goes to a file, with only a 2,000-character preview shown.
  - [Claude Code hooks docs](https://code.claude.com/docs/en/hooks)
- **Gemini CLI.** When a tool touches a file or directory, the CLI scans that directory's ancestors up to a trusted root for GEMINI.md and loads them just in time. (The CLI is now superseded by Antigravity CLI.) — [Gemini CLI docs](https://geminicli.com/docs/cli/gemini-md/)
- **Cursor-style rules.** Glob rules are "Auto-attached when a matching file is in context". "Apply Intelligently" rules are pulled in by description match, which is model-decided. — [Rules docs](https://docs.grok.com/build/agents-window/rules)
- **Codex.** AGENTS.md is built once per run with no on-demand per-directory loading. — [Codex docs](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
- **Copilot.** Memory retrieval pulls the repo's most recent memories, then verifies their citations just in time. — [GitHub blog](https://blog.github.com/ai-and-ml/github-copilot/building-an-agentic-memory-system-for-github-copilot/)

### Inferences
**(B) Trigger-based injection of corrections is the right primary mechanism.**
- The evidence ranks:
  1. always-present compact index;
  2. deterministic file/path triggers;
  3. agent-initiated search (improving with newer models but still model-dependent);
  4. automatic semantic injection.
- Keep the MCP search tool (A) as the fallback, not the primary path for corrections.

**Use a Vercel-style compressed index.** Put a compact list in the ~2k core block of "topics or paths with user-verified corrections" (IDs and one-line hints, not full text). Then even if a trigger misses, the agent knows a correction exists and can fetch it.

**How each CLI can be wired:**
- **Claude Code:** `PreToolUse`/`PostToolUse` hooks on `Read|Edit|Write|Grep` that look up triggers in the store and return `additionalContext`. Stay under the 10k-character cap; the overflow path is unreliable because Claude is not told to read the file.
- **Gemini (or Antigravity):** native JIT loading is directory-based. Getting per-file corrections in would mean writing GEMINI.md files into the repo, which pollutes it. Prefer brief packing plus MCP.
- **Codex:** no on-demand loading, so triggers must be resolved by the orchestrator at brief-packing time (from the files the task is expected to touch) or returned inside MCP tool results.
- **Design note:** a cross-CLI trigger layer needs a per-CLI adapter. Only Claude Code exposes a documented per-tool-call injection hook among the CLIs I checked.

**Trigger timing.**
- Inject on *read or search* of the target file or symbol, not just on edit. By edit time the agent may already have planned around the hallucinated API.
- Pre-edit injection (PreToolUse) is a useful second chance.

**Post-compaction re-injection.**
- CLI auto-compaction drops injected context. Claude Code says path rules reload only when a file matches again.
- The orchestrator should re-inject active corrections relevant to the node's working set after compaction. Claude Code's `SessionStart` and `PostToolUse` hooks are candidate injection points; I did not verify a compaction-specific event.
- Track "already injected in this node" to avoid repeated injection.

**Keyword triggers are the riskiest kind.**
- They may over-fire like the ChatGPT location case.
- Prefer structural triggers (file paths, symbol names resolved via grep, AST or LSP) over free-text keywords. Cap injection size per event.
- Log trigger hits and misses (as `InstructionsLoaded` does) to measure recall.

### Gaps
- Vercel's eval is a single vendor's task suite (Next.js), and the author expects the skills gap may close. I found no independent replication across models from 2026.
- I found no published evaluation comparing hook-based file-triggered injection against agent-initiated memory search for *corrections of hallucinated APIs* specifically.
- I did not verify whether Codex CLI or Antigravity CLI expose a per-tool-call hook that can inject context, comparable to Claude Code's `additionalContext`.
- I did not confirm whether Claude Code has a dedicated post-compaction hook event that can return `additionalContext`. The hooks page was truncated for `PreCompact` and `PostCompact`.

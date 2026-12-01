# Evidence on Multi-Agent and Multi-Model (Heterogeneous) LLM Collaboration, and Documented Failure Modes (as of Dec 2026)

Design under comparison: Claude Code + Codex CLI (GPT) + Gemini CLI as nodes in a task tree; fixed vendor roles (Claude = code, GPT = UI/visual design, Gemini = language/writing); cross-vendor review to catch hallucinations; human approval of the initial plan; human intervention at any node; shared memory with user-verified corrections; per-node git worktrees.

Evidence-strength labels used below: **[Strong]** = controlled study / peer-reviewed or large-sample benchmark; **[Moderate]** = preprint with controlled experiments, small samples, or single-lab study; **[Weak]** = vendor engineering blog, anecdote, or third-party leaderboard aggregator. "Design:" tags give the implication for the user's design (supports / contradicts / suggests change).

---

## 1. Failure taxonomies for multi-agent LLM systems (MAST and follow-ups): what fails, and how often?

### Takeaway
MAST (Cemri et al., UC Berkeley, NeurIPS 2025) is the reference taxonomy: 14 failure modes in 3 categories, measured over 1,600+ annotated traces from 7 open-source MAS frameworks with 41%-86.7% failure rates. Specification/system-design failures are the largest share (~44%), then inter-agent misalignment (~32%), then task verification (~24%). Prompt/role fixes and an added verification step helped only modestly (+9.4% to +15.6%), and the authors argue better base models alone will not fix these.

### Cited Findings
- [Strong] MAST defines 14 failure modes in 3 categories (specification/system-design issues, inter-agent misalignment, task verification). It was derived from 150 traces with six expert annotators (Cohen's kappa = 0.88) and analyzed seven MAS frameworks over 200+ tasks. The v3 paper reports a dataset of 1,600+ annotated traces (the NeurIPS listing says 1,000+, so check which version you cite) — [arXiv 2503.13657v3](https://arxiv.org/html/2503.13657v3); [NeurIPS 2025 poster](https://neurips.cc/virtual/2025/poster/121528)
- [Strong] Frameworks studied: MetaGPT, ChatDev, HyperAgent, AppWorld, AG2 (MathChat), Magentic-One, OpenManus. Failure rates ranged from 41% to 86.7% across the seven systems — [arXiv 2503.13657v3](https://arxiv.org/html/2503.13657v3)
- [Strong] Per-mode frequencies (% of 1,642 traces), FC1 Specification/System design: FM-1.1 disobey task specification 11.8%; FM-1.2 disobey role specification 1.5%; FM-1.3 step repetition 15.7%; FM-1.4 loss of conversation history 2.8%; FM-1.5 unaware of termination conditions 12.4% — [arXiv 2503.13657v3](https://arxiv.org/html/2503.13657v3)
  - Design: suggests change. Step repetition and missing termination conditions together account for ~28% of traces, so every tree node needs explicit "done" criteria, iteration caps, and loop detection.
- [Strong] FC2 Inter-agent misalignment: FM-2.1 conversation reset 2.2%; FM-2.2 fail to ask for clarification 6.8%; FM-2.3 task derailment 7.4%; FM-2.4 information withholding 0.85%; FM-2.5 ignored other agent's input 1.9%; FM-2.6 reasoning-action mismatch 13.2% — [arXiv 2503.13657v3](https://arxiv.org/html/2503.13657v3)
  - Design: supports the human-intervention feature for FM-2.2 (a node can escalate to the human instead of guessing). Cross-vendor handoffs add more surfaces for FM-2.4 and FM-2.5.
- [Strong] FC3 Task verification: FM-3.1 premature termination 6.2%; FM-3.2 no or incomplete verification 8.2%; FM-3.3 incorrect verification 9.1% — [arXiv 2503.13657v3](https://arxiv.org/html/2503.13657v3)
  - Design: mixed. Cross-model review targets FM-3.2. But FM-3.3 (the verifier itself is wrong) is the larger of the two, so a reviewer LLM is not a reliable oracle without executable checks.
- [Strong] Category totals are not printed in the text. Summing the listed modes gives roughly FC1 44.2%, FC2 32.4%, FC3 23.5% (my arithmetic from the paper's per-mode figures) — [arXiv 2503.13657v3](https://arxiv.org/html/2503.13657v3)
- [Moderate] Interventions on ChatDev: improving role specifications gave +9.4% task success with the same LLM (GPT-4o); making the CEO agent have the final say also contributed +9.4%; adding a high-level verification step gave +15.6% on ProgramDev (the largest gain). Task completion "still remain[s] low" afterwards — [arXiv 2503.13657v3](https://arxiv.org/html/2503.13657v3)
  - Design: supports a top-level plan-level verification or integration step and clear single-authority decision-making at each tree level.
- [Strong] The authors argue "MAS failure is not merely a function of challenges in the underlying model" and conjecture that better base models alone will not resolve the full taxonomy; system design matters — [arXiv 2503.13657v3](https://arxiv.org/html/2503.13657v3)
- [Moderate] MAST can be applied automatically: an o1 LLM-judge with few-shot examples matched human experts at accuracy 0.94 / kappa 0.77 (zero-shot: 0.89 / 0.58), and kappa 0.79 on unseen MAS/benchmarks — [arXiv 2503.13657v3](https://arxiv.org/html/2503.13657v3)
  - Design: suggests adding a MAST-style trace classifier to the tool's observability, so that node failures are labeled by type.
- [Weak, but first-hand production experience] Anthropic's production research system showed analogous failures: spawning 50 subagents for simple queries, endless searching for non-existent sources, subagents distracting each other with excessive updates, and duplicated work from vague task descriptions. In one example, two subagents duplicated work on 2025 supply chains while a third explored the 2021 chip crisis — [Anthropic Engineering](https://www.anthropic.com/engineering/multi-agent-research-system)
- [Weak, practitioner essay] Cognition's "Flappy Bird" example: one subagent built a Super Mario-style background and another built a bird that did not match the game, leaving a final agent to reconcile them. The stated principle: "Actions carry implicit decisions, and conflicting decisions carry bad results" — [Cognition, June 12 2025](https://cognition.com/blog/dont-build-multi-agents)
  - Design: contradicts the vendor-by-discipline split. Putting UI (GPT) and code (Claude) for the same feature in separate nodes is exactly the Flappy Bird setup, where implicit style and architecture decisions diverge.
- [Moderate] Google/MIT et al. found that architectures without centralized verification propagate errors more than centralized ones; independent multi-agent setups amplified errors 17.2x per the Google summary — [arXiv 2512.08296](https://arxiv.org/abs/2512.08296); [Google Research blog](https://research.google/blog/towards-a-science-of-scaling-agent-systems-when-and-why-agent-systems-work/)

### Inferences
- The three biggest MAST failure clusters map directly onto the user's design. Specification (~44%) is addressed by human plan approval. Misalignment (~32%) is worsened by vendor handoffs and mitigated by shared memory. Verification (~24%) is addressed by cross-model review only if the review is grounded.
- Because "incorrect verification" (9.1%) outnumbers "no verification" (8.2%), a cross-vendor LLM reviewer should be treated as one more fallible signal. Reviews should be anchored to tests, builds, screenshots/visual diffs, and citations where possible.
- A centralized integrator/verifier at each parent node (not peer-to-peer node chatter) is the architecture most consistent with both MAST's +15.6% verification result and Kim et al.'s error-propagation result.

### Gaps
- MAST's per-framework failure rates are only in a figure (Fig. 5); I could not extract them. I found no MAST-style frequency study specific to heterogeneous (multi-vendor) teams or to CLI coding agents like Claude Code, Codex CLI, or Gemini CLI.
- Kim et al.'s centralized-architecture error-amplification factor (I recall ~4.4x vs 17.2x) and the ~45% capability-saturation threshold could not be confirmed from the abstract page fetched. Treat them as unverified.

---

## 2. When does multi-agent beat a single strong agent, and when not (including coding, parallel agents, worktrees)?

### Takeaway
Multi-agent wins on breadth-first, decomposable, read-heavy work such as research and parallel information gathering. It loses or merely ties on sequential, tightly coupled, write-heavy work, which describes most coding. The best controlled evidence (Kim et al. 2025/26) ranges from +80.8% on decomposable tasks to -70% on sequential planning, with diminishing returns as the single-agent baseline gets stronger. For coding specifically, a Nov 2026 controlled study found parallel subagents add only ~1-5 pp at up to 3.8x cost, and a one-sentence "self-check" prompt recovers most of the gain.

### Cited Findings
- [Weak, vendor internal eval] Anthropic's multi-agent research system (Claude Opus 4 lead + Sonnet 4 subagents) outperformed single-agent Opus 4 by 90.2% on an internal research eval. Parallelization "cut research time by up to 90% for complex queries" — [Anthropic Engineering](https://www.anthropic.com/engineering/multi-agent-research-system)
- [Weak, vendor] On BrowseComp, three factors explained 95% of performance variance, and token usage alone explained 80% (the others were tool-call count and model choice). In other words, much of the multi-agent gain comes from spending more tokens — [Anthropic Engineering](https://www.anthropic.com/engineering/multi-agent-research-system)
- [Weak, vendor] Anthropic says multi-agent is a poor fit for domains that need all agents to share the same context or that have many inter-agent dependencies, and that "most coding tasks involve fewer truly parallelizable tasks than research" — [Anthropic Engineering](https://www.anthropic.com/engineering/multi-agent-research-system)
  - Design: contradicts a tree that parallelizes coding work by default. Suggests fanning out mainly for research, exploration, and independent modules.
- [Weak, practitioner] Cognition (June 2025): "in 2025, running multiple agents in collaboration only results in fragile systems", because decision-making is "too dispersed" and context cannot be shared thoroughly. It recommends a single-threaded linear agent plus a context-compression model for long tasks. It notes approvingly that Claude Code subagents do not work in parallel with the main agent and are mostly used to answer narrow questions rather than write code — [Cognition](https://cognition.com/blog/dont-build-multi-agents)
  - Design: suggests change. Default to one "owner" agent per coherent artifact, and use other nodes as read-only investigators or reviewers rather than co-writers.
- [Moderate] Kim et al., "Towards a Science of Scaling Agent Systems" (arXiv 2512.08296, v3 Apr 2026): 260 configurations, 6 benchmarks, 5 architectures (single agent; Independent, Centralized, Decentralized, Hybrid MAS), 3 LLM families, with tools, prompts, and compute standardized. Results relative to single agent range from +80.8% (decomposable financial reasoning) to -70.0% (sequential planning). Coordination gives diminishing returns once single-agent baselines are strong, and tool-heavy tasks incur multi-agent overhead. Their model picks the best architecture for 87% of held-out configurations — [arXiv 2512.08296](https://arxiv.org/abs/2512.08296)
- [Moderate] The v1 version of the same paper reported that every MAS variant degraded sequential-reasoning performance (PlanCraft) by 39-70% across 180 configurations — [Google Research blog](https://research.google/blog/towards-a-science-of-scaling-agent-systems-when-and-why-agent-systems-work/); [arXiv 2512.08296v1](https://arxiv.org/abs/2512.08296v1)
- [Weak, secondary summary; verify] A secondary write-up reports that on a 20-task SWE-bench Verified sample, every MAS architecture tested was 2.1%-14.9% worse than a single agent, attributed to strong single-agent baselines — [Medium summary](https://medium.com/@mjgmario/single-agent-vs-multi-agent-systems-when-coordination-helps-hurts-and-pays-off-57735ee7916d)
- [Moderate] Lyu, Yin, Zhang (arXiv 2611.33893, submitted 25 Nov 2026), "When Are Parallel Subagents Effective for Coding?": on repository-construction tasks (NL2Repo, ProgramBench) with GPT-5.6 Sol, compared at equal time and equal cost. Parallel subagents add "only about 1 to 5 percentage points" hidden-test pass rate on random tasks, at up to 3.8x single-agent cost. Gains are larger on hard tasks via three mechanisms:
  - (a) Self-checking: one instruction telling the single agent to probe the reference program first recovers most of the gain at a fraction of the cost, and the effect shrinks with newer models (GPT-6.1 Sol) that self-check more.
  - (b) Fresh context: a single agent that periodically restarts with an empty conversation progresses faster than one that resumes.
  - (c) Modularity: multi-agent runs produce more modular code.
  - A smaller replication with Opus 5.5 on Claude Code showed similar patterns. Otherwise "subagents mainly add cost."
  - [arXiv 2611.33893](https://arxiv.org/abs/2611.33893)
  - Design: strongly relevant. Per-node worktrees and parallel nodes are justified for hard, modular builds. For typical tasks, explicit self-verification instructions and periodic fresh-context restarts (which the tree structure provides naturally) capture most of the benefit more cheaply.
- [Moderate] An empirical evaluation of agent frameworks on code-centric SE tasks found single-agent systems had superior repair effectiveness across all 12 repositories compared with multi-agent systems — [arXiv 2511.00872](https://arxiv.org/pdf/2511.00872)
- [Moderate] An analysis of SWE-bench leaderboard submissions found "no single architecture prevails". At least one submitter moved to a single primary agent for more consistent and reliable results — [arXiv 2506.17208](https://arxiv.org/pdf/2506.17208)
- [Moderate, narrow] A multi-agent bug-detection system beat single agents by 39.7 pp, but only on a 29-sample hand-curated set. This shows multi-agent verification can help in narrow review settings — [arXiv 2511.16708](https://arxiv.org/pdf/2511.16708)

### Inferences
- The evidence supports the tree as a decomposition and isolation structure: fresh context per node, worktrees, and a modular code shape. It does not support parallel collaboration on coupled code as a default accuracy booster. Use fan-out where subtasks are truly independent (separate modules with stable interfaces, research, test generation, alternative-solution exploration) and keep sequential chains single-owner.
- Capability saturation means the benefit of the tree shrinks with each frontier model release. The design should make "single agent with good tools and self-checking" a first-class mode, and benchmark the tree against it on the user's own tasks.
- Cognition's context-sharing principle implies that shared memory should carry decisions and rationale (style, interfaces, assumptions), not just outputs. Child nodes should receive the parent's relevant trace or decision log, not a one-line subtask.

### Gaps
- I found no controlled study isolating git-worktree-based parallel agents (merge-conflict rates, integration failures) against a single agent. Lyu et al.'s abstract does not report merge/integration failures.
- I found no 2026 follow-up from Cognition updating its June 2025 stance (none was visible on its blog index).
- Anthropic's 90.2% figure is an internal, unpublished eval of research (not coding) tasks with older models (Claude 4 generation, mid-2025), so it may be outdated.

---

## 3. Heterogeneous / multi-model collaboration: Mixture-of-Agents, debate, cross-vendor verification, self-preference bias. Does model diversity measurably help?

### Takeaway
Evidence for diversity is mixed. Debate generally does not beat self-consistency at equal compute. "Self-MoA" (sampling the single best model repeatedly) usually beats mixing different models, even on tasks constructed so that each model specializes. Self-preference and similarity ("affinity") bias in LLM judges are real, which supports using a different vendor as reviewer. But models' errors are becoming more correlated as they get more capable, and ensembles of detectors sometimes do no better than the best single model. Cross-family verification helps most when errors are model-specific; it is not a reliable hallucination catcher on its own.

### Cited Findings
- [Strong, peer-reviewed] Original Mixture-of-Agents (Wang et al. 2024) reported that layering multiple different LLMs (proposers + aggregator) consistently beat single-model setups in its single-layer comparisons — [arXiv 2406.04692](https://arxiv.org/pdf/2406.04692)
- [Strong, TMLR 2026] "Rethinking Mixture-of-Agents" (Li, Lin, Xia, Jin, Princeton): MoA is highly sensitive to proposer quality, and mixing different LLMs often lowers average quality. Self-MoA (aggregating multiple samples from only the top model) beat standard mixed MoA in many scenarios, including +6.6% on AlpacaEval 2.0. In a constructed task where each model excels at a different subtask, the best mixed-MoA strategies beat Self-MoA by only 0.17% and 0.35% — [arXiv 2502.00674](https://arxiv.org/abs/2502.00674); [TMLR 2026](https://mlanthology.org/tmlr/2026/li2026tmlr-rethinking/)
  - Design: contradicts "assign each vendor to what it is best at" as a large-gain strategy. Even when specialization is engineered in, mixing gives near-zero gains over the single best model sampled multiple times.
- [Strong, peer-reviewed] Huang et al. ("LLMs Cannot Self-Correct Reasoning Yet") has a section titled "Multi-agent debate does not outperform self-consistency". With an equal number of responses, debate significantly underperformed simple majority voting on GSM8K, and gains came from sample consistency, not correction — [arXiv 2310.01798](https://arxiv.org/pdf/2310.01798)
- [Strong, ICML 2024] Smit et al., "Should we be going MAD?": multi-agent debate does not reliably outperform self-consistency or multi-path ensembling — [arXiv 2311.17371](https://arxiv.org/html/2311.17371v3)
- [Moderate] Zhang et al., "Stop Overvaluing Multi-Agent Debate" (4 models, 9 benchmarks): MAD often fails to beat CoT and Self-Consistency even with much more inference compute. However, model heterogeneity (different models as debaters) improved MAD, and the authors recommend embracing it — [arXiv 2502.08788](https://arxiv.org/abs/2502.08788)
- [Moderate] Contradicting that, a Johns Hopkins study found debate can harm group performance, particularly with heterogeneous LLM agents (for example, a weaker agent persuading a stronger one) — [arXiv 2509.05396](https://arxiv.org/pdf/2509.05396v2)
  - Design: suggests change. Do not let models "debate" to consensus. Use cross-model review as an independent critique that the owner agent or human adjudicates, ideally with evidence (tests, citations).
- [Strong, NeurIPS 2024 oral] Panickssery et al.: GPT-3.5 Turbo, GPT-4, and Llama 2 disproportionately favor their own summaries over other LLMs' and humans'. Self-preference strength correlates linearly with self-recognition ability — [arXiv 2404.13076](https://arxiv.org/pdf/2404.13076v1)
  - Design: supports cross-vendor review rather than self-review.
- [Moderate] Chen et al. 2025, "Do LLM Evaluators Prefer Themselves for a Reason?": better generators are better judges, and much measured self-preference in capable models is legitimate. Harmful self-preference appears when the evaluator is wrong, and long-CoT reasoning before the verdict mitigates it — [arXiv 2504.03846](https://arxiv.org/html/2504.03846v3)
- [Moderate, 2026] "Are LLM Evaluators Really Narcissists?" argues evaluator uncertainty accounts for an average 89.6% of measured self-preference. This substantially reduces, but does not eliminate, the evidence for bias — [arXiv 2601.22548](https://arxiv.org/pdf/2601.22548)
- [Strong, ICML 2025 spotlight] Goel et al., "Great Models Think Alike and this Undermines AI Oversight": LLM-judge scores correlate with judge-candidate similarity (average Pearson r = 0.84) even after controlling for accuracy ("affinity bias"). Model mistakes are becoming more similar as capabilities increase, which raises the risk of correlated failures in AI-oversees-AI setups. The authors released the `lm-sim` package to measure similarity (CAPA) — [arXiv 2502.04313](https://arxiv.org/abs/2502.04313)
  - Design: supports using a different vendor as reviewer (lower affinity), but warns that cross-vendor review gives diminishing independent signal over time. Suggests measuring reviewer-author error overlap on the user's own tasks.
- [Moderate, EMNLP 2025] "Too Consistent to Detect": self-consistent errors (the model is confidently and consistently wrong) are model-specific and rarely overlap across LLMs. Verifiers from a different model series outperformed same-series verifiers, and larger verifiers did better. This was a hidden-state probe method, not plain prompting — [arXiv 2505.17656](https://arxiv.org/html/2505.17656v3)
  - Design: the most direct support found for "a different vendor catches errors the author cannot see", with the caveat about method.
- [Moderate] Counter-evidence: in hallucination detection on authentic LLM-human interactions, no ensemble configuration beat the best single model on any metric, attributed to correlated errors among detectors — [arXiv 2510.10539](https://arxiv.org/pdf/2510.10539)
- [Moderate] A cross-family LLM ensemble for vulnerability detection/repair reported 10-12% detection gains, but on some detection tasks most individual models outperformed the ensemble — [arXiv 2512.12536](https://arxiv.org/pdf/2512.12536)

### Inferences
- Keep cross-vendor review, but reframe it. It is a cheap, independent second opinion that reduces self-preference and affinity bias. It is not a hallucination firewall. Its value is highest when the reviewer must point to concrete evidence (failing test, missing citation, rendered-UI screenshot mismatch) and when the reviewer reasons before giving a verdict (per Chen et al.).
- Drop any debate-to-consensus mechanism. The evidence says debate rarely beats sampling the best model several times, and it can degrade with heterogeneous agents.
- If the goal is quality on a subtask, "best single model, k samples, self-aggregate" (Self-MoA) is a strong and cheaper baseline to compare against "route to a specialist vendor".
- Blind the reviewer to the author's identity where possible, and log reviewer-author disagreement rates per model pair. If two vendors agree almost always, the second review adds little.

### Gaps
- I found no controlled study directly comparing "same-model self-review" vs "cross-vendor review" for catching bugs or hallucinations in agentic coding outputs (as opposed to QA/summarization or probe-based detection).
- I found no study of heterogeneous teams built specifically from Claude Code + Codex CLI + Gemini CLI.

---

## 4. Is there credible benchmark evidence (late 2026) for "Claude best at code, GPT best at UI/visual design, Gemini best at language/writing"?

### Takeaway
Not as stated. Late-2026 leaderboards are noisy, contradict each other, and reshuffle within weeks of each release. Claude models lead or co-lead LMArena WebDev (web UI). GPT leads Terminal-Bench 2.0 per aggregators. Design Arena's top spot rotates (Meta Muse, GPT Sol, GLM, Claude Fable). On creative writing, Claude Opus 5.5 and Gemini 4 Argon were statistically tied in November 2026. Hard-coding vendor roles is not supported; routing should be configurable and re-validated per release on the user's own tasks.

### Cited Findings
- **Coding / terminal agents**
  - [Weak, aggregator] Terminal-Bench 2.0: GPT-5.5 reported top at 84.7%, ahead of GPT-5.4 at 81.8% — [BenchLeader](https://www.benchleader.com/benchmarks/terminal_bench_2). Another board lists GPT-5.5 leading at 0.827 — [llm-stats](https://llm-stats.com/benchmarks/terminal-bench-2).
  - [Weak, aggregator] An October 2026 board had Claude Mythos Preview second at 82.0 and Gemini 3.1 Pro Preview at 68.5 — [LLMLearner](https://llmlearner.com/rankings/terminalbench-2)
  - Design: contradicts "Claude is best at code" as a blanket rule. On terminal/agentic coding, GPT led per aggregators.
  - [Weak, vendor-reported mix] SWE-bench Pro: one November 2026 page lists vendor-reported Claude Opus 5.5 at 89.9% and Claude Sonnet 5.5 at 81.3%, while Scale's public set shows Gemini 3.1 Pro at 54.2%. Different benchmark versions (Pro vs Pro V2) and vendor vs. independent scoring make these numbers non-comparable — [Morph](https://www.morphllm.com/terminal-bench-2); [LLMLearner SWE-Bench Pro V2](https://llmlearner.com/rankings/swe-bench-pro-v2)
- **Web UI / visual design**
  - [Weak, aggregator citing official snapshot] LMArena (now "Arena") WebDev: Claude Opus 5.5 was #1 at ~1814 ±12 in a Nov 6, 2026 snapshot — [Developers Digest](https://www.developersdigest.tech/benchmarks/lmarena). Another source had Opus 5.5 at 1810, GPT-6 Astra at 1773, and Claude Sonnet 5.5 at 1770 — [FreakyJolly Nov 2026](https://freakyjolly.com/best-ai-model-leaderboard-november-2026/). Claude Fable 5.2 (xHigh) was then added to Code Arena WebDev and some sources place it #1 — [LMArena changelog](https://news.lmarena.ai/leaderboard-changelog/).
  - Design: contradicts "GPT best at UI". On the largest human-preference web-UI board, Claude models led in Nov 2026.
  - [Weak, official board snapshot] Design Arena "Website" board (updated Nov 29, 2026): #1 Muse Wonder (max) at 1367, #2 Claude Fable 5.2 at 1351 — [Design Arena](https://www.designarena.ai/leaderboard/website). An aggregator lists GPT-6.2 Sol at 1413 as best for design in Dec 2026 (different board or later snapshot; unconfirmed) — [modelgrep](https://modelgrep.com/best/design).
  - [Weak] Design Arena's own blog has reported GPT-5.6 Sol and, later, GLM 5.2 as #1 on its single-turn HTML Web Design board at different times — [Design Arena blog](https://www.designarena.ai/blog)
  - Design: partial support at most. GPT models periodically top Design Arena boards, but so do Meta, Zhipu (GLM), and Anthropic models, and leaders differ by sub-board (Website, UI Component, Frontend).
- **Language / writing**
  - [Weak, aggregator] As of Nov 6, 2026, LMArena Creative Writing was a statistical tie: Claude Opus 5.5 at 1,520 and Gemini 4 Argon at 1,517 (overlapping intervals), with GPT-6 Astra at 1,450 ±11 — [BenchLM](https://www.benchlm.ai/blog/posts/best-llm-writing)
  - [Weak] In June 2026, claude-opus-4-6-thinking led creative writing (1497), Anthropic held 6 of the top 10 spots, and Google held 3 — [OfficeChai](https://officechai.com/learn/these-are-the-best-ai-models-for-creative-writing-june-2026/)
  - [Weak] An Aug 31, 2026 analysis is titled to the effect that writing leaderboards disagree (title only seen) — [Digital Applied](https://www.digitalapplied.com/blog/which-ai-model-writes-best-leaderboards-disagree)
  - Design: partial support. Gemini is co-top for writing, but Claude is tied with it, so "Gemini for writing" is defensible on taste or cost, not on a clear capability edge.
- **Volatility**
  - [Weak] Within a single month (Nov 2026), the WebDev #1 reportedly changed (Opus 5.5 to Fable 5.2), and Design Arena's #1 differs between snapshots days apart — [LMArena changelog](https://news.lmarena.ai/leaderboard-changelog/); [Design Arena](https://www.designarena.ai/leaderboard/website); [modelgrep](https://modelgrep.com/best/design)

### Inferences
- The three role assumptions score roughly: "Claude = code" is contested (GPT leads Terminal-Bench 2.0 per aggregators; Claude is strong on SWE-bench-style and WebDev); "GPT = UI/visual design" is weak (Claude leads WebDev Arena; Design Arena leadership rotates); "Gemini = writing" is partial (tied with Claude).
- Rankings move within weeks of releases, so any static mapping will be stale within one or two release cycles. Implement routing as a config table with per-task-type evals the user can re-run (a small golden set per node type), rather than baked-in vendor roles.
- Arena-style Elo gaps of 10-40 points at the top are often within or near confidence intervals. They measure crowd preference on short single-turn prompts, not long agentic tasks inside a shared codebase. They are weak evidence for routing decisions in a long-horizon tool.
- Practical considerations that are not capability (CLI tool quality, rate limits, price, context window, sandboxing behavior of Claude Code / Codex CLI / Gemini CLI) may matter more for per-node assignment than leaderboard deltas.

### Gaps
- Most late-2026 leaderboard numbers here come from third-party aggregators that disagree with each other. I could not directly fetch live official boards (arena.ai, tbench.ai, swebench.com, designarena.ai) for a single consistent snapshot. Several aggregator entries (e.g., "SWE-Bench Pro V2" scores of 94-99%, a "Macaron" Terminal-Bench entry) look unreliable or non-standard.
- I found no benchmark measuring "visual design quality" in an agentic, multi-file, existing-codebase setting comparable to the user's use case, and none measuring long-form writing inside agentic workflows.

---

## 5. Human-in-the-loop evidence: do plan approval and mid-run intervention measurably improve long agentic tasks?

### Takeaway
There is moderate evidence that a human or human-proxy in the loop substantially raises task completion: Magentic-UI went from 30.3% to 51.9% on GAIA validation with a simulated user holding side information, while asking for help in only ~10% of tasks. Effects of plan approval alone have not been isolated. METR's time-horizon data shows reliability falls off sharply with task length: 80%-success horizons are several times shorter than 50% horizons. This supports checkpoints and intervention on long trees.

### Cited Findings
- [Moderate] Magentic-UI (Microsoft Research, arXiv 2507.22358): autonomous Magentic-UI (o4-mini) scored 42.52 on the GAIA test set vs Magentic-One 38.00, vs human 92.00 — [arXiv 2507.22358](https://arxiv.org/html/2507.22358v1)
- [Moderate] On the GAIA validation subset with simulated users, a same-capability simulated user holding side information (the human-written task plan) raised task completion "from a 30.3% task-completion rate to a 51.9%" (71% relative). A smarter-model simulated user gave 42.6%. Help was requested in 10% of tasks (about 1.1 times each), and the user supplied the final answer in 18% of tasks. With the smarter-model user, help was requested in 4.3% of tasks — [arXiv 2507.22358](https://arxiv.org/html/2507.22358v1); [MSR blog](https://www.microsoft.com/en-us/research/blog/magentic-ui-an-experimental-human-centered-web-agent/)
  - Design: supports human intervention at nodes, and suggests the biggest value comes from the human supplying information the agent lacks (plans, preferences, ground truth), not just approving.
- [Moderate] The simulated-user results combine co-planning, co-tasking, and help requests. The paper does not isolate the effect of plan approval — [arXiv 2507.22358](https://arxiv.org/html/2507.22358v1)
- [Moderate, small qualitative study] Magentic-UI user study (12 participants, ~1 hour each): SUS 74.58, and 75% found it easy to use, but only 41.7% would use it frequently. Participants edited plans mostly to add subjective preferences. Action guards were endorsed for high-risk actions (payment) but seen as unnecessary for low-risk ones. Participants wanted more clarifying questions on underspecified tasks. Latency was the top complaint (8 of 12) — [arXiv 2507.22358](https://arxiv.org/html/2507.22358v1)
  - Design: supports plan approval (people do edit plans) and per-node intervention. Suggests risk-tiered approval gates (approve plan and irreversible/merge actions, not every step) and agent-initiated clarification requests to address MAST FM-2.2.
- [Weak, vendor] Anthropic: human testers caught what automated evals missed, such as hallucinated answers on unusual queries, system failures, and a bias toward "SEO-optimized content farms" as sources. Adding source-quality heuristics to prompts fixed the latter. "manual testing remains essential" — [Anthropic Engineering](https://www.anthropic.com/engineering/multi-agent-research-system)
  - Design: supports user-verified corrections in shared memory; human corrections can be turned into durable prompt or heuristic fixes.
- [Strong, but secondary sources for latest numbers] METR's March 2025 time-horizon paper found the length of software tasks frontier models could complete at 50% success doubled roughly every 7 months from 2019-2024. Time Horizon 1.1 (Jan 2026) gave a post-2023 doubling of ~130.8 days (~4.3 months) — [Wikipedia: METR](https://en.wikipedia.org/wiki/METR); [Ground Truth](https://groundtruth.day/news/metr-task-horizons-three-point-six-months.html)
- [Weak, secondary; verify on metr.org] METR's Q4 2026 capability update (reportedly Nov 20, 2026) estimates a combined-suite doubling time of ~3.61 months (95% CI 2.08-4.94), and 1.65 months (CI 0.79-3.99) on the verifiable TH2 subset — [Pebblous summary](https://blog.pebblous.ai/report/metr-time-horizon-eval-cost-2026-11/en/); [Ground Truth](https://groundtruth.day/news/metr-task-horizons-three-point-six-months.html)
- [Weak, secondary] Wikipedia lists Claude Mythos as the latest measured model, with a 50% time horizon "likely at least 16 hours" but an 80% time horizon of 3 h 6 min — [Wikipedia: METR](https://en.wikipedia.org/wiki/METR)
  - Design: supports human checkpoints. A ~5x gap between 50% and 80% horizons means multi-hour trees will often contain failing branches. Nodes sized to fit within the 80% horizon, plus human review at parent nodes, matches the reliability curve.
- [Moderate, critique] There are published challenges to the exponential-trend interpretation of time horizons — [arXiv 2602.04836](https://arxiv.org/pdf/2602.04836)

### Inferences
- Human plan approval targets the single largest MAST failure class (specification, ~44%) and is consistent with Magentic-UI users' plan-editing behavior. It is well-motivated, though its isolated effect size is unmeasured.
- The highest-leverage human input is information, not permission: clarifying requirements, supplying taste or preferences, and confirming facts. The design should let nodes ask (agent-initiated escalation) and not only let humans interrupt.
- Latency and approval fatigue are the main costs. Gate on risk and uncertainty (plan, irreversible ops, merges, low reviewer agreement) rather than every node.
- Rapidly growing time horizons mean more of the tree can collapse into fewer, longer single-agent nodes with each model generation. Decomposition depth should be adaptive, not fixed.

### Gaps
- I found no controlled study isolating the effect of plan-approval-only vs. no-approval on long agentic coding tasks, or measuring intervention timing (early vs. late) effects.
- The latest METR numbers (Q4 2026, Claude Mythos) are from secondary sources. I did not fetch metr.org directly.
- I did not verify in this session METR's 2025 developer-productivity RCT (experienced OSS developers reportedly slower with AI tools), which may bear on human-AI workflow overheads.

---

## 6. Cost and latency realities of many parallel agents; practical guidance on when to fan out

### Takeaway
Multi-agent runs cost roughly 4x (single agent vs chat) to 15x (multi-agent vs chat) in tokens. In coding, parallel subagents cost up to 3.8x for 1-5 pp gains. Parallelism buys wall-clock speed (up to 90% faster on research), not cheaper or necessarily better answers. Fan out only for high-value, decomposable, read-heavy or modular work, with explicit effort-scaling rules and termination criteria.

### Cited Findings
- [Weak, vendor] "agents typically use about 4x more tokens than chat interactions", and multi-agent systems use about 15x more than chat. Multi-agent only makes sense where the task value justifies the cost — [Anthropic Engineering](https://www.anthropic.com/engineering/multi-agent-research-system)
- [Weak, vendor] Effort-scaling rules embedded in prompts: simple fact-finding = 1 agent with 3-10 tool calls; direct comparisons = 2-4 subagents with 10-15 calls each; complex research = 10+ subagents. Without such rules, early versions spawned 50 subagents for simple queries — [Anthropic Engineering](https://www.anthropic.com/engineering/multi-agent-research-system)
  - Design: suggests change. Add explicit fan-out budgets per node type and a cost cap per subtree.
- [Weak, vendor] Parallelization "cut research time by up to 90% for complex queries", and a self-improved tool description cut task completion time by 40% — [Anthropic Engineering](https://www.anthropic.com/engineering/multi-agent-research-system)
- [Moderate] Coding: parallel subagents cost up to 3.8x single-agent cost for ~1-5 pp gains on random repo-construction tasks. A one-line self-check prompt recovers most of the gain cheaply, and periodic fresh-context restarts help long runs — [arXiv 2611.33893](https://arxiv.org/abs/2611.33893)
- [Moderate] Fan-out pays off on decomposable tasks (up to +80.8%) and hurts on sequential ones (down to -70%). Returns diminish as single-agent baselines strengthen, and tool-heavy tasks carry extra coordination overhead — [arXiv 2512.08296](https://arxiv.org/abs/2512.08296)
- [Strong] Unbounded loops are a top failure mode: step repetition 15.7% and unaware of termination conditions 12.4% of MAST traces — [arXiv 2503.13657v3](https://arxiv.org/html/2503.13657v3)
- [Moderate] Debate and mixed-model ensembles add compute without reliable gains over self-consistency or Self-MoA at equal budget — [arXiv 2310.01798](https://arxiv.org/pdf/2310.01798); [arXiv 2502.08788](https://arxiv.org/abs/2502.08788); [arXiv 2502.00674](https://arxiv.org/abs/2502.00674)
- [Moderate, small study] Latency was the most common complaint in a human-in-the-loop agent UI (8 of 12 participants) — [arXiv 2507.22358](https://arxiv.org/html/2507.22358v1)

### Inferences
Practical fan-out checklist derived from the cited evidence:
1. Fan out when subtasks are independent (no shared mutable state, stable interfaces), read-heavy or exploratory, or need fresh context, and when the task value justifies a 4-15x token multiplier.
2. Do not fan out sequential or tightly coupled code changes, or a single artifact that needs a consistent style. Keep these single-owner.
3. Always keep a centralized verifier or integrator at the parent.
4. Always set per-node termination criteria and iteration/token caps.
5. Always add an explicit self-check instruction to every node.
6. Always benchmark against a single-agent baseline on the user's own tasks.

Further inferences:
- Per-node worktrees are the right isolation primitive for parallel write nodes. The cost to plan for is integration (merge and reconcile), which the literature has not quantified.
- Running three vendors' CLIs concurrently multiplies rate-limit, auth, and billing surfaces. Budget accounting should be per vendor and per subtree.

### Gaps
- I found no published cost or latency measurements for running Claude Code, Codex CLI, and Gemini CLI concurrently, nor any data on merge-conflict or integration-rework costs for worktree-parallel agents.
- Anthropic's 4x/15x multipliers are from mid-2025 research workloads with Claude 4-era models. Current-generation multipliers for coding trees are unmeasured in the sources found.

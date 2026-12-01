# Agent identity, registry/discovery and inter-agent communication: mature approaches compared with the two-layer "manager" design

Legend for mapping tags used below. **L1** = code-based registry of node "cards" plus a query tool. **L2** = rule-based approval of direct node-to-node "discussion" channels, with escalation to the human, parent notification and decisions auto-written to shared memory. **D** = detectors for file-ownership overlap and wait-cycles (deadlock). **T** = task dispatch/reporting only along the tree. Tags: [MATCH] means the user's design already does this. [IMPROVE] means borrow this. [CONTRA] means evidence or a standard cuts against this. Snapshot date: Dec 2026.

## Q1. Modern LLM-agent protocols: A2A, ACP, MCP, AGNTCY/OASF, ANP and naming proposals. What is in an Agent Card, how does discovery work, and how mature are they?

### Takeaway
A2A v1.0 is the de facto agent-to-agent standard. It sits under the Linux Foundation and became an Agentic AI Foundation (AAIF) "Growth Stage" project in Aug 2026, and IBM's ACP has been folded into it. Its Agent Card is a *static capability advertisement*: name, description, interfaces, version, skills with tags, security schemes and signatures. It has **no fields for runtime state** such as status, current task, parent or owned files. A2A also **deliberately does not standardize a registry API**. MCP is agent-to-tool, and it is the natural way to expose the user's registry query tool. AGNTCY (directory/OASF/identity), ANP and the IETF "ANS" drafts are less mature. Most are still proposals or individual Internet-Drafts.

### Cited Findings

**A2A: spec version and Agent Card schema (primary source)**
- The latest released spec is **1.0.0**. Earlier versions were 0.3.0, 0.2.6 and 0.1.0. — [A2A Specification](https://a2a-protocol.org/latest/specification/)
- AgentCard fields per spec §4.4.1:
  - Required: `name`, `description`, `supportedInterfaces` (array of AgentInterface), `version`, `capabilities`, `defaultInputModes`, `defaultOutputModes`, `skills`.
  - Optional: `provider` (an AgentProvider with `organization` and `url`), `documentationUrl`, `securitySchemes`, `securityRequirements`, `signatures`, `iconUrl`.
  - Source: [A2A Specification §4.4](https://a2a-protocol.org/latest/specification/)
- AgentSkill fields per §4.4.5. Required: `id`, `name`, `description`, `tags`. Optional: `examples`, `inputModes`, `outputModes`, and a **per-skill `securityRequirements`**. — [A2A Specification §4.4.5](https://a2a-protocol.org/latest/specification/)
- AgentCapabilities: `streaming`, `pushNotifications`, `extensions` (an array of AgentExtension) and `extendedAgentCard`. AgentInterface carries a `tenant` value, which supports multi-tenancy. — [A2A Specification](https://a2a-protocol.org/latest/specification/)
- Card signing (§8.4) is optional and uses JWS (RFC 7515):
  - The card is canonicalized with JCS (RFC 8785), with the `signatures` field excluded.
  - The protected header must carry `alg` and `kid`.
  - Clients should verify at least one signature, and must not use expired or revoked keys.
  - Source: [A2A Specification §8.4](https://a2a-protocol.org/latest/specification/)
- Task lifecycle states:
  - Non-terminal: `TASK_STATE_SUBMITTED`, `WORKING`, `INPUT_REQUIRED`, `AUTH_REQUIRED`.
  - Terminal: `COMPLETED`, `FAILED`, `CANCELED`, `REJECTED`.
  - Plus `UNSPECIFIED`.
  - Task IDs are server-generated. Agents "MUST reject messages containing mismatching `contextId` and `taskId`". `contextId` groups the turns of a multi-turn interaction.
  - Source: [A2A Specification](https://a2a-protocol.org/latest/specification/)
- Discovery works three ways:
  1. A well-known URI, `https://{domain}/.well-known/agent-card.json` (RFC 8615).
  2. Curated registries or catalogs that clients query "by criteria such as skills, tags, or provider".
  3. Direct configuration.
  - Explicitly: "The current A2A specification does not prescribe a standard API for curated registries". The community "explores standardizing registry interactions", with no timeline given.
  - Source: [A2A Agent Discovery topic](https://a2a-protocol.org/latest/topics/agent-discovery/)
- Security guidance for cards:
  - Use authenticated extended cards for sensitive details.
  - Protect the card endpoint with mTLS or OAuth.
  - Registries may do **selective disclosure**, meaning they return different cards depending on client identity.
  - Do not embed static secrets in cards.
  - Source: [A2A Agent Discovery topic](https://a2a-protocol.org/latest/topics/agent-discovery/)
- Documentation drift: the discovery topic page still describes a card "Service endpoint: `url`", but the 1.0 spec table uses `supportedInterfaces`. Treat topic pages as partly pre-1.0. — [Discovery topic](https://a2a-protocol.org/latest/topics/agent-discovery/) vs [Spec](https://a2a-protocol.org/latest/specification/)

**A2A: governance, maturity and adoption**
- Official blog posts:
  - 27 Aug 2026: A2A was accepted as a "Growth Stage project" at the AAIF.
  - 1 Oct 2026: an official `a2a` CLI to "discover, message, and manage agents" from shell or CI.
  - Source: [A2A blog](https://a2a-protocol.org/latest/blog/)
- Google donated A2A to the Linux Foundation in June 2025. A2A then joined MCP at the AAIF in Aug 2026. This comes from a secondary source, and secondary sources disagree on whether the date was 17 or 27 Aug. The official blog post is dated 27 Aug. — [ai-solutions.wiki](https://ai-solutions.wiki/news/a2a-joins-agentic-ai-foundation/); [A2A blog](https://a2a-protocol.org/latest/blog/)
- v1.0 release date: most secondary sources say **12 Mar 2026** and one says 9 Apr 2026. The April date may be the LF announcement rather than the spec release. A v1.0.1 patch followed in May 2026, covering media types, error mappings and task-state examples. — [VESS Labs](https://note.com/vesslabs/n/n3149b7bfba18?hl=en); [Perea guide](https://www.perea.ai/research/a2a-protocol-v0.3-implementation); [AGORÀ](https://agora-intelligence.com/en/blog/a2a-protocol-v1-agent-communication-infrastructure/); [TestMu AI](https://www.testmuai.com/blog/a2a-protocol-v1/)
- Adoption and bindings per LF April 2026 figures, as reported second-hand:
  - Supporters grew from 50 to more than 150 organizations.
  - SDKs exist in 5 languages.
  - Three bindings: JSON-RPC 2.0/HTTPS, gRPC, and HTTP+JSON/REST.
  - Source: [Arun Baby](https://www.arunbaby.com/ai-agents/0096-a2a-protocol-standard-150-orgs/); [TestMu AI](https://www.testmuai.com/blog/a2a-protocol-v1/)

**IBM ACP merged into A2A (superseded)**
- IBM Research states that ACP "is now part of A2A under the Linux Foundation". The ACP team is winding down active development and contributing its technology to A2A. — [IBM Research ACP project](https://research.ibm.com/projects/agent-communication-protocol); [IBM Think: ACP](https://www.ibm.com/think/topics/agent-communication-protocol)
- IBM's Kate Blair joined the A2A Technical Steering Committee, alongside Google, Microsoft, AWS, Cisco, Salesforce, ServiceNow and SAP. — [LF AI & Data announcement](https://lfaidata.foundation/?p=7689)
- BeeAI now runs on A2A. An `A2AServer` adapter exposes BeeAI agents, and `A2AAgent` consumes external A2A agents. — [IBM Research ACP project](https://research.ibm.com/projects/agent-communication-protocol)
- **Treat ACP as superseded.** Do not design against it.

**MCP and the official MCP Registry (agent-to-tool, not agent-to-agent)**
- The MCP Registry is "currently in preview. Breaking changes or data resets may occur before general availability". — [MCP Registry: About](https://modelcontextprotocol.io/registry/about)
- What it stores:
  - It holds **metadata only**, in `server.json`: a unique reverse-DNS name (e.g. `io.github.user/server-name`), the location (npm package or remote URL), execution instructions and capabilities.
  - It does not host code.
  - Namespace ownership is verified via GitHub, DNS or HTTP challenge.
  - Source: [MCP Registry: About](https://modelcontextprotocol.io/registry/about)
- Federation model:
  - The registry is meant for downstream aggregators. Hosts should not consume it directly.
  - It publishes an OpenAPI spec that private and sub-registries can implement.
  - It **does not support private servers**. For those, "host your own private MCP registry".
  - Source: [MCP Registry: About](https://modelcontextprotocol.io/registry/about)
- MCP governance moved to the AAIF in Dec 2025, so MCP and A2A now sit in the same foundation. This is from a secondary source. — [ai-solutions.wiki](https://ai-solutions.wiki/news/a2a-joins-agentic-ai-foundation/)

**AGNTCY (Cisco-originated): Agent Directory, OASF and Identity**
- Cisco Outshift open-sourced AGNTCY in Mar 2025 and donated it to the Linux Foundation on 29 Jul 2025. Formative members were Cisco, Dell, Google Cloud, Oracle and Red Hat. Reported membership is 75+. — [Splunk blog](https://www.splunk.com/en_us/blog/artificial-intelligence/agntcy-structure-the-internet-of-agents.html); [alatirok](https://alatirok.com/agntcy-internet-of-agents/)
- The components are:
  - **Agent Directory**: distributed announce and discovery.
  - **OASF**: an OCI-based, extensible schema describing agent capabilities, with a unique ID.
  - **Identity**: onboarding and verification of identities for agents, MCP servers and multi-agent systems.
  - Source: [AGNTCY GitHub](https://github.com/agntcy); [agentswelcome atlas](https://agentswelcome.dev/protocols/agntcy)
- Version status is unclear. Agent Directory v1.0 was reportedly released 19 Feb 2026, but another source cites v1.7.0. Native `agntcy://` identity claims in the Directory are still a **proposal**, as is AGNTCY joining the AAIF. — [agntcy/dir #2291](https://github.com/agntcy/dir/issues/2291); [aaif/project-proposals #57](https://github.com/aaif/project-proposals/issues/57)

**Naming and identity proposals (IETF individual drafts; low maturity)**
- **ANS v1** (`draft-narajala-ans-00`, May 2025) proposed a DNS-inspired, PKI-backed, protocol-agnostic agent directory. It is now expired and replaced. — [IETF datatracker](https://datatracker.ietf.org/doc/draft-narajala-ans/)
- **ANS v2** (`draft-narajala-courtney-ansv2`, Apr 2026):
  - It is an Informational individual submission with authors from GoDaddy, OWASP, DistributedApps.ai and Cisco.
  - It anchors agent identity to a DNS name.
  - It defines three trust tiers: Bronze (PKI), Silver (PKI + DANE) and Gold (PKI + DANE + transparency log, SCITT-style).
  - Its framing: "DNS-AID tells a client where to connect, ANS tells it whether to trust the agent".
  - Source: [IETF datatracker](https://datatracker.ietf.org/doc/draft-narajala-courtney-ansv2/)
- **ANP's "Agent Name System"** (`draft-song-anp-ans-00`, Mar 2026, HKUST/CUHK) is unrelated despite the same acronym. It defines `agent://` URIs and four `ans.*` resolution methods within the ANP suite. — [IETF draft-song-anp-ans-00](https://www.ietf.org/archive/id/draft-song-anp-ans-00.html)
- ANP is not AAIF-governed. A secondary source describes it as using DIDs and JSON-LD descriptions so agents can be found "without a central registry". — [danilchenko.dev protocols overview](https://www.danilchenko.dev/posts/ai-agent-protocols/)

### Inferences
- **L1 mapping, [MATCH] plus [IMPROVE].** The user's card is a hybrid of two things that standards keep separate:
  - A **static capability advertisement**: the A2A Agent Card or OASF record, i.e. id, role, model and the interfaces a node offers.
  - **Dynamic runtime state**: status, current task, parent and owned files. A2A expresses this through Task objects (state, `contextId`), not cards.
  - Recommendation: keep two record types. The first is a card that is versioned and rarely changes, and should use A2A field names (`name`, `description`, `version`, `skills[].{id,name,description,tags}`, `provider`). The second is a lease or heartbeat-backed state record that uses A2A's task-state vocabulary (`working`, `input-required`, `auth-required`, `completed`, `failed`, `canceled`, `rejected`).
  - Benefit: the registry can later be exported to or synced with A2A tooling (the `a2a` CLI, Google Agent Registry) at near-zero cost.
- **L1 ownership claims are novel.** Neither A2A, OASF nor the MCP `server.json` has a field for "files/interfaces this agent owns". Skills with `tags` are the closest hook, e.g. a skill `login-api` with tags `["owner","src/auth/**"]`. The ownership index, and **D**'s overlap detection built on it, is genuinely domain-specific to coding agents. No standard exists to copy, but no standard contradicts it either.
- **L2 mapping.**
  - A2A puts access control at the **target** (per-agent `securitySchemes` and per-skill `securityRequirements`), not in a central approver. The user's central approval gate is therefore an *addition* on top of what A2A does.
  - In a local, single-user tool, the user's design is simpler and more appropriate than per-agent OAuth.
  - Borrow A2A's `contextId`: give each approved discussion channel one `contextId`, so the transcript, the parent notifications and the extracted "decision" are all keyed to the same id.
- **Signed cards [IMPROVE, optional].** Agents run as local CLI processes, so card spoofing between them is unlikely. The useful analogue is cheaper: cards are written **only by the wrapper/event stream, never by the LLM**. The user already plans this.
- **MCP's role.** Expose the registry query and the "request channel" action as MCP tools. Claude Code, Codex CLI and Gemini CLI are all MCP clients; this is well known but was not re-verified in this pass. That keeps the manager in code while letting every heterogeneous agent call it.
- **Maturity ranking, best to least for borrowing.**
  1. A2A v1.0: spec 1.0, LF/AAIF, 150+ orgs, cloud registries accept its cards.
  2. MCP: AAIF, but its registry is still preview.
  3. AGNTCY: LF, but registry and identity pieces are mostly proposals.
  4. ANS and ANP: individual IETF drafts.
  - ACP is superseded.

### Gaps
- Primary confirmation of the A2A v1.0 release date (12 Mar vs 9 Apr 2026) was not found. The official "What's New in v1.0" page was linked but not retrieved.
- The A2A community registry proposal ("Discussion #741") and the "LF roadmap lists consolidation of registry efforts" were reported only by search-result aggregators. They are not verified.
- ANP's DID method (`did:wba`) and its primary spec site were not retrieved. ANP claims above rest on one secondary source plus the IETF name-layer draft.
- The exact current AGNTCY Agent Directory version (v1.0 vs v1.7.0) is unresolved.
- MCP registry server counts (one aggregator quoted 38,672) and the "2026-07-28 stateless core" spec change are secondary-only and unverified.

## Q2. Classic multi-agent systems theory: FIPA (DF, AMS, ACL), Contract Net, blackboard vs message passing, middle agents and deadlock detection. What transfers to LLM agents?

### Takeaway
The user's L1 is essentially a FIPA **Directory Facilitator (yellow pages) merged with an Agent Management System (white pages/lifecycle)**. L1 + L2 together form a **matchmaker** in Decker/Sycara/Williamson's taxonomy, with a gated direct channel. That is a well-studied design, so this part is not a reinvention. Classic work contributes four concrete things to borrow:
1. **Lease-time** on registrations.
2. **Typed performatives**, so the rule engine can classify requests without an LLM.
3. **Contract Net** for cases where "who owns X?" has zero or several answers.
4. The textbook **wait-for-graph** cycle detection the user is already proposing.

### Cited Findings
- **FIPA Agent Management (fipa00023).**
  - The platform defines a Directory Facilitator (DF) for yellow-pages service lookup and supports **federated DFs** (§4.1.3).
  - The DF agent description is defined in §6.1.2. An experimental version states "A Directory Facilitator (DF) is a mandatory component of the AP"; other secondary sources call the DF optional.
  - Source: [FIPA XC00023H (mirror)](https://www.dca.fee.unicamp.br/projects/sapiens/Resources/Agents/Platforms/FIPA/specs/fipa00023/XC00023H.pdf); conflict noted vs [IEEE PES-MAS summary](https://site.ieee.org/pes-mas/agent-technology/standards-and-interoperability)
- **DF registrations carry a lease.** A FIPA/JADE `df-agent-description` includes `:name` (the AID), services, protocols, ontologies, languages and `:lease-time` (a duration). — [JADE FIPA tutorial](https://semcop.mit.bme.hu/site/assets/files/1028/jadetutorial_fipa.pdf)
- Lease-time is described as a model in which the directory "expects information updates from each registered service by itself". The same paper describes fully meshed federations of platform directories. — [SciTePress 2009](https://www.scitepress.org/Papers/2009/17911/17911.pdf)
- **The AMS** "handles the creation, registration, location, communication" of agents. It is the white-pages, lifecycle and access-control authority of the platform. — [Vidal, FIPA intro: AMS](https://jmvidal.cse.sc.edu/talks/fipaintro/ams.html)
- **FIPA ACL Communicative Act Library (SC00037J)** defines 22 typed communicative acts. Examples: `inform`, `query-ref`, `query-if`, `request`, `agree`, `refuse`, `propose`, `cfp`, `accept-proposal`, `reject-proposal`, `subscribe`, `failure`, `not-understood`, `propagate`, `proxy`. The spec was not re-fetched this pass because fipa.org returned 403; this is from the standard as known. — [FIPA SC00037J](http://www.fipa.org/specs/fipa00037/SC00037J.html)
- **Contract Net.**
  - Origin: Smith (1980), "The Contract Net Protocol: High-Level Communication and Control in a Distributed Problem Solver", IEEE Trans. Computers. — [doi:10.1109/TC.1980.1675516](https://doi.org/10.1109/TC.1980.1675516)
  - Standardized as FIPA Contract Net IP: a manager sends `cfp`; contractors answer `propose` or `refuse`; the manager sends `accept-proposal` or `reject-proposal`; the contractor reports `inform-done` or `failure`, with a deadline on bids. Not re-fetched this pass. — [FIPA SC00029H](http://www.fipa.org/specs/fipa00029/SC00029H.html)
- **Middle agents** (Decker, Sycara, Williamson, IJCAI-97):
  - **Matchmakers** (yellow pages) process advertisements. **Blackboard agents** collect requests. **Brokers** process both and route the traffic themselves.
  - Brokers protect the privacy of both requester and provider, and "cope more quickly with a rapidly fluctuating agent workforce". However, "brokered systems are more vulnerable to certain failures".
  - The designs were compared on load balancing, robustness, dynamic capabilities and privacy.
  - Source: [IJCAI 1997 proceedings](https://ijcai.org/proceedings/1997/85); [CMU RI page](https://www.ri.cmu.edu/publications/middle-agents-for-the-internet)
- **Blackboard revived for LLM agents.**
  - Salemi et al. (arXiv 2510.01285; the search results list it as a NeurIPS 2026 poster):
    - Mechanism: a central agent posts requests to a shared blackboard, and subordinate agents "volunteer to respond based on their capabilities". There is "no task assignment".
    - Results: 13–57% relative improvement in end-to-end success over baselines, including master-slave designs, and up to +9% relative data-discovery F1.
    - Source: [arXiv 2510.01285](https://arxiv.org/abs/2510.01285)
  - Han & Zhang's bMAS (arXiv 2507.01701): agents "communicate solely through the blackboard that contains all historical contexts", and the blackboard replaces per-agent memory. — [arXiv 2507.01701](https://arxiv.org/abs/2507.01701)
- **Distributed deadlock detection.** Chandy, Misra and Haas (1983) give the classic edge-chasing (probe) algorithm over a wait-for graph for systems *without* a global observer. A centralized coordinator that sees all wait edges can instead run plain cycle detection. Not re-fetched this pass. — [doi:10.1145/357360.357365](https://doi.org/10.1145/357360.357365)

### Inferences
- **L1 is a DF + AMS [MATCH].** Borrow the following [IMPROVE]:
  - **Lease or heartbeat expiry**, so cards of crashed or stalled CLI processes age out. This is FIPA `lease-time`. Without it, "target running" checks in L2 and wait-cycle detection in D will act on stale state, producing "phantom" deadlocks.
  - **Structured search keys** (service type, ontology/domain, protocol), so "who owns the login API?" resolves by exact match on owned-interface tags. Fall back to semantic search only when the exact match fails.
- **L2 should classify requests by performative, not by LLM judgement [IMPROVE].** The rule "question is about interfaces/facts" becomes machine-checkable if the channel request must declare a FIPA-like act:
  - `query-ref` or `query-if` (ask a fact): auto-approve.
  - `inform` (share a fact or decision): auto-approve, plus write to shared memory.
  - `propose` (interface change): approve, notify both parents, record as a *pending* decision.
  - `request` or `cfp` (ask the peer to *do work*): **deny, or route via tree**, because this would bypass T.
  - This directly enforces the invariant "dispatch flows only along the tree". It mirrors CrewAI's split between "ask question to coworker" and "delegate work to coworker" (see Q3).
- **Matchmaker vs broker [IMPROVE].** The user's design is a matchmaker plus an approved direct channel. Decker et al. suggest offering *both* modes:
  - **Broker mode** for one-shot fact questions: the manager forwards a `query-ref` to the owner and returns the answer, and no edge is created. This means fewer persistent edges, central logging, privacy, and natural rate-limiting.
  - **Matchmaker mode** with a channel for multi-turn negotiation, such as interface design.
  - The broker's single-point-of-failure risk is minor in a local single-process manager.
- **Blackboard as an alternative to many channels [IMPROVE].** The user already has shared memory. A "post question to blackboard, the owner volunteers" pattern (Salemi et al.) could absorb many cross-branch questions without creating edges. Edges would be reserved for real negotiations. This fits the user's "information otherwise flows via shared memory" principle.
- **Contract Net [IMPROVE, narrow].** Use a `cfp` only when the registry lookup returns zero or ambiguous owners, i.e. "who can answer this?". Do not use it for cross-branch work allocation, because that would contradict T.
- **D's wait-cycle detector [MATCH].** It is the textbook centralized wait-for-graph approach. The manager observes every wait edge from the event streams, so it does not need Chandy-Misra-Haas probes. A2A-style `input-required` and "awaiting reply on channel X" states give the edge vocabulary.
- **D's file-ownership overlap detector [MATCH, novel].** There is no classic MAS analogue. The closest is resource-allocation conflict detection.

### Gaps
- The normative FIPA SC00023K text on lease-time semantics, DF federation and AMS lifecycle states could not be fetched: fipa.org returned HTTP 403, so mirrors and tutorials were used. The "DF mandatory vs optional" conflict between versions is unresolved.
- No empirical study was found comparing matchmaker-plus-direct-channel against broker-relay *for LLM agents* specifically.
- No LLM-agent paper on deadlock or wait-cycle detection was located in this pass.

## Q3. How do current LLM multi-agent frameworks and enterprise platforms handle cross-branch and peer communication? Does any use a central registry plus an approval gate?

### Takeaway
No mainstream framework combines a **code-based registry with a rule-based, per-conversation approval gate for peer channels**. The frameworks fall into four groups:
- **Strict hierarchy or handoff**: LangGraph supervisor/hierarchical, OpenAI handoffs, CrewAI hierarchical.
- **Central per-turn speaker selection**: AutoGen SelectorGroupChat.
- **Free peer messaging with trust labelling**: Claude Code agent teams.
- **Enterprise registries** (Google Agent Registry, Microsoft Agent 365 / Entra Agent ID). These gate *identity and access* at deployment or authentication time, not individual dialogues.

The user's L2 is therefore a genuine (small) novelty. Its closest relatives are AutoGen's selector, a central function deciding who may speak, and Claude Code's screening of `SendMessage` in auto mode, which is an LLM classifier rather than rules.

### Cited Findings

**Claude Code agent teams (the most directly comparable system)**
- Status: "experimental and disabled by default", enabled with `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`. — [Claude Code docs: agent teams](https://code.claude.com/docs/en/agent-teams)
- Architecture:
  - There are four parts: a team lead, teammates, a shared task list, and a **mailbox** (one JSON file per agent at `~/.claude/teams/{team}/inboxes/{agent}.json`).
  - "Teammates … communicate directly with each other", and "any teammate can message any other by that name". **There is no approval step for peer messages.**
  - Source: [Claude Code docs](https://code.claude.com/docs/en/agent-teams)
- Minimal registry: the team config has a `members` array (name, agent ID, agent type), and "Teammates can read this file to discover other team members". The config is runtime-generated and must not be hand-edited. — [Claude Code docs](https://code.claude.com/docs/en/agent-teams)
- Task list:
  - Tasks are pending, in progress or completed, and can have dependencies (shown as blocked).
  - "Task claiming uses file locking to prevent race conditions".
  - Dependent tasks are unblocked automatically when their dependencies complete.
  - Source: [Claude Code docs](https://code.claude.com/docs/en/agent-teams)
- Gates exist as hooks, not as message approval. `TeammateIdle`, `TaskCreated` and `TaskCompleted` hooks can block (exit code 2) and send feedback. — [Claude Code docs](https://code.claude.com/docs/en/agent-teams)
- Trust boundary on peer messages:
  - The recipient is told a message "came from another Claude session, not from you".
  - A teammate cannot approve a permission prompt on the user's behalf, and cannot relay a denied action to another teammate to bypass the check.
  - In auto mode, a classifier "reviews `SendMessage` messages before Claude Code delivers them", and blocked messages are not delivered.
  - Permission prompts from teammates bubble up to the lead.
  - Source: [Claude Code docs](https://code.claude.com/docs/en/agent-teams)
- Structural limits:
  - "No nested teams: teammates cannot spawn their own teammates".
  - "One team per session".
  - "Lead is fixed".
  - Broadcast is done as "one message per recipient".
  - Source: [Claude Code docs](https://code.claude.com/docs/en/agent-teams)
- Guidance:
  - "Two teammates editing the same file leads to overwrites. Break the work so each teammate owns a different set of files."
  - Start with 3–5 teammates.
  - "For sequential tasks, same-file edits, or work with many dependencies, a single session or subagents are more effective."
  - Source: [Claude Code docs](https://code.claude.com/docs/en/agent-teams)
- Community reverse-engineering (v2.1.47) confirms "the entire coordination layer is file-based". — [dev.to reverse-engineering](https://dev.to/nwyin/reverse-engineering-claude-code-agent-teams-architecture-and-protocol-o49)

**LangGraph**
- The docs describe supervisor and hierarchical ("supervisor of supervisors") architectures. Handoffs are tools returning `Command(goto=<agent>, graph=Command.PARENT)` to move control to the parent graph. — [LangChain multi-agent docs](https://docs.langchain.com/oss/python/multi-agent); [custom multi-agent](https://docs.langchain.com/oss/python/multi-agent-custom); [Command blog](https://blog.langchain.com/command-a-new-tool-for-multi-agent-architectures-in-langgraph)
- The `langgraph-supervisor` library is no longer recommended. "We now recommend using the supervisor pattern directly via tools", and the migration guide points to a "subagents" pattern in which a main agent calls workers as tools. — [langgraph-supervisor reference](https://reference.langchain.com/python/langgraph-supervisor); [migration guide](https://docs.langchain.com/oss/python/migrate/langgraph-supervisor)

**OpenAI Agents SDK**
- Two primitives:
  - **Agents-as-tools**: the "manager should stay in control and call specialists as bounded capabilities".
  - **Handoffs**: used when "a specialist should own the next response".
  - There is no peer-discovery registry. Handoff targets are declared statically on each agent.
  - Source: [OpenAI orchestration guide](https://developers.openai.com/api/docs/guides/agents/orchestration); [Agents SDK multi-agent](https://openai.github.io/openai-agents-python/multi_agent/)

**AutoGen / Microsoft Agent Framework**
- `SelectorGroupChat` uses an LLM, or a custom selector function, to choose the next speaker in a shared conversation. Options include `selector_prompt` and `allow_repeated_speaker` (default False). In Microsoft Agent Framework, the equivalent is `GroupChatBuilder`. — [MS Agent Framework migration guide](https://learn.microsoft.com/agent-framework/migration-guide/from-autogen); [AutoGen teams (mirror)](https://www.mintlify.com/microsoft/autogen/agentchat/teams)

**CrewAI**
- `allow_delegation=True` gives an agent two tools: "Delegate work to coworker(task, context, coworker)" and "Ask question to coworker(question, context, coworker)". — [CrewAI collaboration docs](https://docs.crewai.com/en/concepts/collaboration)
- Known failure: "Delegation loops: Agents may pass work back and forth indefinitely". The fix offered is "a clear hierarchy", where the manager can delegate and specialists cannot. "Excessive questions" are also flagged. `Process.hierarchical` uses a `manager_llm`. — [CrewAI collaboration docs](https://docs.crewai.com/en/concepts/collaboration)

**Enterprise agent registries (identity and governance planes)**
- **Google Cloud Agent Registry**:
  - Generally available since 18 Jun 2026, in Gemini Enterprise Agent Platform.
  - Supports A2A **1.0 (recommended) and 0.3** Agent Cards. Clients can fetch cards from the registry instead of each agent's well-known URL.
  - Google-managed MCP servers are auto-registered when the API is enabled. External MCP servers are registered manually, and the registry "doesn't automatically inspect" their tools.
  - Previews followed: cross-project management boundaries and agent-skill governance (Jul 2026).
  - Source: [Agent Registry release notes](https://docs.cloud.google.com/agent-registry/release-notes); [Agent Registry: A2A](https://docs.cloud.google.com/agent-registry/a2a-protocol); [Register MCP servers](https://docs.cloud.google.com/agent-registry/register-mcp-servers)
- **Microsoft**. These points come from secondary sources, and attribution of each point to a specific article is approximate:
  - Entra Agent ID reportedly went GA in Apr 2026 and Agent 365 on 1 May 2026.
  - The Agent 365 registry lists agents with owner, publisher type, status and risk signals.
  - "Agent 365 becomes the unified registry and control plane", while "Entra continues to provide the identity foundation through Agent ID".
  - Registry Sync reportedly covers AWS, Google Cloud, Salesforce and Databricks.
  - Source: [Big Hat Group](https://www.bighatgroup.com/blog/entra-agent-id-ga-deep-dive/); [EndpointWeekly](https://endpointweekly.com/blog/agent-365-it-admin-guide.html); [alatirok](https://alatirok.com/what-is-microsoft-agent-365-control-plane/); [Precio Fishbone](https://www.preciofishbone.com/knowledge-hub/agent-365-registry-sync)
- Industry framing: "Agent Registries Become The New Battleground For Cloud Giants" (Apr 2026; partly outdated, since it still lists Google as preview). — [Forbes](https://www.forbes.com/sites/janakirammsv/2026/04/10/agent-registries-become-the-new-battleground-for-cloud-giants/)

### Inferences
- **The 6-hop problem is not solved by any framework's hierarchy primitive.**
  - In LangGraph, `Command.PARENT` moves one level up. A cross-subgraph route therefore climbs to the common ancestor, which is the same cost the user hit. This is inferred from the documented primitive; no first-class cross-subgraph addressing was found.
  - OpenAI handoffs are statically declared.
  - Claude Code avoids the problem only because teams are **flat** ("no nested teams").
  - The user's deep tree plus a registry is therefore beyond what Claude Code natively supports. The wrapper/manager must supply cross-branch addressing.
- **L1 [MATCH, and stronger than the state of the art in coding tools].** Claude Code's `members` array holds name, id and type, and nothing about ownership, status or task. The user's card is strictly richer. Enterprise registries (Google, Microsoft) are the mature analogue of L1, but they are deployment-time catalogs, not live runtime state.
- **L2 [novel, but borrow].**
  - Claude Code labels and screens peer messages and forbids relaying approvals. Adopt the same **trust rules on approved channels**:
    - The recipient sees the sender's node id and role.
    - A peer can never grant permissions, approve plans or issue tasks.
    - Approval tokens never travel over discussion edges.
  - AutoGen's selector shows that a *custom function* (code, not an LLM) can own "who may speak next". This is the user's approach applied per turn rather than per channel.
- **T [MATCH, and strongly validated].** CrewAI's "delegation loops" warning and OpenAI's "handoffs vs agents-as-tools" distinction both point the same way: allowing peers to *assign work* causes loops and ownership confusion. Keep work assignment hierarchical and let peers only *ask and inform*. This is exactly the user's split.
- **D [IMPROVE].** The overlap detector is the automated version of Claude Code's advisory "each teammate owns a different set of files". Claude Code's file-locked task claiming suggests a cheap extra: make file ownership a *lease* the wrapper grants and checks, not just a declared field.

### Gaps
- AWS's agent registry (reportedly GA 31 Aug 2026, accepting A2A cards) appeared only in aggregator summaries. No primary AWS source was retrieved.
- Microsoft Entra Agent ID and Agent 365 facts rest on secondary blogs. Official Microsoft Learn pages were not fetched.
- LangGraph's "network" (any-to-any) architecture was not re-verified in the current docs. The `langgraph-swarm` package status was not checked.
- Whether Codex CLI or Gemini CLI have native peer-messaging or team features as of Dec 2026 was not researched.
- CrewAI's current guidance on gating or rate-limiting "Ask question to coworker" beyond the troubleshooting notes was not found.

## Q4. Evidence on topology: does peer-to-peer communication help or hurt compared with strict hierarchy?

### Takeaway
The evidence favours **centralized or hierarchical control for error containment**, combined with **sparse, selectively added peer links** rather than dense meshes:
- Centralized orchestration contained error amplification to 4.4x, against 17.2x for independent agents (Google/MIT 2025).
- Irregular and small-world graphs beat regular ones (MacNet, ICLR 2025).
- Pruned or generated sparse topologies match dense ones at a fraction of the token cost (AgentPrune, G-Designer).

The user's "tree plus a few approved cross-branch edges" is essentially a small-world graph with a validation hub. This is the shape the literature favours. Caveat: most evidence comes from short-horizon QA, math and code benchmarks, not long-running coding agents.

### Cited Findings
- **"Towards a Science of Scaling Agent Systems"** (Kim et al., Google/MIT; arXiv 2512.08296):
  - Setup: 180 configurations, a single agent vs four multi-agent architectures.
  - Error amplification: **independent** agents (no communication) amplify errors **17.2x**, against **4.4x** for **centralized** (orchestrator) systems, which act as a "validation bottleneck".
  - Results by task:
    - Centralized gave +80.9% over a single agent on parallelizable financial reasoning; the arXiv abstract says 80.8%.
    - Decentralized coordination did best on web navigation (+9.2% vs +0.2%).
    - Gains diminish once single-agent baselines are high.
    - Tool-heavy tasks carry coordination overhead.
  - A predictive model chose the best architecture for 87% of unseen configurations. Figures vary across v1–v3.
  - Source: [arXiv 2512.08296](https://arxiv.org/abs/2512.08296); [Google Research blog](https://research.google/blog/towards-a-science-of-scaling-agent-systems-when-and-why-agent-systems-work/)
- **MacNet** (Qian et al., ICLR 2025; arXiv 2406.07155):
  - Agents are organized as DAGs: chain, tree and graph families, including mesh, layered and random.
  - "Irregular topologies unexpectedly outperform … regular ones". Topologies with **small-world** properties performed best.
  - Performance follows a logistic curve as agents scale, with runs beyond 1,000 agents and a limited scaling horizon.
  - Source: [arXiv 2406.07155](https://arxiv.org/abs/2406.07155)
- **AgentPrune** (ICLR 2025, "Cut the Crap"; arXiv 2410.02506):
  - It formally defines **communication redundancy** and one-shot prunes a spatial-temporal message graph.
  - Cost: results comparable to state-of-the-art topologies at **$5.6 vs $43.7** on MMLU. Token cost fell 28.1–72.8% when plugged into AutoGen or GPTSwarm.
  - Robustness: +3.5–10.8% under adversarial attacks.
  - Source: [arXiv 2410.02506](https://arxiv.org/abs/2410.02506); [ICLR 2025](https://iclr.cc/virtual/2025/poster/29978)
- **G-Designer** (arXiv 2410.11782) uses a variational graph autoencoder to generate task-adaptive communication graphs. On GSM8K with 20 agents it reports 6.11% of GPTSwarm's prompt tokens, as self-reported. — [arXiv 2410.11782](https://arxiv.org/abs/2410.11782)
- Pre-execution topology design (G-Designer, GPTSwarm) vs post-hoc pruning (AgentPrune): SafeSieve argues that pre-execution methods "exhibit limited generalizability and cannot adapt to run-time dynamics". — [arXiv 2508.11733](https://arxiv.org/pdf/2508.11733)
- **GPTSwarm** (Zhuge et al., ICML 2024) models agents as optimizable computational graphs. It optimizes both node prompts and edge connectivity. — [arXiv 2402.16823](https://arxiv.org/abs/2402.16823)
- **AgentVerse** (Chen et al., 2023) contrasts a "horizontal" (democratic, all agents share) and a "vertical" (one solver, others give feedback) communication structure. Which works better depends on the task. — [arXiv 2308.10848](https://arxiv.org/abs/2308.10848)
- Practitioner evidence from Claude Code docs:
  - "Agent teams add coordination overhead and use significantly more tokens".
  - "Three focused teammates often outperform five scattered ones".
  - Debate structure helps for root-cause hypotheses because "sequential investigation suffers from anchoring".
  - Source: [Claude Code docs](https://code.claude.com/docs/en/agent-teams)

### Inferences
- **Hierarchy for control, sparse peers for information [MATCH].**
  - The 17.2x vs 4.4x result supports keeping a validating hub (T, parent notification on L2 edges).
  - MacNet's small-world result supports adding a *few* long-range shortcuts between distant branches rather than routing everything through the root.
  - AgentPrune and G-Designer show that dense peer messaging is mostly redundant.
  - Net: the user's gate (rules plus rate limits) is the right shape. It is effectively an online, rule-based version of AgentPrune's pruning.
- **[IMPROVE] Make edges ephemeral and measured.**
  - Close discussion edges when the question is answered (a TTL).
  - Log tokens per edge.
  - Periodically review which cross-branch edges recur. A recurring edge is a signal that the tree decomposition is wrong. That is the analogue of topology optimization, done by the human or the planner instead of a graph neural network (GNN).
- **[CONTRA, mild] Decentralization wins some tasks.** Google/MIT found decentralized coordination better for web navigation, and Claude Code recommends free peer debate for competing-hypothesis debugging. A rigid approval gate could slow exploratory or debugging phases. Consider a per-subtree "open channel" mode for debugging or research work and gated mode for implementation.
- The parallelization benefit diminishes when one strong agent can already do the task. For coding work with "many dependencies", Claude Code's own docs advise a single session. Deep trees should be justified by decomposability, not used by default.

### Gaps
- No study was found that directly compares "tree plus gated peer edges" against "pure tree" or "full mesh" for **long-horizon coding agents** (multi-hour, file-editing, CLI agents). Existing topology results are on MMLU, GSM8K, HumanEval-style or short tasks.
- The exact per-topology numbers from MacNet (chain vs tree vs mesh scores) and AgentVerse were not extracted in this pass.
- The Google/MIT paper's figures differ across arXiv versions. Verify the version before quoting.

## Q5. Known risks: message storms, collusion or conformity on wrong conclusions, permissions, and cross-agent prompt injection

### Takeaway
The main documented risks map directly onto L2's features:
- **Inter-agent misalignment** is a primary failure category in real multi-agent traces (MAST).
- Peers frequently **flip from correct to incorrect answers** under social pressure ("Talk Isn't Always Cheap").
- **Prompt injection self-replicates across agents** ("Prompt Infection"). Tagging messages as agent-originated, combined with other safeguards, is the recommended defence.
- Message volume is mostly redundant (AgentPrune), and delegation can loop (CrewAI).

The riskiest part of the user's design is **auto-writing channel agreements to shared memory as "decisions"**. That is exactly how a conformity error or an injected instruction becomes durable, system-wide state.

### Cited Findings
- **MAST, "Why Do Multi-Agent LLM Systems Fail?"** (Cemri et al., NeurIPS 2025 Datasets & Benchmarks):
  - It identifies 14 failure modes in 3 categories: (i) system design issues, (ii) **inter-agent misalignment**, and (iii) task verification.
  - The latest version is based on 1,642 annotated execution traces.
  - Inter-agent misalignment modes include "Information Withholding", "Ignored Other Agent's Input" and "Reasoning-Action Mismatch".
  - Source: [arXiv 2503.13657](https://arxiv.org/abs/2503.13657); [NeurIPS 2025](https://nips.cc/virtual/2025/poster/121528)
- **"Talk Isn't Always Cheap"** (Wynn, Satija, Hadfield; ICML 2025 MAS workshop):
  - Models "frequently shift from correct to incorrect answers in response to peer reasoning, favoring agreement over challenging flawed reasoning".
  - Adding a correctness payoff to the prompt did *not* significantly reduce correct-to-incorrect flips.
  - Source: [arXiv 2509.05396](https://arxiv.org/abs/2509.05396)
- **"Prompt Infection"** (Lee & Tiwari, 2024):
  - Malicious prompts "self-replicate across interconnected agents", much like a virus. Multi-agent systems are "highly susceptible, even when agents do not publicly share all communications".
  - Self-replication is the only scalable way to compromise more than 2 agents.
  - Defence: **LLM Tagging** combined with existing safeguards gives robust protection. Neither alone is sufficient.
  - Source: [arXiv 2410.07283](https://arxiv.org/abs/2410.07283)
- A 2026 threat-model paper reports that layered architectural defences cut injection success from 31.2% to 4.2% in its six-agent test. — [arXiv 2609.22949](https://arxiv.org/pdf/2609.22949)
- **Claude Code's mitigations for peer messages** (cited in Q3):
  - Agent-originated messages are labelled.
  - Relayed approvals are treated as untrusted.
  - A teammate cannot launder a denied action through another teammate.
  - The auto-mode classifier screens `SendMessage` before delivery.
  - Source: [Claude Code docs](https://code.claude.com/docs/en/agent-teams)
- **Message volume and storms**:
  - AgentPrune: much multi-agent communication is redundant, and pruning it also improved robustness to attacks. — [arXiv 2410.02506](https://arxiv.org/abs/2410.02506)
  - CrewAI: "Agents may pass work back and forth indefinitely" and agents ask "too many questions". — [CrewAI docs](https://docs.crewai.com/en/concepts/collaboration)
  - Claude Code: token costs scale linearly with teammates, and coordination overhead grows with team size. — [Claude Code docs](https://code.claude.com/docs/en/agent-teams)
- **Error propagation**: independent agents amplify errors 17.2x vs 4.4x with a centralized validator. — [arXiv 2512.08296](https://arxiv.org/abs/2512.08296)
- **Card and registry content as an attack surface**: the A2A guidance says sensitive cards need authn/authz and selective disclosure, and that secrets should not be embedded. — [A2A discovery](https://a2a-protocol.org/latest/topics/agent-discovery/)
- **Namespace spoofing**: the MCP Registry relies on reverse-DNS namespace verification. — [MCP Registry](https://modelcontextprotocol.io/registry/about)

### Inferences
- **[CONTRA] Auto-written "decisions" are the highest-risk feature.** Conformity research shows two agents can confidently agree on something wrong. MAST shows that verification failures are a top category. Recommendations:
  - Record channel outcomes as **provisional** ("proposed decision", with both node ids and the channel `contextId`).
  - Promote a decision to "accepted" only after a verifiable signal: a contract or interface test passes, the owning node's parent acknowledges it, or the human approves it.
  - Store **evidence** with each decision (a file path or symbol, a test name), not just the conclusion.
- **[IMPROVE] Trust labelling on every cross-agent payload.**
  - Wrap peer messages and registry query results in a data envelope stating the sender node id, role and "agent-originated, not user". This is the "LLM Tagging" defence.
  - Never let a channel carry permission grants, task assignments or tool approvals. This matches Claude Code's rules.
  - Treat the free-text fields of cards (`task`, `description`) as untrusted data when they are returned to other agents, because an injected instruction in one node's task description would otherwise propagate through registry lookups.
- **[IMPROVE] Storm controls beyond simple rate limits:**
  - Per-edge TTL, plus a maximum number of turns per channel.
  - A per-node cap on concurrently open channels.
  - Deduplication: if the same question was answered and stored in shared memory, return the stored answer instead of opening an edge. This is the blackboard and broker idea from Q2.
  - Fan-out limits: no "broadcast to all owners" without escalation.
- **[MATCH] Escalation to the human for out-of-rule requests and parent notification** both act as the "validation bottleneck" that the scaling paper credits for error containment. Keep parent notifications **summarised**, not full transcripts. Otherwise they reintroduce the token blow-up the registry was built to avoid.
- **[IMPROVE] Make deadlock and overlap detection feed the same gate.** Two refinements:
  - A channel request whose approval would close a wait-cycle should be denied or escalated *before* the edge is created. The check is cheap because the manager already holds the wait-for graph.
  - A new ownership claim that overlaps another branch's files should trigger a mandatory, human-visible "discussion" edge between the two owners. That is a negotiated hand-off rather than a silent conflict.

### Gaps
- No published benchmark measures prompt-injection spread *specifically* through registry metadata, as opposed to messages, in LLM multi-agent systems.
- The exact MAST prevalence percentages per category, e.g. the share of inter-agent misalignment, were not reliably extracted. Numbers differ across v1, v2 and v3, so check the paper's Figure 1.
- One 2026 preprint reportedly measured 57–77% correct-to-wrong stance changes across model replications. Its exact arXiv attribution (2605.00914 vs 2606.00820) was not verified, so it is not cited as fact.
- No evidence was found on "collusion" in the adversarial sense, i.e. agents deliberately coordinating to deceive an overseer, in coding-agent settings specifically. Current evidence is about conformity and sycophancy rather than intentional collusion.

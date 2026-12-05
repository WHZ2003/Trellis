# 主控 role card — short design

Date: 2026-12-05. Builds on main at 7dea1fe (Plan 6a). Main spec: `2026-12-01-trellis-design.md`.

## Intent

The master node's role is hard-coded today (`orchestrator`, not in the role library), so the user cannot shape how the
master plans, and the node panel shows it as "orchestrator（已删除）". The user wants to write the master's role card
themselves: the master should plan the way the card says, and the card should set the master's default vendor, model
and effort.

**Goals**
- A built-in role card 主控 (internal name `orchestrator`) on the roles page, editable, with 恢复默认.
- Its description is the master's planning instructions; the master's first (planner) prompt carries it.
- Its route (vendor, model, effort) is the master's default; a new task can still choose otherwise.
- Existing tasks show the master's role as 主控.

**Non-goals**
- Several master cards to choose from (the user chose one built-in card).
- Planning instructions for delegating nodes: a node that splits its part keeps using its own role card.
- New command-line flags.

**Anti-goals**
- The card must not let the user weaken Trellis's own planning rules (limits, ownership, check commands, the tool
  protocol): it adds requirements, it does not replace the rules.
- A worker node must never run with the 主控 role.

## Approaches

1. **Chosen: 主控 as a third built-in role**, beside 通用工程师 and 审查者. Reuses the role library's storage, edit and
   reset, and the existing role routes for vendor/model/effort. Old tasks already store `role: 'orchestrator'`, so they
   pick it up with no migration.
2. Rejected: a separate "主节点设置" page. Rebuilds route, edit and reset, and adds a second page that looks like the roles
   page.
3. Rejected: let any custom role be the master. Needs a "can be master" flag and guards against handing it to workers;
   it is the several-cards direction the user did not choose.

## Design

### The card
- `BUILTIN_ROLES` gains `orchestrator`, title `主控`, listed first on the roles page.
- Default description (English, like the other built-ins):
  "Plan the smallest graph that does the job: split only where parts can be built and checked independently, keep each
  feature's interface and logic in one node, and say in each node's goal what done looks like."
- The roles page shows only 名称 (title), 规划说明 (the description) and the route (vendor, model, effort) for this card.
  Writable paths, autonomy cap, done commands and review are hidden; the kernel stores them as `[]`, `full`, `[]` and
  review off whatever is sent, because the master is not gated, reviewed or path-limited by its role.
- 删除 on this card means 恢复默认, as for the other built-ins (description and title back to default; its route is
  removed).

### How the master plans
- `renderPlannerPrompt` gets the card's description and adds it after "Rules for the plan", as:
  "Planning instructions from the user. Follow them where they do not conflict with the rules above:" followed by the
  description in a `user` tag.
- The master's registry card (`putCard`) uses the 主控 card instead of the `ORCHESTRATOR_ROLE` constant.
- Only the master's first prompt carries it; later wake-ups are in the same session.

### The master's vendor, model and effort
- **Vendor.** The new-task form's 主控厂商 starts at the card's route vendor (claude when the card has no route). The API
  and the command line use the same default when `masterVendor` / `--master` is not given: the card's route vendor if it
  is among the task's vendors, else claude. An explicit choice always wins.
- **Model and effort.** The master resolves like any node with role `orchestrator`
  (`resolveNodeSettings`): the explicit per-task master choice, then the card's route (when the master runs on the
  route's vendor), then the task's default for that vendor, else the CLI's default. An inherited effort the model does
  not support is dropped with a notice (Ruling 6).
- **New-task form.** Under 主控厂商, two pickers 主控模型 and 主控强度. Each one's unset option names what the card
  sets for that vendor, e.g. "按主控卡（opus）" and "按主控卡（high）"; where the card sets nothing it reads "按任务的设置". A value picked there is
  sent as new fields `masterModel` / `masterEffort` and checked against the catalog like the task defaults. The
  per-vendor pickers keep their meaning: defaults for nodes whose role sets nothing.
- **Command line.** No new flags. The card applies; `--claude-model` / `--codex-model` and the effort flags stay task
  defaults, which a role's route beats, the same as for worker roles today.

### Keeping 主控 off workers
- Left out of the planner prompt's role list, of plan validation's role names (a plan node with role `orchestrator` is
  rejected as an unknown role) and of role defaults applied to plan nodes.
- A rerun with edits refuses role `orchestrator` for a worker, and refuses any role change for the master.
- The web node panel locks the master's role picker and leaves 主控 out of workers' pickers; the role form leaves it out
  of the review-role picker.
- Why: the master is the task's only coordinator (merges, final merge, `task_finish`), and the card has no path limits
  or checks, so a worker with it would plan without the tools and run without limits.

## Constraints
All standing Trellis constraints hold. In particular: no credentials anywhere; nothing written to the user's repo;
the card text goes through the existing secret check (`looksSecret`); no new dependencies.

## Left to the builder
- An existing custom role a user already named `orchestrator` becomes the edited 主控 card (its title and description
  are used; its other fields are ignored). Builder's call how to note this in the code.
- Exact copy of labels and hints in the web UI, within the wording above.
- Whether `masterModel` / `masterEffort` are stored on the task or only used to create the master node (they are not
  needed after the master exists: a retune changes the node).

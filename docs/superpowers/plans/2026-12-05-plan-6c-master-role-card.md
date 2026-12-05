# Plan 6c: the built-in 主控 role card — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The master node's role becomes a built-in, editable role card 主控 (`orchestrator`): its description is the master's planning instructions and its route is the master's default vendor, model and effort.

**Architecture:** `orchestrator` joins `BUILTIN_ROLES`, so the role library's storage, edit, reset and routes serve it unchanged. A new `roles/master.ts` holds the master-only rules (default vendor, resolved model/effort, the new-task check). Everything that hands roles to workers switches from `listRoles` to a new `workerRoles`, which leaves the card out. The web marks the card by a new `RoleView.master` flag.

**Tech Stack:** TypeScript, Node, better-sqlite3, Vitest (kernel); React 19, Vitest + Testing Library (web).

**Spec:** `docs/superpowers/specs/2026-12-05-master-role-card-design.md` (main spec: `docs/superpowers/specs/2026-12-01-trellis-design.md`).

## Global Constraints

- No new dependencies. No migration: the card lives in the existing `roles` and `routes` tables.
- Never read, copy, log or persist vendor credentials; never read ~/.claude or ~/.codex; never write into the user's repo working directory.
- Kernel error and prompt text in English; web UI copy in Chinese, in `packages/web/src/strings.ts`.
- The card text goes through the existing secret check (`looksSecret`) in `saveRole`.
- The planning instructions add to Trellis's rules and never replace them: they come after "Rules for the plan", in a `user` tag, under the exact heading `Planning instructions from the user. Follow them where they do not conflict with the rules above:`.
- `BUILTIN_ROLES[0]` stays `general-engineer`: many tests copy it as a template. The new entry goes last in `BUILTIN_ROLES`; `listRoles` shows it first.
- A worker node never gets role `orchestrator`: not from a plan, a plan review, `node_add`, or a rerun.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Run tests from the package folder: `npx vitest run <file>` in `packages/kernel` or `packages/web`. Finish each task with `npm run typecheck` in the package it touched.

## Review Focus

1. **An existing custom role named `orchestrator`** (users could create one before this plan): it must load as the edited 主控 card, with its title and description, the forced fields, and `customized: true`. Test in Task 1.
2. **A route for 主控 on a vendor the task does not use** (card says codex, task runs claude only): the default master vendor falls back to claude, and the master ignores the route's model. Tests in Task 2 (`defaultMasterVendor` and `masterSettings` in `test/roles/master.test.ts`).
3. **The card's effort unsupported by the master's model** (card effort `max`, the form picks a model without `max`): the master runs with the default effort and a notice says why, stored on the master node (so emitted after the master exists). Test in Task 2.
4. **The user switches 主控厂商 in the new-task form after picking a master model:** the master model and effort go back to unset, never sending a Claude model for a Codex master. Test in Task 5.
5. **Resetting the 主控 card (恢复默认) while it has a route:** title and description return to the defaults and the route is removed, so the master is back to the task defaults. Test in Task 1.

---

### Task 1: The 主控 card in the role library

**Files:**
- Modify: `packages/kernel/src/roles/types.ts`
- Modify: `packages/kernel/src/roles/store.ts`
- Modify: `packages/kernel/src/review/wiring.ts:49`
- Test: `packages/kernel/test/roles/store.test.ts`, `packages/kernel/test/server/rolesRoutes.test.ts`

**Interfaces:**
- Produces:
  - `export const ORCHESTRATOR_ROLE = 'orchestrator';` in `roles/types.ts`.
  - `RoleView` gains `master: boolean` (true only for `orchestrator`).
  - `workerRoles(db: Db): RoleView[]` in `roles/store.ts`: `listRoles` without the master role.
  - `listRoles` order: `orchestrator`, then `general-engineer`, `reviewer`, then custom roles by name.

- [ ] **Step 1: Write the failing tests** in `test/roles/store.test.ts` (update the existing list test, which expects two built-ins):

```ts
test('the master role is a built-in listed first and left out of workerRoles', () => {
  expect(listRoles(db).map((r) => r.name)).toEqual(['orchestrator', 'general-engineer', 'reviewer']);
  expect(listRoles(db)[0]).toMatchObject({ title: '主控', builtin: true, customized: false, master: true });
  expect(listRoles(db).filter((r) => r.master).map((r) => r.name)).toEqual(['orchestrator']);
  expect(workerRoles(db).map((r) => r.name)).toEqual(['general-engineer', 'reviewer']);
});

test('saving the master role keeps only its title and description', () => {
  const v = saveRole(db, { name: 'orchestrator', title: '总控', description: 'Plan in two levels.',
    writablePaths: ['src/**'], maxAutonomy: 'edits', doneCommands: ['npm test'], review: { enabled: true, vendor: 'claude', role: 'reviewer' } });
  expect(v).toMatchObject({ title: '总控', description: 'Plan in two levels.', writablePaths: [], maxAutonomy: 'full', doneCommands: [],
    review: { enabled: false, vendor: 'other', role: 'reviewer' }, customized: true, master: true });
  // the other fields may be left out for this role
  expect(saveRole(db, { name: 'orchestrator', title: '主控', description: 'x' }).doneCommands).toEqual([]);
});

test('no role may name the master role as its reviewer', () => {
  expect(() => saveRole(db, { ...BUILTIN_ROLES[0]!, name: 'dev', title: 'Dev', review: { enabled: true, vendor: 'other', role: 'orchestrator' } }))
    .toThrow(/master/);
});

test('a custom role saved as "orchestrator" before this change loads as the edited master card', () => {
  db.prepare('INSERT INTO roles (name, json, updated_at) VALUES (?, ?, ?)').run('orchestrator',
    JSON.stringify({ ...BUILTIN_ROLES[0]!, name: 'orchestrator', title: 'Mine', description: 'My way.', doneCommands: ['make'] }), 'now');
  expect(listRoles(db)[0]).toMatchObject({ name: 'orchestrator', title: 'Mine', description: 'My way.', customized: true, master: true });
  expect(getRole(db, 'orchestrator')).toMatchObject({ doneCommands: [], writablePaths: [], maxAutonomy: 'full', review: { enabled: false } });
});

test('resetting the master card removes its edits and its route', () => {
  saveRole(db, { name: 'orchestrator', title: 'X', description: 'Y' });
  setRoute(db, { role: 'orchestrator', vendor: 'claude', model: 'opus', effort: 'high' }, CATALOG);
  expect(deleteRole(db, 'orchestrator')).toBe('reset');
  expect(getRole(db, 'orchestrator')).toMatchObject({ title: '主控' });
  expect(listRoutes(db).find((r) => r.role === 'orchestrator')).toBeUndefined();
});
```

In `test/server/rolesRoutes.test.ts`, change the expected `GET /api/roles` list to start with `orchestrator` and carry `master`.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/roles/store.test.ts test/server/rolesRoutes.test.ts` (in `packages/kernel`)
Expected: FAIL. `workerRoles` is not exported, and the list has no `orchestrator`.

- [ ] **Step 3: Implement the role-library changes**
  - `BUILTIN_ROLES` gets a third entry: name `ORCHESTRATOR_ROLE`, title `'主控'`, `writablePaths: []`, `maxAutonomy: 'full'`, `doneCommands: []`, `review: { enabled: false, vendor: 'other', role: REVIEWER_ROLE }`. Its description is exactly: `Plan the smallest graph that does the job: split only where parts can be built and checked independently, keep each feature's interface and logic in one node, and say in each node's goal what done looks like.`
  - `getRole` and `listRoles` return the master role with the forced fields (writablePaths `[]`, maxAutonomy `'full'`, doneCommands `[]`, review as above), whatever the stored row says.
  - `saveRole` for `orchestrator` checks only `title` and `description` and stores the forced fields. For any other role, a `review.role` of `orchestrator` is refused with `review.role: "orchestrator" is the master's role and cannot review`.
  - `deleteRole('orchestrator')` resets the card **and** deletes its route. This differs from the other built-ins, whose routes are kept; the design says 恢复默认 removes the card's route.
  - `review/wiring.ts`: `pickReviewer` uses the reviewer role when a stored role's `review.role` is `orchestrator`.

- [ ] **Step 4: Run them and see them pass**, then run `npx vitest run test/roles test/server/rolesRoutes.test.ts test/review` and `npm run typecheck`.
Expected: PASS. Fix any older test that counted two built-ins.

- [ ] **Step 5: Commit** `feat(kernel): built-in 主控 role card for the master`

---

### Task 2: The master plans by the card and runs on its settings

**Files:**
- Create: `packages/kernel/src/roles/master.ts`
- Modify: `packages/kernel/src/graph/prompts.ts:53-89` (`renderPlannerPrompt`)
- Modify: `packages/kernel/src/graph/orchestrator.ts` (`GraphRunInput` ~line 42, the `ORCHESTRATOR_ROLE` constant at line 88, `setup` ~298-308, `loop` ~363-367)
- Modify: `packages/kernel/src/graph/toolHandlers.ts:180-199`
- Modify: `packages/kernel/src/graph/stepIn.ts:450`
- Test: `packages/kernel/test/roles/master.test.ts` (new), `test/graph/prompts.test.ts`, `test/graph/orchestrator.test.ts`, `test/graph/toolHandlers.test.ts`, `test/graph/stepIn.test.ts`

**Interfaces:**
- Consumes: `ORCHESTRATOR_ROLE`, `workerRoles` (Task 1); `resolveNodeSettings`, `noticeDroppedEffort`, `listRoutes` (existing).
- Produces, in `roles/master.ts`:
  - `type MasterInput = { masterVendor: Vendor; masterModel?: string; masterEffort?: string; vendors: readonly Vendor[]; models: Partial<Record<Vendor, string>>; efforts: Partial<Record<Vendor, string>>; catalog?: ModelCatalog }`
  - `masterSettings(routes: Route[], input: MasterInput): ReturnType<typeof resolveNodeSettings>`: `resolveNodeSettings` for `{ role: ORCHESTRATOR_ROLE, vendor: masterVendor, model?: masterModel, effort?: masterEffort }`.
  - `defaultMasterVendor(db: Db, vendors: readonly Vendor[]): Vendor`: the card's route vendor when `vendors` includes it, else `'claude'`.
  - `masterChoiceProblem(catalog: ModelCatalog, routes: Route[], input: MasterInput): string | null`: problems are prefixed `master model: ` / `master effort: `. A `masterModel` is checked with `modelProblem` on the master vendor. A `masterEffort` is checked with `effortProblem` against the model `masterSettings` resolves.
- Produces: `GraphRunInput` gains `masterModel?: string; masterEffort?: string`. `renderPlannerPrompt`'s input gains `planning: string`.

- [ ] **Step 1: Write the failing tests**
  - `test/roles/master.test.ts`:

```ts
test('the master takes the card route on its vendor, else the task default', () => {
  const routes = [{ role: 'orchestrator', vendor: 'claude', model: 'opus', effort: 'high' }] as Route[];
  const base = { vendors: ['claude', 'codex'] as const, models: { claude: 'sonnet', codex: 'gpt-x' }, efforts: {} };
  expect(masterSettings(routes, { ...base, masterVendor: 'claude' })).toMatchObject({ vendor: 'claude', model: 'opus', effort: 'high' });
  expect(masterSettings(routes, { ...base, masterVendor: 'codex' })).toMatchObject({ vendor: 'codex', model: 'gpt-x', effort: null });
  expect(masterSettings(routes, { ...base, masterVendor: 'claude', masterModel: 'haiku', masterEffort: 'low' })).toMatchObject({ model: 'haiku', effort: 'low' });
});
test('the default master vendor is the card route vendor only when the task uses it', () => {
  setRoute(db, { role: 'orchestrator', vendor: 'codex', model: null, effort: null }, CATALOG);
  expect(defaultMasterVendor(db, ['claude', 'codex'])).toBe('codex');
  expect(defaultMasterVendor(db, ['claude'])).toBe('claude');
});
test('a master choice the catalog does not offer is named', () => {
  expect(masterChoiceProblem(CATALOG, [], { masterVendor: 'claude', masterModel: 'gpt-x', vendors: ['claude'], models: {}, efforts: {} })).toMatch(/^master model: /);
  expect(masterChoiceProblem(CATALOG, [], { masterVendor: 'claude', masterModel: 'haiku', masterEffort: 'nope', vendors: ['claude'], models: {}, efforts: {} })).toMatch(/^master effort: /);
});
```

  - `test/graph/prompts.test.ts`, `the planner prompt carries the user's planning instructions after the rules`: render with `planning: 'Use two levels.'`. Assert that the prompt contains the exact heading from Global Constraints, followed by `tag('user', 'Use two levels.')`, and that both come after `Rules for the plan:`. Update the other `renderPlannerPrompt` calls, here and in `test/graph/memoryWiring.test.ts`, to pass `planning`.
  - `test/graph/orchestrator.test.ts`:
    - `the master runs on the 主控 card's route and plans by its description`: set route `claude/opus/high` and save the card with description `Use two levels.`. Run the existing harness. Expect the master node to have `model: 'opus'`, `effort: 'high'` and `role: 'orchestrator'`, and its first prompt to contain `Use two levels.`.
    - The planner's role list has no `- orchestrator:` line.
    - Its registry card's role skill comes from the card (title `主控`).
  - `test/graph/orchestrator.test.ts`, `a card effort the master's model does not support becomes the default, with a notice on the master`. The built-in Claude models all offer every effort, so pass a test catalog in which `haiku` offers only `low, medium, high`. Set route `claude/null/max` and `masterModel: 'haiku'`. Expect the master's `effort` to be `null`, and a notice event on the master node naming `max`.
  - `test/graph/toolHandlers.test.ts`, `a plan node with the master role is rejected`: `plan_submit` with one node `role: 'orchestrator'` returns `ok: false`, and the text mentions `orchestrator`.
  - `test/graph/stepIn.test.ts`, `a rerun cannot give a node the master role`: rerun a failed child with `edits: { role: 'orchestrator' }`. The reply is refused and mentions `master`. No new version exists.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/roles/master.test.ts test/graph/prompts.test.ts test/graph/orchestrator.test.ts test/graph/toolHandlers.test.ts test/graph/stepIn.test.ts`
Expected: FAIL. `roles/master.ts` doesn't exist yet, the planner prompt has no planning section, and the master's model is the task default.

- [ ] **Step 3: Implement the planner and master changes**
  - `roles/master.ts`: the three functions in the Interfaces block.
  - `renderPlannerPrompt`: after the rules list, before the "When you are woken up" paragraph, add an empty line, the exact heading, then `tag('user', input.planning)`.
  - `orchestrator.ts`:
    - Delete the local `ORCHESTRATOR_ROLE` object.
    - `setup` creates the master with `masterSettings(listRoutes(db), { ...input })` (role `ORCHESTRATOR_ROLE`). Its registry card uses `getRole(db, ORCHESTRATOR_ROLE)!`. A `droppedEffort` is passed to `noticeDroppedEffort` (role `orchestrator`, node `master`) **after** `createNode`, so the notice is stored on the master.
    - `loop` passes `roles: workerRoles(this.db)` and `planning: getRole(this.db, ORCHESTRATOR_ROLE)!.description`.
  - `toolHandlers.ts`: `withRoleDefaults` and `checkPlan`'s `roles` use `workerRoles`.
  - `stepIn.ts` `rerun`: before the existence check, refuse `edits.role === ORCHESTRATOR_ROLE` with `role "orchestrator" is the master's role; a node cannot take it`.

- [ ] **Step 4: Run them and see them pass**, then run the whole kernel suite with `npx vitest run`, and `npm run typecheck`.
Expected: the new tests pass. Any failures left are the known load-noise files (git.test, diff.test and the others that pass alone). Re-run each failing file alone to confirm it passes.

- [ ] **Step 5: Commit** `feat(kernel): the master plans by the 主控 card and runs on its route`

---

### Task 3: New-task API and command line use the card

**Files:**
- Modify: `packages/kernel/src/server/apiTypes.ts:35-40` (`NewTaskRequest`)
- Modify: `packages/kernel/src/server/taskRunner.ts` (`FIELDS`, `parseNewTask`, `startChecked`, `launch`, `start`)
- Modify: `packages/kernel/src/cli/args.ts` (`GraphArgs.master`, `parseGraphArgs`, the usage text at line 56)
- Modify: `packages/kernel/src/cli/graphRun.ts:58`, `packages/kernel/src/cli/graphInteractive.ts:54`
- Test: `packages/kernel/test/server/write.test.ts`, `packages/kernel/test/cli/args.test.ts`, `packages/kernel/test/cli/graphInteractive.test.ts`

**Interfaces:**
- Consumes: `defaultMasterVendor`, `masterChoiceProblem` (Task 2); `GraphRunInput.masterModel/masterEffort` (Task 2).
- Produces:
  - `NewTaskRequest`: `masterVendor?: Vendor` (now optional), `masterModel?: string`, `masterEffort?: string`.
  - `parseNewTask(body: unknown, defaultMaster?: (vendors: readonly Vendor[]) => Vendor): ParsedNewTask`. The default for `defaultMaster` is `() => 'claude'`. Also `type ParsedNewTask = Required<Omit<NewTaskRequest, 'masterModel' | 'masterEffort'>> & Pick<NewTaskRequest, 'masterModel' | 'masterEffort'>`.
  - `GraphArgs.master?: Vendor` (undefined when `--master` is not given).

- [ ] **Step 1: Write the failing tests**
  - `test/server/write.test.ts`:
    - `a new task without masterVendor takes the 主控 card's vendor`: set route `codex/null/null`, then POST `{ text, vendors: ['claude','codex'] }`. The master node's vendor is `codex`. With `vendors: ['claude']` it is `claude`.
    - `masterModel and masterEffort set the master only`: POST `masterModel: <a claude catalog model>` and `masterEffort: <one of its efforts>`, plus `models: { claude: 'sonnet' }`. The master gets the posted model and effort; the task's default stays `sonnet`, as later nodes show.
    - `a master model the catalog does not offer is a 400 naming it`: the response is 400 and its body matches `/^master model: /`.
    - `masterModel must be a non-empty text`: `masterModel: ''` gives a 400.
  - `test/cli/args.test.ts`: the default parse expects no `master` key (update line 60). `--vendors codex` without `--master` no longer throws in parsing. `--master codex --vendors claude` still throws `--vendors must include the master vendor (codex)`.
  - `test/cli/graphInteractive.test.ts`: when `--master` is left out, the request sent to the runner has no `masterVendor`.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/server/write.test.ts test/cli/args.test.ts test/cli/graphInteractive.test.ts`
Expected: FAIL. The card's vendor is ignored and `masterModel` is an unknown field.

- [ ] **Step 3: Implement the API and command-line changes**
  - `parseNewTask`:
    - The master is `body.masterVendor ?? defaultMaster(vendors)`, worked out after `vendors`.
    - `masterModel` / `masterEffort` are optional non-empty texts.
    - Both go into `FIELDS`.
  - `start` calls `parseNewTask(req, (vs) => defaultMasterVendor(db, vs))`.
  - `startChecked` runs `masterChoiceProblem(catalog, listRoutes(db), v)` after `defaultsProblem` (400 on a problem).
  - `launch` passes `masterModel` / `masterEffort` to `runGraphTask` when set.
  - `args.ts`:
    - `master` is undefined unless `--master` is given.
    - The "must include the master vendor" check runs only for an explicit master.
    - The usage line reads `--master: the master's vendor (default: the orchestrator role's route vendor when the task uses it, else claude)`.
  - `graphRun.ts`: `masterVendor: graph.master ?? defaultMasterVendor(db, graph.vendors)`. After that, check that `graph.vendors` includes the resolved master, and throw `UsageError(\`--vendors must include the master vendor (${master})\`)` otherwise. This keeps `--vendors codex` with no card route an error, as today; add that case to `test/cli/args.test.ts` or the graph-run test that already calls `runGraph`.
  - `graphInteractive.ts`: send `masterVendor` only when `graph.master` is set.

- [ ] **Step 4: Run them and see them pass**, then run `npx vitest run test/server test/cli` and `npm run typecheck`.
Expected: PASS.

- [ ] **Step 5: Commit** `feat(kernel): new tasks default the master to the 主控 card and take a master model and effort`

---

### Task 4: Web — the 主控 card on the roles page, kept off worker pickers

**Files:**
- Modify: `packages/web/src/roles/RolesPage.tsx`, `packages/web/src/roles/RoleForm.tsx`
- Modify: `packages/web/src/panel/NodePanel.tsx:64-68`
- Modify: `packages/web/src/plan/PlanReview.tsx:208-209`
- Modify: `packages/web/src/strings.ts` (`rolesPage`)
- Test: `packages/web/test/RolesPage.test.tsx`, `packages/web/test/NodePanel.test.tsx`, `packages/web/test/PlanReview.test.tsx`

**Interfaces:**
- Consumes: `RoleView.master` (Task 1), through `@trellis/api`.
- Produces: the strings `S.rolesPage.field.planning = '规划说明'`, `S.rolesPage.masterHint = '主节点规划时按这里的说明做；路由的厂商、模型和强度是新任务主节点的默认值。'` and `S.rolesPage.reviewNone = '—'`.

- [ ] **Step 1: Write the failing tests** (add `master: false` to the existing `RoleView` fixtures, and a master fixture `{ name: 'orchestrator', title: '主控', builtin: true, customized: false, master: true, … }`)
  - `RolesPage.test.tsx`:
    - `the master card's form shows only title, planning instructions and route`: open 编辑 on 主控. Fields 显示名, 规划说明, 路由模型 and 路由强度 are present. 可写路径, 自主上限, 默认完成标准 and 启用审查 are absent. 角色名 is not editable (as for any existing role). The hint `S.rolesPage.masterHint` is shown.
    - Saving sends title and description: `saveRole` is called with `('orchestrator', expect.objectContaining({ title, description }))`.
    - `the master row shows — for review and offers 恢复默认`.
    - `the review-role suggestions leave out the master role`: the datalist options don't include `orchestrator`.
  - `NodePanel.test.tsx`:
    - `the master's role picker is locked and shows 主控`: master node `{ parentId: null, role: 'orchestrator' }`. The role select is disabled and its shown option is `主控`, not `orchestrator（已删除）`.
    - `a worker's role picker does not offer 主控`.
  - `PlanReview.test.tsx`, `the plan's role picker does not offer 主控`.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/RolesPage.test.tsx test/NodePanel.test.tsx test/PlanReview.test.tsx` (in `packages/web`)
Expected: FAIL.

- [ ] **Step 3: Implement the web role changes**
  - `RoleForm`:
    - When `role?.master`, render only 显示名, 规划说明 (`field.planning`, in place of `field.description`), the route pickers and `masterHint`.
    - It still sends the role's current values for the hidden fields.
  - `RolesPage`:
    - The review cell for a master row is `reviewNone`.
    - `roleNames` passed to `RoleForm` leaves out master roles.
  - `NodePanel`:
    - For `node.parentId === null`, the role select is disabled. Its options are the node's own role, using that library entry's title when found.
    - For other nodes, the options are `library.filter((r) => !r.master)`.
  - `PlanReview`: the options are `library.filter((x) => !x.master)`.

- [ ] **Step 4: Run them and see them pass**, then run `npx vitest run` and `npm run typecheck` in `packages/web`.
Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): edit the 主控 card on the roles page; keep it off worker role pickers`

---

### Task 5: Web — the new-task form's master pickers

**Files:**
- Modify: `packages/web/src/app/NewTaskForm.tsx`
- Modify: `packages/web/src/models/ModelPicker.tsx` (`ModelPicker` gains `noGroupDefault?: boolean`; `EffortPicker` gains `unsetLabel?: string`)
- Modify: `packages/web/src/app/App.tsx` (pass an api with `roles` to `NewTaskForm`, if it does not already)
- Modify: `packages/web/src/strings.ts` (`newTask`)
- Test: `packages/web/test/NewTaskForm.test.tsx`, `packages/web/test/ModelPicker.test.tsx`

**Interfaces:**
- Consumes: `NewTaskRequest.masterModel/masterEffort` and optional `masterVendor` (Task 3); `RoleView.master`, routes from `api.roles()` (Task 1).
- Produces:
  - `NewTaskForm`'s `api` prop: `Pick<Api, 'createTask'> & Partial<Pick<Api, 'getModels' | 'roles'>>`.
  - Strings: `S.newTask.masterModel = '主控模型'`, `S.newTask.masterEffort = '主控强度'`, `S.newTask.byCard = (v: string): string => \`按主控卡（${v}）\``, `S.newTask.byTask = '按任务的设置'`.

- [ ] **Step 1: Write the failing tests**
  - `NewTaskForm.test.tsx` (api with `roles: async () => ({ roles: [MASTER], routes: [{ role: 'orchestrator', vendor: 'codex', model: 'gpt-x', effort: 'high' }] })`):
    - `主控厂商 starts at the card's vendor`: after load, the 主控厂商 select shows Codex.
    - `the master pickers' unset options name the card`: the 主控模型 select's first option is `按主控卡（gpt-x）`, and 主控强度's is `按主控卡（high）`. After switching 主控厂商 to Claude, both read `按任务的设置`.
    - `an untouched form sends no master model or effort`: the request has `masterVendor: 'codex'` and no `masterModel` / `masterEffort`.
    - `a picked master model and effort are sent`: they are sent as `masterModel` / `masterEffort`, and the per-vendor `models` are unchanged.
    - `switching 主控厂商 clears the master model and effort`: pick a Codex model, switch to Claude, submit. There is no `masterModel` in the request.
    - `a 主控厂商 the user chose is not overwritten when roles load late`: resolve `roles` after changing the select; the select keeps the user's choice.
    - Without `roles` in the api (the existing tests), the form behaves as before, with 主控厂商 Claude.
  - `ModelPicker.test.tsx`: `noGroupDefault hides the CLI default option`. `EffortPicker shows unsetLabel for the empty option`.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/NewTaskForm.test.tsx test/ModelPicker.test.tsx` (in `packages/web`)
Expected: FAIL.

- [ ] **Step 3: Implement the form changes**
  - Load roles with `useRoles` and find the route whose `role` is the master role's name.
  - Until the user changes 主控厂商, it follows the route's vendor once roles load.
  - Under 主控厂商, add the 主控模型 picker: `ModelPicker` with `vendors={[master]}`, `allowUnset`, `noGroupDefault`, and `unsetLabel` set to `byCard(route.model)` when the route is on the master vendor and has a model, else `byTask`. Add the 主控强度 picker: `EffortPicker` for the master vendor and the picked master model, with `unsetLabel` set to `byCard(route.effort)` under the same rule.
  - Changing 主控厂商 clears both.
  - `build` adds `masterModel` / `masterEffort` only when set.

- [ ] **Step 4: Run them and see them pass**, then run `npx vitest run`, `npm run typecheck` and `npm run build` in `packages/web`.
Expected: PASS, and the build succeeds.

- [ ] **Step 5: Commit** `feat(web): new-task form picks the master's model and effort, defaulting to the 主控 card`

---

## Done when

- Kernel and web suites pass, aside from the known kernel load-noise files, each of which passes alone.
- `npm run typecheck` and `npm run build` succeed at the repo root.
- In a demo serve:
  - the roles page shows 主控 first;
  - after the card's route is set to Claude Opus/high, a new task's master runs on opus with `--effort high`, and its first prompt carries the card's planning instructions;
  - an old task's master shows 主控 in the node panel.

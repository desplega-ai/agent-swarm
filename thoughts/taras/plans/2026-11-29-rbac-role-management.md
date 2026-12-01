---
date: 2026-11-29
author: Taras (with Claude)
topic: "RBAC role management: role CRUD API, Roles UI, per-role visible sections"
tags: [plan, rbac, roles, ui, dashboard]
status: in-progress
autonomy: critical
commit_per_phase: true
base: origin/main at 4237c90927 (2026-11-29)
worktree: ~/.t3/worktrees/agent-swarm/t3-4f0f887b-c18b4131b3ff8174 (PR 1: feat/rbac-role-management, merged; PR 2: feat/rbac-roles-ui)
research: thoughts/taras/research/2026-11-29-rbac-role-management-research.json
---

# RBAC Role Management Implementation Plan

## Overview

Operators get a predictable way to control roles. They can create, edit and delete custom roles through an API and a Roles page. They can give a person or an invite any role. Each role says which dashboard pages its holders see (example: invited users see only Sessions).

- **Motivation**: users ask to control what invited people see. Roles today are code constants, and the People page writes a profile field that grants nothing.
- **Related**: issue #2363, `src/be/rbac-roles.ts`, `src/http/user-roles.ts`, `apps/ui/src/lib/use-can.ts`, `apps/ui/src/components/layout/app-sidebar.tsx`

### Decisions (Taras, 2026-11-29)

1. Page visibility is cosmetic. No new read enforcement on GET routes. The Roles page says so.
2. Visible pages are their own field on the role (`sections`), not verbs. Grant-all roles see everything. `/api/whoami` returns the list.
3. The role editor is one grid: one row per product area with None, View or Manage. An area with several pages can be expanded to hide single pages. The editor offers presets (list in Phase 5, to align on).
4. A custom role is the person's main role. A person holds one main role: `admin`, `requester`, `viewer` or a custom role. The built-in extras (`auditor`, `obs-lite-integration`) can be added on top.
5. Built-in roles are read-only through the API.
6. A configurable default role for users created outside invites.
7. Approvals match `approvers.roles` against RBAC role names only. This is a breaking change and it is accepted.
8. The profile field `users.role` becomes Title: `title` is the API field, `role` stays as a deprecated alias, the database column keeps its name. It has no authorization meaning anywhere after this plan.
9. An optional, operator-run command can map old Title values to RBAC roles. It never runs automatically.

### In flight, not part of this plan

Worker authz gates ship as their own PR: #3802, branch `feat/authz-worker-gates` (replaces external PRs #3392 and #3394, both closed). It adds the verbs `workflow.write.any`, `schedule.write.any` and `memory.index`, the operator setting `WORKER_CATALOG_WRITES` (`allow` by default), and it refactors `src/http/request-principal.ts`. Whichever of the two lands second adds the three verbs to the area map (the type check forces it): `workflow.write.any` and `schedule.write.any` under Automations manage, `memory.index` under Memory manage.

## Current State Analysis

**Data model**

- Three tables: `roles`, `role_permissions`, `principal_roles`. SQLite DDL in `src/be/migrations/109_rbac_roles.sql:13-48`, Postgres in `src/be/migrations/postgres/367_baseline.sql:1418-1430`. All three already carry `created_by` and `updated_by`.
- Built-in roles are code constants in `src/be/rbac-roles.ts:21-102`, synced at boot by `ensureRbacSeedsSynced` (`:426-503`). The sync touches only rows with a built-in id. It never deletes or rewrites a custom row.
- Nothing writes a custom role today. The only writers are the boot sync and raw SQL in tests.
- `setUserRoles` (`src/be/rbac-roles.ts:358-420`) forces exactly one of three hard-coded primary names (`PRIMARY_ROLE_NAMES`, `:112`). It has a last-admin guard (`:346-349`) and refuses operator-granted verbs to user actors (`OPERATOR_GRANTED_VERBS`, `:109`).
- The default role is admin in three places: the constant `DEFAULT_ROLE_ID` (`:11`), the insert trigger `trg_users_default_role` (`109_rbac_roles.sql:73-79`, Postgres twin in `src/be/migrations/postgres/parts/triggers.sql:854-864`), and the boot heal that gives admin to users with no role (`src/be/rbac-roles.ts:486-492`).
- Deleting a role cascades to `principal_roles`. The boot heal would then make those users admin.

**Two storage engines**

- Migrations come in pairs with the same ordinal: `src/be/migrations/NNN_x.sql` and `src/be/migrations/postgres/NNN_x.sql`. Both chains end at 394 (`scripts/check-migration-conflicts.sh:109-137`, `runbooks/postgres.md:202`).
- No new triggers (`scripts/storage-checks/check-no-new-triggers.ts`). Heads must match (`check:schema-parity`). SQL lives in `packages/storage*` only. Every TEXT column needs a class in `.text-columns.json` (`scripts/check-text-columns.ts`).
- A plain TEXT column is the cheapest addition. A boolean or JSON column needs `column-types.json` and data-copy work.

**HTTP**

- `src/http/user-roles.ts`: `GET /api/rbac/roles`, `GET` and `PUT /api/users/{id}/roles`. Guard `ensureRoleManager` (`:85`): operator key or grant-all user. Verb `user.role.manage`.
- `GET /api/whoami` is in `src/http/users.ts:1071-1096`. Its operator branch returns a hard-coded grants object (`:1094`).
- Invites accept a closed enum `INVITE_ROLES` (`src/http/users.ts:607`).
- Operator settings: `VALIDATED_KEYS` in `src/be/swarm-config-guard.ts:531`, catalog in `apps/ui/src/lib/configuration-catalog.ts`.
- A human-only config key refuses the operator key, every agent and every page session. Only a user token or a dashboard user session with grant-all can write it (`ensureHumanOnlyConfigWrite`, `src/http/config.ts:218-235`).
- User delete (`src/be/db.ts:9429-9500`) and user merge (`src/be/user-merge-jobs.ts:299`) do not detach roles. `principal_roles.principalId` has no foreign key.

**Verbs**

- 116 verbs in `src/rbac/permissions.ts:19-514`, each with a description and a namespace.
- A user role acts mainly at admission (`src/rbac/admission.ts:34-59`). `can()` uses the fixed legacy rule per principal kind, so some verbs change nothing for a user.
- 199 of 217 GET routes declare no verb. A "view" level therefore stores no verb for most areas. It can only mean "the area is visible".
- Research did not confirm that every "manage" verb works for a user principal. Three examples: `script.global.write` (the upsert route requires an agent, `src/http/scripts.ts:729-735`), `memory.edit.any` (`src/http/memory.ts:1294-1296`), `page.delete.any`. Phase 1 proves each area with a scenario.

**Dashboard**

- One binary check, `useIsAdmin()`, repeated in five surfaces: the sidebar (`app-sidebar.tsx:670-675`, `:836`), the Settings rail (`settings-layout.tsx:137-142`), the command palette (`command-menu.tsx:232`, `routes.tsx` handles), the mention menu (`mention-menu.tsx:53`), and `AdminRoute` on Settings and Connect routes.
- Unknown grants mean "show everything": an operator-key tab, a pending or failed whoami, an older API (`apps/ui/src/lib/use-can.ts:1-12`). So page hiding works only on a tab that holds a user token.
- whoami is cached with a 60 second stale time and persisted for 6 hours (`apps/ui/src/api/hooks/use-whoami.ts:22`).
- The dashboard already imports constants from the root `src` tree by relative path (`src/telemetry-contract/ranking-taxonomy.gen.ts`), and `Dockerfile.ui` copies `src/`.
- The sidebar and the Apps search provider disagree today: Apps is open in the sidebar and admin-only in the palette.

**Profile field `users.role`**

- One server authorization use: `approvers.roles` matches it by exact string (`src/http/approval-requests.ts:1041`). The dashboard mirrors that in `apps/ui/src/lib/approval-inline.ts:45`.
- Six dashboard gates read it through `isAdminLike` (`apps/ui/src/lib/user-role.ts:4-8`). An empty value counts as admin.
- One extension template reads it in SQL (`sql-admin-only`). The dreaming memtax script filters on it (`dreaming-memtax-create.ts:266-271`, `:809-810`).
- It is on the public wire: `User`, `whoami.user`, `POST` and `PATCH /api/users`, the poll and paused-task `requestedBy` payload, four MCP tools. It is not in `packages/agent-swarm-sdk`.
- Slack enrichment writes the value `member` for auto-created users (`src/slack/enrich.ts:167`).

## Desired End State

1. `POST`, `PATCH` and `DELETE` on `/api/rbac/roles` manage custom roles. Built-in roles answer 403.
2. A custom role is a level per area plus a page list. The API expands levels to verbs and returns the level per area.
3. A person holds one main role (built-in or custom) plus optional built-in extras. Invites accept any main role.
4. `GET /api/whoami` returns `grants.sections` for every caller.
5. An operator sets the default role for new users. The first user of a swarm is always admin.
6. The dashboard has a Roles page, a real role select on People and in the invite dialog, and it hides pages that the caller's role does not list.
7. `approvers.roles` matches RBAC role names. The profile field is called Title and grants nothing.

Verify with the Manual E2E section at the end.

## What We're NOT Doing

- Read enforcement on GET routes. A hidden page is still readable through the API.
- Originator-aware `can()`. Roles still restrict users only, not agents.
- Scoping of connections, apps, pages or memory by owner or team.
- Custom extra roles, and custom grant-all roles. Only the built-in `admin` grants everything.
- Raw permission verbs on custom roles. A custom role holds only what the grid offers. Secret reads, all KV writes and act-as-agent stay admin-only in this version.
- Editing built-in roles, including `obs-lite-integration`.
- A physical rename of the `users.role` column.
- An audit log for role edits beyond `created_by` and `updated_by`.
- New verbs on routes that are `ungated` today. A level cannot unlock them. They stay admin-only.

## Implementation Approach

- **Server owns the map.** The verb-to-area map and the page list live in `src/rbac/`. The API expands levels and returns derived levels. The dashboard holds no mapping logic.
- **One TEXT column.** `roles.sections` stores a JSON array as text. No new table, no trigger.
- **Additive for the dashboard.** Keep `adminOnly` as it is and add an optional `section` beside it. Pages that everyone sees today get a section id. Admin-only pages stay admin-only unless a role lists them.
- **Version gates.** The dashboard deploys from main on merge. The production API runs `:prod` and deploys later. Every new page, control and request field in the dashboard is gated on the API version with `useFeatureGate`.
- **No behavior change for existing users.** Built-in `requester` and `viewer` get the page list they see today. The default role stays admin until an operator changes it.
- **Four PRs**, in this order. Each one is shippable alone.

| PR | Phases | Content |
|---|---|---|
| 1 | 1 to 4 | API: registries, migration, role CRUD, default role |
| 2 | 5 to 6 | Dashboard: Roles page, People and invite role select |
| 3 | 7 | Dashboard: page visibility |
| 4 | 8 to 9 | Title rename and approvals on RBAC roles |

Order change (Taras, 2026-11-30): PR 1 is merged (#3818, `954a6d1b81`). Phase 8 runs in parallel with Phase 5 in its own worktree and ships as its own PR. Phase 9 follows Phase 8.

## Quick Verification Reference

Run from the worktree root.

- `bun run check:local`
- `bun run lint` and `bun run lint:slop`
- `bun run tsc:check:tsc`
- `bun run check:rbac-coverage`
- `bun run check:schema-parity` and `bun run check:no-new-triggers`
- `bash scripts/check-migration-conflicts.sh`
- `bun scripts/check-floating-promises.ts` and `bun scripts/check-promise-sinks.ts`
- `bun run e2e --only <scenario>` and `bun run e2e --strict`
- `bun run e2e --engine postgres --only <scenario>` (needs `E2E_POSTGRES_URL`)
- `bun run docs:openapi`
- `cd apps/ui && bun install --frozen-lockfile && bun run lint && bunx tsc -b`
- `bun run e2e:ui -- --no-build specs/<spec>.spec.ts`

---

## Phase 1: Shared registries for pages and areas

### Overview

Two pure modules exist in `src/rbac/`: the list of dashboard page ids, and the map from every verb to an area and level. A type check fails when a verb is in neither an area nor the exclusion list. One e2e scenario proves, per area, that the Manage level lets a user call the area's write routes.

### Changes Required:

#### 1. Page ids
**File**: `src/rbac/sections.ts` (new, no imports)
**Changes**: Export `DASHBOARD_SECTION_IDS` as a const tuple, the type `DashboardSectionId` and `isSectionId()`. Ids, one per sidebar or Settings row: `home`, `sessions`, `files`, `pages`, `apps`, `schedules`, `workflows`, `approvals`, `channels`, `tools`, `ai-providers`, `agents`, `tasks`, `skills`, `memory`, `scripts`, `usage`, `people`, `roles`, `configuration`, `extensions`, `runtime-pools`, `repos`, `debug`, `secrets`, `templates`, `playground`, `fetch-credentials`. Servers and Appearance are not in the list. They are browser-local and always visible. Export `LEGACY_OPEN_SECTIONS`: `home`, `sessions`, `files`, `pages`, `apps`, `approvals`, `agents`, `tasks`.

#### 2. Area map
**File**: `src/rbac/permission-areas.ts` (new, type-only import of `PermissionVerb`)
**Changes**: A map typed `satisfies Record<PermissionVerb, { area: AreaId; level: "view" | "manage" } | { excluded: ExclusionReason }>`. Export `AREAS`: id, label, its page ids, view verbs, manage verbs. Export `expandLevels(levels)` (returns verbs and default pages) and `deriveLevels(verbs, sections)` (returns a level per area: Manage when the role holds every Manage verb of the area, View when at least one page of the area is listed, else None). Levels are cumulative. A role saved through levels always gets the baseline verbs `favorite.write.own` and `checklist.write.own`.

Proposed areas (13). **Taras: review this table.**

| Area | Pages | View verbs | Manage adds |
|---|---|---|---|
| Sessions & tasks | home, sessions, tasks | `task.read.own`, `session.presence` | `task.create.own`, `task.cancel.own`, `task.steer.own`, `task.action.own`, `task.fs.mutate`, `session.share` |
| Files | files | `fs.join.own`, `comb.presence`, `objects.read` | `objects.write` |
| Pages | pages | `page.launch` | `page.delete.any`, `design-system.write` |
| Apps | apps | `app.use` (label the level "Use") | `app.manage` |
| Automations | schedules, workflows | none | `workflow.trigger`, `workflow.run.event`, `schedule.run.any` |
| Approvals | approvals | none | `approval.respond`, `approval.cancel.any`, `improvement.submit`, `improvement.approve` |
| Integrations | channels, tools, playground, fetch-credentials | none | `integration.chat.manage`, `integration.chat.post`, `task.slack.thread.bind`, the `mcp-server.*` write verbs, `mcp-oauth.*`, `script-connection.*`, `oauth-app.manage`, `oauth-authorization.manage` |
| Agents & runtime | agents, runtime-pools | none | `agent.profile.update.any`, `agent.lifecycle.manage`, `runtime_pool.write`, `runtime_pool.bind`, `runtime_controller.write` |
| Skills | skills | none | the seven `skill.*` write verbs |
| Scripts | scripts | `script.search` | `script.run`, `script.run.durable`, `script.run.cancel`, `script.global.write`, `script.global.delete`, the four `script.api.*` write verbs |
| Memory | memory | none | `memory.delete.any`, `memory.reembed`, `memory.write.consolidated`, `memory.edit.any` |
| Configuration | configuration, ai-providers, extensions, repos, templates, debug | none | `config.write.any`, `config.delete.any`, `models.groups.write`, `heartbeat.trigger`, `prompt-template.write`, the `repo.*` write verbs, the `extension.*` write verbs |
| Usage & budgets | usage | none | `budget.write` |

Excluded from the grid, with the reason stored in the map:

- Baseline, added to every levels-built role: `favorite.write.own`, `checklist.write.own`.
- Operator-granted: `session.read.all`.
- Grant-all only: `user.role.manage`. This is why the `people`, `roles` and `secrets` pages belong to no area. Only a grant-all role sees them.
- Secret reads, admin only in this version: `config.read.secrets`, `mcp-server.read.secrets`, `script.api.read.secrets`.
- Impersonation: `agent.act.any`, `agent.token.manage`.
- All KV and room writes: `kv.write.any`. Admin only in this version, because it reaches app state.
- Verbs that change nothing for a user (agent-only or decided by principal kind). The full list is in the research file under `verb-area-map`.

#### 3. Built-in viewer renders clean
**File**: `src/be/rbac-roles.ts`
**Changes**: Add `task.read.own` to the built-in `viewer`. No route declares this verb, so behavior does not change. Update the pinned verb set in `src/tests/rbac-roles.test.ts`.

#### 4. Proof per area
**File**: `scripts/e2e/scenarios/rbac-area-levels.ts` (new)
**Changes**: For each area, insert a role with that area's Manage verbs (direct storage call from the scenario helpers until Phase 3 exists, then switch to the API), give it to a user, and call one write route per verb with the user's token. Expect no admission 403. For each verb that a handler still refuses for a user, move the verb to the exclusion list with the reason "handler denies users", and record it in this plan. An area that loses all its Manage verbs offers only None and View in the editor.

### Phase 1 results (2026-11-29)

The scenario `rbac-area-levels` proves every Manage verb below for a user principal. Each proof has a control: the viewer gets the admission 403, or (for the two thread-binding verbs) a user with only `task.create.own` gets the binding 403. `script.run` is proven on `/mcp-user` (`POST /api/scripts/run` needs an agent). `memory.edit.any` is proven through a signed-in page session. 116 verbs: 60 in areas, 56 excluded, each exactly once (after the Phase 3 change below).

Final area table (rendered from `AREAS`):

| Area | Pages | View verbs | Manage verbs |
|---|---|---|---|
| Sessions & tasks (`sessions-tasks`) | home, sessions, tasks | `task.read.own`, `session.presence` | `task.create.own`, `task.cancel.own`, `task.steer.own`, `task.action.own`, `task.fs.mutate`, `session.share`, `task.progress.write` |
| Files (`files`) | files | `fs.join.own`, `comb.presence`, `objects.read` | `objects.write` |
| Pages (`pages`) | pages | `page.launch` | `page.delete.any`, `design-system.write` |
| Apps (`apps`) | apps | `app.use` | `app.manage` |
| Automations (`automations`) | schedules, workflows | none | `workflow.trigger`, `workflow.run.event`, `schedule.run.any` |
| Approvals (`approvals`) | approvals | none | `approval.respond`, `approval.cancel.any`, `improvement.submit`, `improvement.approve` |
| Integrations (`integrations`) | channels, tools, playground, fetch-credentials | none | `integration.chat.manage`, `integration.chat.post`, `task.slack.thread.bind`, `mcp-server.delete.any`, `mcp-server.install.any`, `mcp-server.uninstall.any`, `mcp-oauth.authorize.any`, `mcp-oauth.manage`, `script-connection.manage`, `oauth-app.manage`, `oauth-authorization.manage` |
| Agents & runtime (`agents-runtime`) | agents, runtime-pools | none | `agent.profile.update.any`, `agent.lifecycle.manage`, `runtime_pool.write`, `runtime_pool.bind`, `runtime_controller.write` |
| Skills (`skills`) | skills | none | `skill.create.swarm`, `skill.install.any`, `skill.install.global`, `skill.uninstall.any`, `skill.update.any`, `skill.delete.any` |
| Scripts (`scripts`) | scripts | `script.search` | `script.run`, `script.run.durable`, `script.run.cancel`, `script.api.create`, `script.api.update`, `script.api.rotate`, `script.api.delete` |
| Memory (`memory`) | memory | none | `memory.delete.any`, `memory.reembed`, `memory.write.consolidated`, `memory.edit.any` |
| Configuration (`configuration`) | configuration, ai-providers, extensions, repos, templates, debug | none | `models.groups.write`, `heartbeat.trigger`, `prompt-template.write`, `repo.merge-policy.write`, `repo.exec-config.write`, `repo.delete`, `extension.write`, `extension.activate` |
| Usage & budgets (`usage-budgets`) | usage | none | `budget.write` |

Exclusions by reason:

- baseline (2): `favorite.write.own`, `checklist.write.own`
- operator-granted (1): `session.read.all`
- grant-all only (3): `user.role.manage`, `config.write.any`, `config.delete.any` (Phase 3 review, Taras 2026-11-29: swarm config holds security switches such as `RBAC_ENABLED`, budget admission and SSRF guards, and the server applies them, so a config writer can lift every limit)
- secret read (3): `config.read.secrets`, `mcp-server.read.secrets`, `script.api.read.secrets`
- impersonation (2): `agent.act.any`, `agent.token.manage`
- KV/room write (1): `kv.write.any`
- no effect for a user (27): `user.manage`, `agent.context.read.any`, `task.cancel.any`, `task.steer.any`, `memory.learning.inject`, `extension.install.inline`, `channel.delete`, `integration.kapso.manage`, `integration.chat.read`, `integration.chat.dm`, `integration.slack.post`, `integration.slack.read`, `integration.slack.thread.start`, `integration.slack.channel.create`, `integration.slack.channel.invite`, `integration.slack.channel.archive`, `integration.slack.upload`, `integration.slack.delete`, `integration.slack.update`, `credential-binding.manage`, `checklist.write.agent`, `skill.promote.swarm`, `schedule.deferral.update.any`, `schedule.target.update.any`, `task.parent.attach`, `task.requester.assign`, `memory.read.any`
- handler denies users (9), each refusal checked by the scenario:

| Verb | Route | Handler refusal |
|---|---|---|
| `models.catalog.write` | `POST /api/models-catalog/refresh` | 403, lead agent or operator only |
| `models.harness-support.write` | `PUT /api/models-catalog/harness-support` | 403, registered agent or operator only |
| `models.profiles.write` | `POST /api/model-profiles` | 403, operator only |
| `mcp-server.create.swarm` | `POST /api/mcp-servers` | 403, lead agent or operator only |
| `mcp-server.update.any` | `PUT /api/mcp-servers/{id}` | 403, owner agent, lead or operator only |
| `mcp-server.stdio.write` | `PUT /api/mcp-servers/{id}` | 403, the update guard refuses users first |
| `script-connection.invoke` | `POST /api/script-connections/{id}/sql-query` | 400, needs an agent identity |
| `script.global.write` | `POST /api/scripts/upsert` | 400, needs a lead agent |
| `script.global.delete` | `DELETE /api/scripts/{name}?scope=global` | 400, needs a lead agent |

Changes against the proposed table: Configuration lost `extension.install.inline` (its check uses `can()`, and the legacy rule admits every user). Sessions & tasks gained `task.progress.write`. Memory gained `memory.write.consolidated` and `memory.edit.any`. Skills has six verbs, not seven (`skill.promote.swarm` changes nothing for a user). The `models.*` write verbs other than `models.groups.write` are refused by their handlers. Known gap: the scenario writes the role grants from its own probe table, so it cannot catch a verb moved to the wrong area. Phase 3 closes it: the scenario then creates roles from levels through the API.

Rebase on #3802 (merged 2026-11-29): its verbs `workflow.write.any`, `schedule.write.any` and `memory.index` are checked only through `can()`, whose legacy rules admit every user, so they are excluded as "no effect for a user" (not Automations or Memory Manage as guessed above).

Phase 3 change (review finding, Taras decision 2026-11-29): Configuration also lost `config.write.any` and `config.delete.any`, now grant-all only. A scoped role can read the Configuration page but cannot change swarm config.

### Success Criteria:

#### Automated Verification:
- [x] Type check passes, and removing one verb from the map makes it fail: `bun run tsc:check:tsc`
- [x] RBAC checks pass: `bun run check:rbac-coverage && bash scripts/check-rbac-boundary.sh`
- [x] The area scenario passes: `bun run e2e --only rbac-area-levels`
- [x] Lint passes: `bun run lint && bun run lint:slop`
- [x] Existing role tests pass: `bun run test:root -- src/tests/rbac-roles.test.ts`

#### Automated QA:
- [x] The agent prints the final area table from `AREAS` with a one-off `bun -e` script and checks that 116 verbs (plus any new ones on main) each appear exactly once across areas and exclusions.

#### Manual Verification:
- [x] Taras confirms the area table and the exclusion list.

**Implementation Note**: After this phase, pause for manual confirmation. Commit as `[phase 1] rbac page and area registries` after verification passes.

---

## Phase 2: Storage for custom roles and page lists

### Overview

The `roles` table has a `sections` column on both engines, and the storage layer can create, update and delete a custom role in one transaction. Built-in roles carry a page list that equals what their holders see today.

### Changes Required:

#### 1. Migration pair
**File**: `src/be/migrations/399_role_sections.sql` (new) and `src/be/migrations/postgres/399_role_sections.sql` (new)
**Changes**: `ALTER TABLE roles ADD COLUMN sections TEXT;` and `ALTER TABLE "roles" ADD COLUMN "sections" text;`. Ordinals 395 to 398 are claimed by open PRs (#3264, #3209, #3297, #3800) as of 2026-11-29. Check main and the open PRs again before the push and take the next free number. Add the column to `.text-columns.json` under `roles` with the class `exempt: "enum or fixed-format value"`.

#### 2. Repository
**File**: `packages/storage/src/repositories/rbac.ts`, contract tests in `packages/storage/test/contract/rbac.ts`
**Changes**: Add `sections` to the role row and to `listRoles` and `listUserRoles`. Add `insertCustomRole`, `updateCustomRole` (replaces name, description, sections and the verb set) and `deleteCustomRole`. Each has `isBuiltin = false` in its WHERE clause. Add `countRoleHolders(roleId)`. It counts only live users: not deleted and not merged into another user. Shared SQL only. No engine-specific copy unless a dialect difference requires it.

#### 3. Built-in page lists
**File**: `src/be/rbac-roles.ts`
**Changes**: Add `sections` to `BUILTIN_ROLES`: `requester` and `viewer` get `LEGACY_OPEN_SECTIONS`. `auditor` and `obs-lite-integration` get an empty list. `admin` needs none (grant-all). Add the column to `updateBuiltinRole` so the boot sync keeps it current. Add `getUserSections(userId)`: the union over the user's roles, or the full list for grant-all.

### Success Criteria:

#### Automated Verification:
- [x] Both chains agree: `bun run check:schema-parity && bash scripts/check-migration-conflicts.sh && bun run check:no-new-triggers`
- [x] Text column check passes: `bun scripts/check-text-columns.ts`
- [x] Storage contract tests pass on both engines: `bun test packages/storage-sqlite/test/contract.test.ts && bun run test:storage:postgres`
- [x] Storage boundary checks pass: `bun run check:storage-boundary && bun run check:sql-portability`
- [x] A fresh database applies the migration and the default-role trigger still works, on both engines: `bun run e2e --only trigger-rbac-default-role && bun run e2e --engine postgres --only trigger-rbac-default-role`

#### Automated QA:
- [x] The agent boots the API on a copy of an existing SQLite database (`DATABASE_PATH=<copy> DESPLEGA_TELEMETRY_ENV=test bun run start:http`), calls `GET /api/rbac/roles`, confirms that `requester` and `viewer` return the eight legacy pages in `sections`, and stops the server.

#### Manual Verification:
- [ ] None.

**Implementation Note**: Commit as `[phase 2] role sections column and custom role storage` after verification passes.

---

## Phase 3: Role API

### Overview

An operator or a grant-all user can create, edit and delete custom roles over HTTP, give any main role to a person or an invite, and read the caller's visible pages from whoami.

### Changes Required:

#### 1. Role routes
**File**: `src/http/user-roles.ts`
**Changes**: Add three routes with the `route()` factory, the guard `ensureRoleManager` and `rbac: { permission: "user.role.manage" }`.

- `POST /api/rbac/roles`. Body, strict: `name`, `description?`, `areas?` (area id to level), `sections?`. Returns 201 with the role.
- `PATCH /api/rbac/roles/{id}`. Body, strict: `description?`, `areas?`, `sections?`. The name cannot change after create, because `RBAC_DEFAULT_ROLE` and `approvers.roles` store role names.
- `DELETE /api/rbac/roles/{id}`. Returns 200 `{ success: true }`.

Rules: `areas` expands through `expandLevels`. `sections` overrides the default pages of the chosen levels (this is the page tuning). The stored verb set is exactly the expansion. No request can put a raw verb, an operator-granted verb or `grantsAll` on a custom role. 400 for an unknown area, level or page id, for a page whose area is None, and for the pages `people`, `roles` and `secrets` (grant-all only). Names are lowercase slugs. A reserved list is refused: the built-in names plus `owner`, `operator`, `editor`, `member` and `guest`. A future built-in role with a new name ships with a migration pair that renames a colliding custom role. 403 for a built-in role. 409 for a taken name, for a delete while any user holds the role, and for a delete of the configured default role. Writes run in one `transaction`. `created_by` and `updated_by` hold the acting user id, or null for the operator key.

Extend `RbacRoleSchema` and `GET /api/rbac/roles`: each role returns `verbs`, `sections`, `areas` (derived level per area, custom roles only), `primary`, `isBuiltin` and `holders` (count of live users). The response also returns the `areas` catalog (id, label, pages, levels available), so the dashboard needs no copy of the map.

#### 2. Main role rule
**File**: `src/be/rbac-roles.ts`
**Changes**: Replace the name check on `PRIMARY_ROLE_NAMES` with a data rule: a main role is `admin`, `requester`, `viewer` or any role with `isBuiltin = false`. `setUserRoles` still requires exactly one main role. Extras are the built-in non-main roles. The last-admin guard and the operator-granted check stay.

#### 3. Invites
**File**: `src/http/users.ts` (`INVITE_ROLES`, `:607`, and the invite handler `:1397-1426`)
**Changes**: Accept any main role name, checked against the roles table. Keep the field name `role`.

#### 4. whoami and the users list
**File**: `src/http/users.ts` (`:236-244`, `:1071-1096`)
**Changes**: Add `grants.sections` to the schema and to every branch: the full list for grant-all, the operator branch and RBAC off, and the union otherwise. The field is always present for a user without grant-all, so the dashboard can tell an old API from an empty list. Add `roles` (names) to each user in `GET /api/users`, read in one batched query.

#### 5. Scenarios and docs
**File**: `scripts/e2e/scenarios/rbac-role-management.ts` (new), `scripts/e2e/scenarios/platform-users.ts` (scenario `platform-users-access`), `scripts/e2e/scenarios/invites.ts`, `scripts/e2e/coverage-manifest.json`, `openapi.json`
**Changes**: Cover create, duplicate, built-in and reserved name, unknown area and page, a page of an area at None, a body with `verbs` or `grantsAll` (400), a rename attempt (400), levels expansion, page tuning, patch, built-in read-only, delete while held, delete, a user token without grant-all, an agent, no auth, a custom role as the only role of a user, an invite with a custom role, whoami sections for a viewer, a custom role and an admin, whoami sections for a user with a custom main role plus an extra role whose pages overlap (the union, no duplicates; this is the only proof of `getUserSections` from Phase 2, on both engines), a role whose only holder was deleted (delete succeeds), and MCP tool admission on `/mcp-user` for a user token with a custom role (one allowed tool, one refused). Switch `rbac-area-levels` from the storage helper to the API. Run `bun run docs:openapi`.

### Success Criteria:

#### Automated Verification:
- [x] The scenarios pass on SQLite: `bun run e2e --only rbac-role-management` and `bun run e2e --only platform-users-access`
- [x] The scenarios pass on Postgres: `bun run e2e --engine postgres --only rbac-role-management`
- [x] The strict contract passes: `bun run e2e --strict`
- [x] Route checks pass: `bun run check:rbac-coverage && bun run check:openapi-response-coverage`
- [x] The spec is fresh: `bun run docs:openapi && git diff --exit-code openapi.json docs-site/content/docs/api-reference`
- [x] Promise checks pass: `bun scripts/check-floating-promises.ts && bun scripts/check-promise-sinks.ts`
- [x] Type check and lint pass: `bun run tsc:check:tsc && bun run lint`

#### Automated QA:
- [x] The agent runs the "Role API" block of the Manual E2E section against a local API and attaches the responses.

#### Manual Verification:
- [x] Taras reads the request and response shapes in the regenerated API reference.

**Implementation Note**: Pause for manual confirmation. Commit as `[phase 3] role CRUD API, main role rule, whoami sections`.

---

## Phase 4: Default role for new users

### Overview

An operator sets which role a new user gets outside invites. The setting is a global config key. A swarm with no grant-all user always gives admin to the next user, so nobody can lock the swarm.

### Changes Required:

#### 1. Config key
**File**: `src/be/swarm-config-guard.ts`, `apps/ui/src/lib/configuration-catalog.ts`, `docs-site/content/docs/(documentation)/ui/configuration.mdx`
**Changes**: Add `RBAC_DEFAULT_ROLE` (a role name, default `admin`). Sync shape validator in `VALIDATED_KEYS`. Add it to `HUMAN_ONLY_CONFIG_KEYS`, so no agent and no holder of the shared key can change it. A write therefore needs a user token or a dashboard user session with grant-all. The operator key alone gets 403. `PUT /api/config` checks that the role exists and is a main role. Catalog entry in the Security group, kind `string`, not restart-required. The stored value wins, then the deployment env value, then admin (Taras, 2026-11-29, after the Phase 4 review: the original plan ignored the env value, and the dashboard then showed a wrong source).

#### 2. Apply at user creation
**File**: `src/be/db.ts` (`createUser`, `:9339`), `src/be/users.ts` (`findOrCreateUserByEmail`, `:364`), `src/be/rbac-roles.ts`
**Changes**: One helper, `applyDefaultRole(tx, userId)`, called in the same transaction as the insert. It reads the config row from the database, with the deployment env value as the fallback. When the configured role is not admin, exists, is a main role, and at least one other active grant-all user exists, it replaces the trigger's admin row with the configured role. The main-role check runs here too, because the onboarding config writer (`src/be/onboarding.ts:767`) and approval config answers write config without the `PUT /api/config` check. In every other case the user keeps admin. The trigger stays untouched. The boot heal for users with no role uses the same helper. Confirm during implementation that both call sites run inside a transaction, and wrap them when they do not.

#### 3. Scenarios
**File**: `scripts/e2e/scenarios/rbac-default-role.ts` (new), `scripts/e2e/scenarios/trigger-rbac-default-role.ts`
**Changes**: Unset key gives admin. `viewer` gives viewer to the second user. A custom role works. An unknown role name and an extra role such as `auditor` are refused by `PUT /api/config`. A stored `auditor` value (written straight to storage by the scenario) still gives admin. The role that is the default cannot be deleted (409). The first user of a fresh swarm is admin with any setting. An agent and the operator key cannot set the key. A grant-all user token can.

### Success Criteria:

#### Automated Verification:
- [x] The scenarios pass on both engines: `bun run e2e --only rbac-default-role` and `bun run e2e --engine postgres --only rbac-default-role`
- [x] The trigger scenario still passes: `bun run e2e --only trigger-rbac-default-role`
- [x] The strict contract passes: `bun run e2e --strict`
- [x] Dashboard build passes with the new catalog entry: `cd apps/ui && bun install --frozen-lockfile && bun run lint && bunx tsc -b`
- [x] Docs index is fresh if frontmatter changed: `bun run build:docs-index`

#### Automated QA:
- [x] The agent runs the "Default role" block of the Manual E2E section and attaches the responses.

#### Manual Verification:
- [ ] None.

**Implementation Note**: Commit as `[phase 4] configurable default role`. Then open PR 1 (Risk high, RBAC). Stop for review before Phase 5.

PR 1: https://github.com/desplega-ai/agent-swarm/pull/3818 (opened 2026-11-29, rebased on main with #3802).

---

## Phase 5: Roles page

### Overview

The dashboard has `/settings/roles` (list) and `/settings/roles/:id` (editor). An admin creates a role from a preset, sets a level per area, tunes pages, saves, and deletes a role that nobody holds.

### Changes Required:

#### 1. API layer
**File**: `apps/ui/src/api/client.ts`, `apps/ui/src/api/types.ts`, `apps/ui/src/api/hooks/use-rbac-roles.ts` (new)
**Changes**: `createRbacRole`, `updateRbacRole`, `deleteRbacRole`, `fetchUserRoles`, `setUserRoles`. Each mutation invalidates `['rbac-roles']`, `['users']` and `['whoami']`.

#### 2. Pages
**File**: `apps/ui/src/pages/settings/roles-page.tsx` (new), `apps/ui/src/pages/settings/role-detail-page.tsx` (new), `apps/ui/src/app/routes.tsx`, `apps/ui/src/pages/settings/settings-layout.tsx`, `apps/ui/src/components/layout/app-sidebar.tsx`
**Changes**: Follow the runtime-pools pattern (DataGrid list, MobileList below md, DetailPageBody editor, explicit Save, AlertDialog delete). Roles sits under People in both `SETTINGS_NAV` and `footerNav`, admin-only.

Editor layout:

- Card 1: name and description.
- Card 2, "Access": one row per area from the API catalog with a SegmentedControl (None, View, Manage, and "Use" for Apps). A row with more than one page expands to page checkboxes.
- A fixed note: "Hiding a page does not block the API. The server enforces permissions."
- Built-in roles open read-only and show their raw verb list in place of the grid. Delete is absent for them.
- The name is editable only on create.
- The Roles entry, its routes and the role mutations are behind `useFeatureGate` with the API version that ships PR 1. On an older API the page does not show.
- Delete shows the holder count and the server message on 409.

Presets on "New role". They only prefill the grid. All six stay (Taras, 2026-11-30).

| Preset | Levels | Pages |
|---|---|---|
| Sessions only | Sessions & tasks: Manage | sessions |
| Requester | Sessions & tasks: Manage, Files: Manage, Pages: View | the eight legacy pages |
| Viewer | Sessions & tasks: View, Files: View, Pages: View | the eight legacy pages |
| Builder | Requester + Automations, Skills, Scripts, Memory: Manage, Apps: Manage | adds schedules, workflows, skills, scripts, memory |
| Operator | Builder + Integrations, Agents & runtime, Configuration, Usage: Manage | every page except people, roles, secrets |
| Blank | all None | none |

The gate constant for the Roles page, its mutations and the Phase 6 controls is `RBAC_ROLES_MIN_VERSION = "2.16.4"` (main was at 2.16.3 when PR 1 merged).

#### 3. Tests
**File**: `packages/ui-e2e/specs/roles.spec.ts` (new), `packages/ui-e2e/specs/routes.ts`, `apps/ui/src/pages/settings/settings-layout.test.tsx`
**Changes**: Spec 1 creates a role from the "Sessions only" preset, checks the POST body, reloads and checks persistence, and checks that a built-in role is read-only. Spec 2 edits an area, deletes the role, and checks the 409 message while a user holds it. Add `/settings/roles` to the route smoke.

### Phase 5 results (2026-11-30)

- Presets: the API refuses a page whose area is None. Requester, Viewer and Builder set Apps (Use), Approvals (View) and Agents & runtime (View, Agents page only). Taras: a viewer and a requester must see apps, so both presets keep Apps at Use (`app.use`).
- Layout: no stats rail (Taras). People, pages and permissions sit in the header.
- Server change: `deriveLevels` reads an area as Manage when the role holds any of its Manage verbs (Taras). With "every", a release that adds a verb showed View for every stored Manage, and the next access save dropped the verbs. Moving a verb from View to Manage needs a migration. Proof: `rbac-role-management`, control run.
- A save sends only what changed. An edit on a role that another admin changed in the same field is blocked ("Discard my changes"). Not covered: a write between the last 5 s poll and the PATCH.
- Review: two `gpt-6.2-astra` passes. Fixed: both access-restore bugs, the catalog-shape crash, the draft lost on a failed poll, keyboard access to the list, edits during a running write, the delete dialog (pending and focus), breadcrumb polling, weak spec waits. Not changed: writes stay enabled while a health poll fails (the server still decides), the invite dialog polls at the repo default of 5 s.

### Success Criteria:

#### Automated Verification:
- [x] Dashboard checks pass: `cd apps/ui && bun install --frozen-lockfile && bun run lint && bunx tsc -b`
- [x] Token check passes: `cd apps/ui && bun run check:tokens`
- [x] Dashboard unit tests pass: `bun run test:root -- apps/ui/src/pages/settings apps/ui/src/app`
- [x] The new spec passes: `bun run e2e:ui -- specs/roles.spec.ts`
- [x] The route smoke passes: `bun run e2e:ui -- --no-build --grep @smoke`

#### Automated QA:
- [x] The agent drives the page with `agent-browser` against `DESPLEGA_TELEMETRY_ENV=test bun run start:http` and `cd apps/ui && bun run dev`: creates a role from each preset, edits one, deletes one. It saves screenshots of the list and the editor at 1280x800 and 390x844, in light and dark.
- [x] The agent records the create flow with `agent-browser record start /tmp/rbac-roles-create.mp4 --cursor`.

#### Manual Verification:
- [ ] Taras checks the editor layout and the preset list in his browser.

**Implementation Note**: Pause for manual confirmation. Commit as `[phase 5] roles page`.

---

## Phase 6: Role select on People and in invites

### Overview

The person page has an "Access" control that sets the real RBAC role. The People list shows role chips. The invite dialog offers every main role. The Roles page shows and sets the default role.

### Changes Required:

#### 1. Person page and list
**File**: `apps/ui/src/pages/people/[id]/page.tsx`, `apps/ui/src/pages/people/page.tsx`
**Changes**: Add an "Access" card: a Select over the main roles, plus switches for the built-in extras. It saves on its own through `PUT /api/users/{id}/roles` and shows the server message for 409 (last admin) and 403. The list shows the role names from `GET /api/users`. The old free-text role field stays untouched until Phase 9.

#### 2. Invite dialog
**File**: `apps/ui/src/pages/people/invite-dialog.tsx`
**Changes**: Source the options from `useRbacRoles`. Use a Select when there are more than four main roles. Preselect the configured default role when it is not admin, otherwise `requester` as today.

#### 3. Default role control
**File**: `apps/ui/src/pages/settings/roles-page.tsx` (created in Phase 5)
**Changes**: A "Default for new people" Select at the top of the list. It writes `RBAC_DEFAULT_ROLE` through `PUT /api/config`. The key is human-only, so the write needs a user session. On an operator-key tab with no selected user the Select is disabled and says why. The Access card, the role chips and the invite role list are behind the same `useFeatureGate` as the Roles page.

#### 4. Tests
**File**: `packages/ui-e2e/specs/people-roles.spec.ts` (new), the existing invite spec under `packages/ui-e2e/specs/`
**Changes**: Assign a custom role on People and check `GET /api/users/{id}/roles` and the list chip. Invite with a custom role and check the invited user's roles.

### Phase 6 results (2026-11-30)

- The plan said that the invite dialog preselects `requester` "as today". Main preselects Admin. Taras: the default role, else Requester.
- API additions (Taras: yes to the first): `defaultRole: { configured, effective, source }` on `GET /api/rbac/roles`, and an optional `expected` list on `PUT /api/users/{id}/roles` (409 `roles_changed` inside the write transaction). The Access card sends `expected`, so a save never restores a role that another admin removed.
- Changing your own role away from full access asks first (Taras).
- A failed role read preselects nothing in the invite dialog.
- Older API: Access card, Access column, default control and custom invite roles are hidden, the invite dialog is as on main.
- Not covered: role edits on a person whose merge is running, a custom role deleted while the invite dialog is open, the default control with RBAC off (the server refuses the write).
- Phase 7 must change the docs sentence "the dashboard does not hide pages yet" in `team-collaboration.mdx`.

### Success Criteria:

#### Automated Verification:
- [x] Dashboard checks pass: `cd apps/ui && bun run lint && bunx tsc -b`
- [x] The specs pass: `bun run e2e:ui -- specs/people-roles.spec.ts` and the invites spec
- [x] A spec sets the default role from a user-token tab and checks the disabled state on an operator-key tab: `bun run e2e:ui -- --no-build specs/roles.spec.ts`
- [x] The full UI suite passes: `bun run e2e:ui -- --no-build`

#### Automated QA:
- [x] The agent assigns a custom role to a seeded user with `agent-browser`, invites a new person with the same role, and saves screenshots of the Access card and the invite dialog.

#### Manual Verification:
- [x] None.

**Implementation Note**: Commit as `[phase 6] role select on people and invites`. Open PR 2 with screenshots and one recording in `## Before / after`. Stop for review.

---

## Phase 7: Page visibility in the dashboard

### Overview

A user on a user-token tab sees only the pages that the role lists: in the sidebar, the Settings rail, the command palette, the mention menu and Home links. A direct URL to a hidden page goes to the first visible page.

### Changes Required:

#### 1. Hook
**File**: `apps/ui/src/lib/use-can.ts`
**Changes**: Add `canSeeWithGrants` and `useCanSee(id)`. True when the tab is an operator tab, whoami is pending, grants are missing, or the role grants all. Otherwise `sections.includes(id)`. When grants exist and `sections` is absent (older API), fall back to `LEGACY_OPEN_SECTIONS`. Relative imports only. Import the ids from `../../../../src/rbac/sections`. Add `src/rbac/sections.ts` to the `ignoreCommand` paths in `apps/ui/vercel.json`.

#### 2. Navigation surfaces
**File**: `app-sidebar.tsx`, `settings-layout.tsx`, `lib/command-palette/route-meta.ts`, `app/routes.tsx`, `components/shared/command-menu.tsx`, `components/sessions/mention-menu.tsx`
**Changes**: Add an optional `section` field beside `adminOnly` on `NavItem`, `FlyoutEntry`, `PaletteNav`, the search provider gate and `SETTINGS_NAV` (the Settings rail filters on `everyone` today, not on `adminOnly`). One predicate for all of them: an entry is visible when `canSee(section)` is true. An entry with `adminOnly` and no grant-all is visible only when the role lists its section. Give the Apps search provider the `apps` section, so the sidebar and the palette agree. Filter command palette recents with the same predicate.

#### 3. Route wrapper and landing page
**File**: `apps/ui/src/app/routes.tsx` (`admin()` wrappers, `:347-619`), `apps/ui/src/pages/settings/settings-layout.tsx` (`AdminRoute`, `:100-104`)
**Changes**: Replace `AdminRoute` with a `SectionRoute` wrapper that takes a section id. `AdminRoute` checks only `useIsAdmin`, so today it would send a user away from Configuration, Repos, Extensions, Channels, Tools, AI providers, Runtime pools, Debug and the Playground even when the role lists them. Wrap every route that has a section, including the ones that have no guard today (Schedules, Workflows, Skills, Memory, Scripts, Usage, People, Templates) and Home (exact match on `/`). A hidden section renders `<Navigate replace>` to the first visible path in sidebar order, or `/settings/appearance` when none is visible. There is no separate path-prefix guard.

The wrapper redirects only when the whoami query reports `isFetchedAfterMount`. whoami is persisted for 6 hours, so after a reload the restored grants are present at once and can be old. Until the refetch arrives the wrapper renders the page. A user who just got a new page must not bounce off it.

#### 4. Home
**File**: the Home page components that link to other pages (spend and savings tiles, checklist rows, favorites)
**Changes**: Hide a tile or row when its target section is hidden. On the Configuration page, hide the public ranking row (`public-ranking-row.tsx`) with `useCan('config.write.any')`: its GET route needs that verb.

#### 5. Tests
**File**: `packages/ui-e2e/specs/role-sections.spec.ts` (new), `packages/ui-e2e/fixtures/index.ts`, the 15 `mock.module` calls on `@/lib/use-can` (each must export the new hook, because Bun mocks leak across the process)
**Changes**: Add an `asUser(token)` fixture. The spec creates a "Sessions only" role and a user through the API, opens a context with that user's token, and asserts that only the Sessions link is in the sidebar, that `/workflows` redirects to `/sessions`, and that `/` redirects to `/sessions`. It then adds a page to the role through the API, reloads on that new page, and asserts that the user stays there and the new link shows. A second test creates one role per preset and asserts that every visible page loads with no `/api` response of status 403. A unit test covers the old-API case: grants without `sections` fall back to the legacy pages.

### Phase 7 results (2026-12-01)

- Executor Opus 5.5, reviews `gpt-6.2-astra` (Standards, Spec), one fix round.
- `section` replaces `adminOnly` on every navigation entry. `SectionRoute` replaces `AdminRoute` and also guards detail pages by their list's section. `/tasks/:id` opens with Tasks or Sessions (Sessions links to it). `/integrations/:id` follows its catalog category.
- A redirect needs a successful whoami from this page load (counted after the cache restore, per connection). A failed refetch never redirects. Until then the page renders.
- Requests the server can refuse (ranking, `db-query`, Codex accounts, pool keys) start only with fresh grants that allow them, and their cached data is not shown otherwise.
- Redirect target and brand link: the first sidebar entry that passes every gate (section, version, Comb, runtime pools), else `/settings/appearance`.
- Home keeps every tile and row for existing roles and drops only links to hidden pages. Claude's call from "no behavior change for existing users"; the plan text said to hide tiles.
- Debug stays in the Configuration area and shows a note without full access. A role without Agents loses `@agent` mentions. Codex accounts need `config.read.secrets`.
- Not run locally: the dashboard Docker image (low disk, CI builds it).

### Success Criteria:

#### Automated Verification:
- [x] Dashboard checks pass: `cd apps/ui && bun run lint && bunx tsc -b`
- [x] Dashboard unit tests pass: `bun run test:root -- apps/ui/src/lib apps/ui/src/app apps/ui/src/components/shared apps/ui/src/pages/settings`
- [x] The new spec passes three times in a row: `bun run e2e:ui -- --no-build --repeat-each=3 specs/role-sections.spec.ts`
- [x] The full UI suite passes: `bun run e2e:ui` (CI on #3850 passed 329 of 329, 79 skipped)
- [ ] The dashboard image builds: `bun run docker:build:ui && bash scripts/smoke-ui-image.sh agent-swarm-ui:latest`

#### Automated QA:
- [x] The agent opens the dashboard as an invited "Sessions only" user with `agent-browser` (user token in the connection), records the reduced sidebar and one redirect, and saves before and after screenshots of the sidebar for an admin, a requester and the custom role.
- [x] The agent opens the dashboard on an operator-key tab and confirms that every page is still visible.

#### Manual Verification:
- [ ] Taras invites a test user with a "Sessions only" role and checks what that user sees on a phone and on a desktop.

**Implementation Note**: Pause for manual confirmation. Commit as `[phase 7] per-role page visibility`. Open PR 3. Stop for review.

---

## Phase 8: Approvals on RBAC roles, Title in the API

### Overview

`approvers.roles` matches RBAC role names only. The API field for the profile text is `title`, and `role` remains a deprecated alias. An operator can list the approval configs and users that the change affects before the release.

### Changes Required:

#### 1. Approvals
**File**: `src/http/approval-requests.ts` (`isListedApprover`, `:1041`, call sites `:249` and `:614`), `apps/ui/src/lib/approval-inline.ts:45`
**Changes**: Match against the viewer's RBAC role names. Read the names once per request, not once per row. `viewerCanRespond` already exists on the slim rows (`approval-requests.ts:249`, `:520`). The dashboard uses it and drops its own role match. A responder also needs the verb `approval.respond` (`person-responder.ts:57-60`, `:87-91`). `requester` and `viewer` do not hold it, so a listed role without the verb matches nobody who can answer. The docs say so.

#### 2. Title alias
**File**: `src/types.ts` (`UserSchema`, `:1351`), `src/be/db.ts:9314`, `src/be/users.ts:97`, `src/http/users.ts` (POST and PATCH bodies, `PROFILE_FIELDS` `:1880-1886`), `src/http/requested-by.ts`, `src/tools/manage-user.ts`, `src/tools/resolve-user.ts`, `src/tools/get-task-details.ts`, `src/commands/runner.ts` (`profileSections`, `:3631-3634`)
**Changes**: Responses carry `title` and `role` with the same value. Requests accept either. Both present with different values is a 400. The worker reads `requestedBy.title ?? requestedBy.role`. Identity events keep the stored key `role` and readers accept both keys. The column keeps its name.

#### 3. Remaining authorization readers
**File**: the `sql-admin-only` extension template under `templates/extensions/`, `src/slack/enrich.ts:167`
**Changes**: The template gates on the task creator's RBAC roles (a join on `principal_roles`), not on the profile text. Fix its README. Regenerate with `bun run build:extension-catalog && bun run build:extension-schema`. Slack enrichment keeps writing the Title `member` (Taras, 2026-12-01).

#### 4. Report and optional mapping command
**File**: `src/be/rbac-roles.ts` (`runRbacCliCommand`), `src/cli.tsx`
**Changes**: One command, `agent-swarm rbac match-titles`. It prints two reports. Report 1 lists each stored `approvers.roles` value that is not an RBAC role name, or that names a role without `approval.respond`. It scans workflow nodes, `system-one-decision` nodes and pending `approval_requests` rows. Report 2 lists the users whose Title is `admin`, `editor` or `viewer` next to their RBAC role. With `--apply` it sets `viewer` for a `viewer` Title and `requester` for an `editor` Title, under the last-admin guard. `--apply` changes users only, never a workflow. Without `--apply` it changes nothing. Add a CLI scenario with `runCli`.

#### 5. Scenarios and docs
**File**: `scripts/e2e/scenarios/workflow-approvals.ts`, `scripts/e2e/scenarios/slack-approval-buttons.ts`, `scripts/e2e/scenarios/platform-users.ts`, `MCP.md`, `runbooks/workflows.md:259`, `docs-site/content/docs/(documentation)/features/team-collaboration.mdx`, `personalization.mdx`, `harness-providers.mdx:890`
**Changes**: Approver matched by an RBAC role name. A Title that equals a listed value no longer matches. `title` and `role` round trip on the user routes and on `manage-user`. The poll `requestedBy` payload carries both. Docs describe `title`, mark `role` as deprecated, and state that `approvers.roles` means RBAC roles.

### Phase 8 results (2026-11-30)

- PR #3843. Executor Codex `gpt-6.2-sol`, reviews `gpt-6.2-astra` (Standards, Spec) and desplega-bot.
- Votes re-read the active user, `approval.respond` and the role names inside the vote transaction. Empty or absent `approvers.roles` keeps main's behavior.
- `rbac match-titles`: one transaction for `--apply`, full main-role set compared, extras kept, skips printed (last admin, merge source), dynamic `{{...}}` role names reported as unchecked, runs on a database without migration 399 (dry run).
- Slack enrichment keeps writing the Title `member` (Taras, 2026-12-01): the dreaming memtax script skips users with an empty Title as placeholders. The Title grants nothing.
- Production report (read-only SQL over `ssh swarm`, Taras's choice instead of a database copy, 2026-11-30): 0 pending approvals; 27 approval nodes, one lists roles (`lead`, workflow `system-one-decision-demo`, disabled); two people with the Title `admin` (no change); two RBAC admins with the Title `editor` or `viewer`, which `--apply` would demote. Recommendation: do not run `--apply` on production.

### Success Criteria:

#### Automated Verification:
- [x] The changed scenarios pass: `bun run e2e --only workflow-approvals`, `bun run e2e --only slack-approval-buttons`, `bun run e2e --only platform-users-lifecycle`
- [x] The strict contract passes, including the new CLI commands: `bun run e2e --strict`
- [x] CLI help lists the command: `bun run src/cli.tsx rbac --help`
- [x] The spec and generated files are fresh: `bun run docs:openapi && bun run build:extension-catalog && bun run build:extension-schema && git diff --exit-code`
- [x] MCP tool checks pass: `bun scripts/check-sdk-tool-registration.ts && bun run build:script-types && git diff --exit-code src/scripts-runtime/types`
- [x] Type check and lint pass: `bun run tsc:check:tsc && bun run lint`

#### Automated QA:
- [x] The agent runs `bun run src/cli.tsx rbac match-titles` against a copy of the production database (recipe in memory note `project_prod_copy_rehearsal`) and attaches the two reports. Nothing is applied. Replaced by Taras's choice: the same two reports as read-only SQL on production (Phase 8 results).

#### Manual Verification:
- [ ] Taras reads the approvers report and decides whether any workflow needs an edit before the release.

**Implementation Note**: Pause for manual confirmation. Commit as `[phase 8] approvals on rbac roles, title alias`.

---

## Phase 9: Title in the dashboard, isAdminLike removed

### Overview

The People page shows a plain "Title" text field with a note that it grants nothing. No dashboard control reads the profile text for a permission decision.

### Changes Required:

#### 1. People page
**File**: `apps/ui/src/pages/people/[id]/page.tsx` (`ROLE_PRESETS` `:50-54`, RoleSelect `:198`, `:379`), `apps/ui/src/pages/people/page.tsx`, `apps/ui/src/api/types.ts`
**Changes**: Replace the RoleSelect with a text input labelled "Title". Helper text: "Shown to agents in task prompts. It grants nothing." Remove the presets. The list column and the search haystack use the title. Other readers of the field to move to `title`: `apps/ui/src/pages/connect/page.tsx:412,490`, `apps/ui/src/pages/tasks/page.tsx:375`, `apps/ui/src/pages/people/[id]/page.tsx:719`. The dashboard reads `title ?? role` and keeps writing `role` until `useFeatureGate` reports an API that accepts `title`: an older API drops the unknown field and answers 400.

#### 2. isAdminLike call sites, then the Slack default
**File**: `apps/ui/src/lib/user-role.ts` (delete), and its six callers
**Changes**:

| File | Replacement |
|---|---|
| `components/shared/organization-name-dialog.tsx:132` | delete the call, `useCan('config.write.any')` at `:112` already gates |
| `components/configuration/used-by-consent-row.tsx:78` | `useCan('config.write.any')` |
| `components/feedback/feedback-dialog.tsx:514` | `useCan('config.write.any')` |
| `components/dashboard/fleet-benchmark-card.tsx:71` | `useCan('config.write.any')` |
| `components/dashboard/dashboard-nudges.tsx:62` | `useCan('config.write.any')` |
| `lib/feedback-popup.ts:114` | take a boolean from the caller |

Slack enrichment keeps writing the Title `member` (Taras, 2026-12-01): the dreaming memtax script skips users with an empty Title as placeholders. The Title grants nothing.

On an operator-key tab these controls now show for every picked user. That matches every other grant check in the dashboard.

#### 3. Tests
**File**: `apps/ui/src/lib/feedback-popup.test.tsx`, `packages/ui-e2e/specs/organization-name.spec.ts:174-186`
**Changes**: The Playwright spec uses a user-token tab with a role that lacks grant-all.

### Phase 9 results (2026-12-01)

- Executor Opus 5.5, review `gpt-6.2-astra` (Standards and Spec), one fix round.
- The person page edits a free-text Title ("Shown to agents in task prompts. It grants nothing."). Readers use `title ?? role`. The page writes `title` only when the API reports 2.16.5 or later (dev mode does not count), else `role`. An empty string clears it.
- `isAdminLike` and `lib/user-role.ts` are gone. The six controls use `config.write.any`. The feedback popup and the organization-name dialog wait for fresh grants from this page load.
- Inline approvals no longer match the Title: without `viewerCanRespond` (API before 2.16.5) a request that lists roles shows the Review link only.
- Slack enrichment keeps writing `member` (Taras): the dreaming memtax script skips users with an empty Title as placeholders.
- desplega-bot review on PR 4: the popup and the dialog also need grants in the answer (`useCanPrompt`), so an API before 2.7.1 (no grants) shows neither. Clearing a Title of only spaces is an edit. Before API 2.16.5 the Title helper says that approvals can still match it.

### Success Criteria:

#### Automated Verification:
- [x] No reader remains, the comment at `components/identity/identity-form.tsx:294` included: `! grep -rn "isAdminLike" apps/ui/src`
- [x] Dashboard checks pass: `cd apps/ui && bun run lint && bunx tsc -b`
- [x] Dashboard unit tests pass: `bun run test:root -- apps/ui/src/lib apps/ui/src/components` (with `--parallel=4`: 3514 pass; the serial form fails the same way on main, Happy DOM registers twice)
- [x] The full UI suite passes: `bun run e2e:ui` (CI on PR 4: 330 passed, 0 failed. The last local run: 328 passed, and 2 session specs failed and then passed 3 times alone)

#### Automated QA:
- [x] The agent edits a Title on the person page with `agent-browser`, confirms that `GET /api/users/{id}` returns the same value in `title` and `role`, and saves a before and after screenshot of the person page.

#### Manual Verification:
- [ ] None.

**Implementation Note**: Commit as `[phase 9] title in the dashboard`. Open PR 4. Stop for review.

---

## Manual E2E

Boot once, from the worktree root:

```bash
rm -f /tmp/rbac-roles.sqlite
DATABASE_PATH=/tmp/rbac-roles.sqlite AGENT_SWARM_API_KEY=123123 DESPLEGA_TELEMETRY_ENV=test bun run start:http &
API=http://localhost:3013; OP="Authorization: Bearer 123123"
```

**Role API (Phase 3)**

```bash
# catalog: built-in roles with sections, areas and holders
curl -s "$API/api/rbac/roles" -H "$OP" | jq '.roles[] | {name, isBuiltin, primary, sections, areas}'

# create a role from levels, with page tuning
ROLE=$(curl -s -X POST "$API/api/rbac/roles" -H "$OP" -H 'content-type: application/json' \
  -d '{"name":"sessions-only","areas":{"sessions-tasks":"manage"},"sections":["sessions"]}' | jq -r .id)

# built-in roles are read-only: expect 403
curl -s -o /dev/null -w '%{http_code}\n' -X PATCH "$API/api/rbac/roles/rbac-role-viewer" -H "$OP" \
  -H 'content-type: application/json' -d '{"description":"x"}'

# a person with only the custom role
# a second admin first: the last-admin guard refuses to demote the only admin
curl -s -X POST "$API/api/users" -H "$OP" -H 'content-type: application/json' \
  -d '{"name":"Second Admin","email":"second-admin@example.com"}' | jq -r .user.id
USER_ID=$(curl -s -X POST "$API/api/users" -H "$OP" -H 'content-type: application/json' \
  -d '{"name":"Role Test","email":"role-test@example.com"}' | jq -r .user.id)
curl -s -X PUT "$API/api/users/$USER_ID/roles" -H "$OP" -H 'content-type: application/json' \
  -d '{"roles":["sessions-only"]}' | jq .

# that person's token sees one page
TOKEN=<mint a user token for $USER_ID, as the platform-users-access scenario in scripts/e2e/scenarios/platform-users.ts does>
curl -s "$API/api/whoami" -H "Authorization: Bearer $TOKEN" | jq '.grants | {grantsAll, sections, roles}'
# expect: grantsAll false, sections ["sessions"]

# delete while held: expect 409
curl -s -o /dev/null -w '%{http_code}\n' -X DELETE "$API/api/rbac/roles/$ROLE" -H "$OP"
```

**Default role (Phase 4)**

```bash
# the key is human-only: the operator key gets 403, a grant-all user token works
ADMIN_TOKEN=<mint a user token for an admin user, as the platform-users-access scenario does>
curl -s -X PUT "$API/api/config" -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"scope":"global","key":"RBAC_DEFAULT_ROLE","value":"viewer"}' | jq .
NEW=$(curl -s -X POST "$API/api/users" -H "$OP" -H 'content-type: application/json' \
  -d '{"name":"Default Test","email":"default-test@example.com"}' | jq -r .user.id)
curl -s "$API/api/users/$NEW/roles" -H "$OP" | jq '[.roles[].name]'   # expect ["viewer"]
```

**Dashboard (Phases 5 to 7)**

```bash
cd apps/ui && bun run dev   # port 5274
agent-browser skills get core
AGENT_BROWSER_SESSION=rbac-roles agent-browser open http://localhost:5274/settings/roles
AGENT_BROWSER_SESSION=rbac-roles agent-browser snapshot
# create a role from the "Sessions only" preset, assign it on /people/<id>, then
# open a second session with the user's token in the connection and check the sidebar
AGENT_BROWSER_SESSION=rbac-roles agent-browser screenshot /tmp/rbac-roles-sidebar.png
AGENT_BROWSER_SESSION=rbac-roles agent-browser close
```

**Approvals and Title (Phases 8 to 9)**

```bash
bun run src/cli.tsx rbac match-titles          # two reports, dry run, changes nothing
curl -s -X PATCH "$API/api/users/$USER_ID" -H "$OP" -H 'content-type: application/json' \
  -d '{"title":"Support lead"}' | jq '{title, role}'   # expect both "Support lead"
```

**Postgres**

```bash
E2E_POSTGRES_URL=<disposable PostgreSQL 18 with pgvector> \
  bun run e2e --engine postgres --only rbac-role-management
```

**Cleanup**

```bash
kill %1; rm -f /tmp/rbac-roles.sqlite /tmp/rbac-roles-*.png /tmp/rbac-roles-*.mp4
```

---

## Appendix

- **Risks to watch**
  - Approvals: after Phase 8, `approvers.roles: ["admin"]` matches every user who holds RBAC admin. That is nearly everyone while admin is the default. A free-text value such as `founder` stops matching. Taras accepted both. The report in Phase 8 lists the affected configs.
  - Some Manage verbs may not work for a user. Phase 1 proves each area and removes what fails. The grid can end with fewer Manage options than the table shows.
  - Page hiding needs a user-token tab. On an operator-key tab every page shows.
  - A role edit reaches other users after their next whoami fetch (60 seconds stale time, or a reload).
  - The agent-fs role only goes up (`src/be/agent-fs-user-keys.ts:47,70`). A user whose Files area is None keeps agent-fs viewer access.
  - A dashboard that is newer than the API hides the new pages through the version gate. A dashboard that is older than the API ignores `grants.sections` and keeps today's admin-only hiding.
  - `match-titles --apply` can demote people. It is manual, it prints the change list first, and the last-admin guard applies.
- **Follow-up plans**
  - Originator-aware `can()`, so the requester's role limits the agent (DES-717 Phase 6).
  - Owner or team scoping for connections, apps, pages and memory (`thoughts/taras/brainstorms/2026-10-10-team-scoped-privacy.md`).
  - Read verbs on GET routes, if a customer needs real restriction.
  - Custom extra roles with raw verbs, so an integration role such as `obs-lite-integration` is created by an operator and not in code.
  - Physical rename of the `users.role` column and removal of the `role` alias.
  - The `resolveSecrets` read on `GET /api/agents/{id}/mcp-servers` (found in the review of PR #3394).
- **Derail notes**
  - `packages/ui-e2e/README.md` is stale (shard count, retries). Trust `playwright.config.ts` and `LOCAL_TESTING.md`.
  - The boot heal comment in `src/be/rbac-roles.ts` says to remove the heal at GA. This plan keeps it and points it at the configured default.
  - User merge (`src/be/user-merge-jobs.ts`) was not traced for `principal_roles` rows.
- **References**
  - Research: `thoughts/taras/research/2026-11-29-rbac-role-management-research.json` (six topics, each with a verifier pass)
  - Stale spine plan: `thoughts/taras/plans/2026-07-30-des-717-rbac-spine-replan.md`
  - Issue #2363

## Review Errata

_Reviewed: 2026-11-29 by an independent Opus reviewer against origin/main. Findings applied by Claude with Taras's approval._

### Applied
- [x] Critical: the default-role key is human-only, so the operator key cannot write it. Phase 4, Phase 6 and the Manual E2E now use a user session.
- [x] Critical: migration ordinal 395 was taken. Phase 2 uses 399 and re-checks before the push.
- [x] Critical: operator-only permissions could reach a custom role or the default role. Custom roles now hold levels only, and the default role is checked as a main role at apply time.
- [x] Critical: `AdminRoute` would bounce users from pages that their role lists. Phase 7 replaces it with a `SectionRoute` wrapper and drops the separate guard.
- [x] Critical: a persisted whoami could bounce a user right after a role change. The wrapper redirects only after a fresh whoami.
- [x] Critical: the dashboard deploys before the API. New pages, controls and the `title` write are behind `useFeatureGate`.
- [x] Important: raw verbs, `otherVerbs` and the "Custom" state are out of this version (Taras).
- [x] Important: role names cannot change after create, a reserved name list exists, and the holder count ignores deleted and merged users.
- [x] Important: a page of an area at None, and the pages `people`, `roles` and `secrets`, are refused in `sections`. The ranking row hides without `config.write.any`.
- [x] Important: approvers also need `approval.respond`. The report flags roles without it and scans three stores. `viewerCanRespond` already exists.
- [x] Important: one CLI command in place of two. Phase 8 and Phase 9 file lists corrected.
- [x] Important: 15 `mock.module` calls on `use-can`, not four.
- [x] Minor: seven `skill.*` verbs, the `.text-columns.json` class, the invite dialog path, the Settings rail filter, exact match for Home, runnable storage test commands, the Phase 9 grep.

### Not applied
- [ ] The Requester and Viewer presets stay for Taras to decide (note in Phase 5).

### Not checked by the reviewer
- The area map against all verbs, and which verbs a handler still denies to users. Phase 1 proves both with a scenario.
- TanStack restore timing at runtime. The Phase 7 spec "reload on the new page" covers it.

---
date: 2026-11-29
author: picateclas
requested_by: taras
topic: "Dashboard UI for model profiles and model groups"
tags: [plan, ui, models, model-profiles, model-groups, schedules, tasks]
status: draft
autonomy: autopilot
---

# Models settings UI (profiles and groups) Implementation Plan

## Overview

Give operators a dashboard page to manage model profiles and model groups, and let the task-create and schedule forms pick a profile or a group instead of a raw tier or model.

- **Motivation**: profiles and groups are editable only through REST (`/api/model-profiles`, `/api/model-groups`, groups CRUD from [#2850](https://github.com/desplega-ai/agent-swarm/pull/2850)). The dashboard has a read-only profile picker in agent settings, a tier select plus a raw model picker on schedules, and a tier select on task create. Nothing in `apps/ui` calls `/api/model-groups`.
- **Related**: `runbooks/model-tiers.md` (sections "Model profiles" and "Model groups"), [#3784](https://github.com/desplega-ai/agent-swarm/pull/3784) (boot refresh moves only untouched tier seeds), [#3396](https://github.com/desplega-ai/agent-swarm/pull/3396) (group resolution at send-task, schedules, workflows and claim).

## Current State Analysis

### API

- **Profiles** (`src/http/model-profiles.ts`): `GET` list (`?harness=`) and `GET /{name}` are open. `POST`, `PATCH /{name}` and `DELETE /{name}` need `models.profiles.write`, which is operator-only (`src/rbac/legacy-policy.ts:336`). Name and harness are fixed after create. Validation: model in the catalog and on the harness unless `allowCustomModel` (`:191-196`), effort in `supportedReasoningLevels` (`:200-206`), credential allowlist vars (`:148-181`), fallbacks same-harness and acyclic (`src/be/db/model-profiles.ts:292-330`). Delete is a 409 for a `tier:` seed (`:355-362`) and while any agent default, open task, schedule, fallback list or group references it (`:363-391`); the 409 message names the references.
- **Groups** (`src/http/model-groups.ts`): `GET` list and `GET /{name}`, `POST` (`name`, `description`, `members` 1-20), `PATCH /{name}` (description only), `PUT /{name}/members` (whole ordered list, one transaction), `DELETE /{name}` (409 for a `tier:` seed or while a task or schedule holds it). Writes need `models.groups.write` (lead, operator or user, `legacy-policy.ts:337`). Groups and profiles share one name space (409 `name-taken`).
- **Shapes** (`src/types.ts:557-595`): `ModelProfile` = `id, name, harness, model, effort, allowCustomModel, description, seededFrom, credentials, fallbacks, createdAt, lastUpdatedAt`. `ModelGroup` = `id, name, description, seededFrom, members: string[], createdAt, lastUpdatedAt`.
- **Seed markers**: only `seededFrom` (`tier:<tier>`, `agent-config` from migration 220, or null). No edited flag, no hash, no stored default.
- **Boot refresh** (`src/be/seed-model-profiles.ts:115-148`): `reconcileSeededModelProfiles` infers "untouched" from column values: `seededFrom = tier:<tier>`, model in `RETIRED_TIER_SEEDS`, `effort` null, no fallbacks, no credential allowlist, `allowCustomModel = 1`, and the exact seed description. The target model is the global `MODEL_TIER_<H>_<T>` row, else `DEFAULT_MODEL_TIER_MAP` (`seedModel`, `:69-79`). Group seeds (`src/be/seed-model-groups.ts:51-76`) are insert-if-missing and never refreshed.
- **Tasks and schedules** already accept `profile` and `modelGroup`, exclusive with `model` and `modelTier` (`src/http/tasks.ts:400-416`, `src/http/schedules.ts:53-82,118-149`). A schedule update that sets one clears the others (`scheduleProfileUpdate`, `src/be/db/model-profiles.ts:455-524`).
- **Profile check**: `GET /api/agents/{id}/profile-check?profile=` (`src/http/agents.ts:1661-1675`).
- **Dashboard auth**: the client sends the operator API key as a Bearer (`apps/ui/src/api/client.ts:518`), so the operator-only profile writes work from the dashboard today. `kind: "user"` auth exists only on the MCP user path (`src/http/mcp-user.ts:59`).

### UI

- **Settings**: routes in `apps/ui/src/app/routes.tsx:474-629` (`admin(...)` + `nav({...})` handle), rail in `apps/ui/src/pages/settings/settings-layout.tsx:57-86`, flyout in `apps/ui/src/components/layout/app-sidebar.tsx:218-245`, order pinned by `settings-layout.test.tsx:79-95`.
- **CRUD pattern to copy**: `apps/ui/src/pages/settings/runtime-controllers-page.tsx` (tri-state `editing`, create/edit dialog, `DataGrid` with `domLayout="autoHeight"` plus `MobileList`, `AlertDialog` delete, sonner toasts) with hooks in `apps/ui/src/api/hooks/use-runtime-pools.ts`.
- **Profiles client**: `fetchModelProfiles` and `fetchModelProfileCheck` only (`client.ts:583-598`), `useModelProfiles` / `useModelProfileCheck` (`api/hooks/use-model-profiles.ts`), type `ModelProfile` (`api/types.ts:54-70`). No write calls.
- **Name clash**: `ModelGroup` already names the picker's provider sections (`lib/agent-runtime-models.ts:78`, `model-combobox.tsx:91`). The API entity needs another type name.
- **Agent settings**: `components/shared/agent-runtime-settings.tsx:625-650` picks a profile by name (Radix `Select`), runs the profile check (`:242-252`) and sends `{ profile }`.
- **Task create**: `pages/tasks/create-task-dialog.tsx:264-282` has a "Model tier" select and `TaskEffortField`; `api.createTask` has no `profile` or `modelGroup` (`client.ts:839-841`). Retry copies `model`, `modelTier`, `effort` only (`lib/task-retry.ts:43-45`).
- **Schedules**: create in `components/schedules/schedule-dialog.tsx` ("Model Tier" select `:204-222`, raw `ModelCombobox` `:264-275`, body `:347-348`); edit in `pages/schedules/[id]/page.tsx:694-930` (sends `model || null`, `modelTier || null`, `:766-767`). UI types have no `profile` or `modelGroup` (`api/types.ts:1727-1728`, `use-schedules.ts:54-55`).
- **Model options client-side**: `modelGroupsForHarness` (`lib/agent-runtime-models.ts:616`), `effortLevelsFor` (`:202`), `LOCAL_HARNESSES`, `HARNESS_LABEL`, catalog from `useModelsCatalog`. Routes that render pickers wait for the snapshot via `withModelsSnapshot` (`routes.tsx:60-70`).
- **Drag and drop**: `@dnd-kit/core` + `@dnd-kit/sortable` are dependencies (`apps/ui/package.json:20-22`), used by `components/kibo-ui/kanban/index.tsx`.
- **Tests**: `bun:test` co-located (apps/ui is on `scripts/unit-test-allowlist.txt`), Playwright in `packages/ui-e2e` (pattern: `specs/runtime-pools.spec.ts`; route list `specs/routes.ts`).

## Desired End State

- `/settings/models` has two tabs. **Profiles** lists every profile with harness, model, effort, fallbacks and a seed badge (`Default`, `Default, refresh pending`, `Edited`, `Migrated`, or none for custom). Operators create, edit, delete and reset a seed to its default. **Groups** lists groups with their ordered member chips and a seed badge (`Default`, `Differs from default`); operators create, edit the description, reorder members by drag, add and remove members, delete, and reset a seed.
- The seed badge on a profile uses the same predicate as the boot refresh, so `Edited` means "the next boot will not touch this row".
- Task create and both schedule dialogs show one "Model" picker with sections Groups and Profiles (and the raw model on schedules), sending `modelGroup` or `profile`. A legacy `modelTier` on an existing schedule still shows and is kept until the user changes it.
- Verified by: a black-box e2e scenario for the new response fields, unit tests for the badge and the picker mapping, and a Playwright spec that walks the page and both pickers.

## What We're NOT Doing

- No usage endpoint ("used by 3 schedules"). Delete shows the server's 409 message, which already names the references. Follow-up if operators ask.
- No profile or group write MCP tools. Agents keep REST.
- No rename, no harness change, no optimistic concurrency (`If-Match`). Last write wins, as on every other settings page.
- No credential allowlist editor. The profile dialog shows the allowlist read-only and PATCH omits it, so it survives an edit.
- No group refresh at boot. Seeded groups stay insert-only; the UI only reports a difference and offers reset.
- No ranking of agents by group member order.
- No change to the agent settings profile picker beyond a "Manage profiles" link.

## Implementation Approach

- One small API change first: a computed `seed` object on profile and group responses. No migration, no new route.
- Reset is a client action: PATCH (and PUT members) with `seed.defaults`. A value-based badge flips back to `Default` after that write, so no reset endpoint is needed.
- The page reuses the runtime-controllers CRUD pattern and the existing model and effort helpers. The only new shared component is a sortable list, used by group members and profile fallbacks.
- The pickers get one shared `ModelChoicePicker` whose value maps to exactly one of `modelGroup`, `profile`, `model`, `modelTier`.
- Four PRs, in order: API (phase 1), page with profiles (phase 2), groups tab (phase 3), pickers (phase 4). Phases 2-4 depend on phase 1 only for the badge; phase 4 does not need phases 2-3.

## Quick Verification Reference

- `bun run check:local`
- `bun run tsc:check:tsc`
- `bun run test:root -- src/tests/model-profiles-api.test.ts src/tests/model-groups-api.test.ts`
- `bun run e2e --only upgrade-seeded-model-profiles`
- `bun run e2e:ui -- specs/models-settings.spec.ts`
- `cd apps/ui && bun run check:tokens`

---

## Phase 1: Seed status on profile and group responses

### Overview

`GET /api/model-profiles[/{name}]` and `GET /api/model-groups[/{name}]` return a `seed` object that says whether a seeded row still holds its default, and what that default is.

### Changes Required:

#### 1. Shared seed predicate
**File**: `src/be/seed-model-profiles.ts`
**Changes**: Extract `tierSeedDefaults(harness, tier, globalTierRows)` (model from the global tier row else the map, `effort: null`, `allowCustomModel: true`, seed description, no fallbacks, no credentials) and `profileSeedState(row, defaults, retired)` returning `"default"` (all columns equal the defaults), `"refresh-pending"` (every column but the model equals the defaults and the model is in `RETIRED_TIER_SEEDS`) or `"edited"`. `reconcileSeededModelProfiles` moves exactly the rows whose state is `refresh-pending`, so the badge and the boot refresh cannot disagree. Read the global `MODEL_TIER_*` rows once per call, not once per profile.

#### 2. Group seed defaults
**File**: `src/be/seed-model-groups.ts`
**Changes**: Extract `tierGroupDefaults(tier, existingProfileNames)` (description from `TIER_DESCRIPTIONS`, members in `seedHarnessOrder()` filtered to existing profiles) and reuse it in `seedModelGroups`. State is `"default"` when description and member order match, else `"edited"`. The UI labels `edited` on a group "Differs from default", because a group also differs when a new harness seed appeared after the group was seeded.

#### 3. Response schema and mapping
**File**: `src/types.ts`, `src/be/db/model-profiles.ts`, `src/be/db/model-groups.ts`, `src/http/model-profiles.ts`, `src/http/model-groups.ts`
**Changes**: Add optional `seed` to `ModelProfileSchema` and `ModelGroupSchema`:
`{ source: "tier" | "agent-config", tier?: ModelTier, state?: "default" | "refresh-pending" | "edited", defaults?: {...} }`, null for a custom row. `agent-config` rows carry only `source`. Compute it in the list and get read paths (the MCP `list-model-profiles` gains it for free). Regenerate `openapi.json` and the api-reference docs.

#### 4. Docs
**File**: `runbooks/model-tiers.md`
**Changes**: One bullet per section: the `seed` field, and that reset is a PATCH with `seed.defaults`.

### Success Criteria:

#### Automated Verification:
- [ ] Existing unit tests extended (edit, not new files): `bun run test:root -- src/tests/model-profiles-api.test.ts src/tests/model-groups-api.test.ts` covers `default`, `refresh-pending`, `edited`, `agent-config` and custom rows
- [ ] Seed refresh tests still pass: `bun run test:root -- src/tests/seed-model-profiles.test.ts`
- [ ] Unit test allowlist: `bun run check:unit-test-allowlist`
- [ ] Types: `bun run tsc:check:tsc`
- [ ] OpenAPI drift: `bun run docs:openapi && git diff --exit-code openapi.json`
- [ ] Response coverage: `bun run check:openapi-response-coverage`
- [ ] Local gate: `bun run check:local`

#### Automated QA:
- [ ] Black-box scenario `scripts/e2e/scenarios/upgrade-seeded-model-profiles.ts` extended: a fresh boot shows `seed.state = "default"` on `claude-smart`; a PATCH of its effort shows `edited`; a PATCH back to `seed.defaults` shows `default` again. Run `bun run e2e --only upgrade-seeded-model-profiles`
- [ ] Black-box scenario `scripts/e2e/scenarios/platformb-model-groups.ts` extended: `smart` reads `default`, a `PUT /members` reorder reads `edited`, a PUT with `seed.defaults.members` reads `default`. Run `bun run e2e --only platformb-model-groups`

#### Manual Verification:
- [ ] None

**Implementation Note**: After this phase, pause for manual confirmation. If commit-per-phase was requested, create commit after verification passes.

---

## Phase 2: Settings -> Models page with the Profiles tab

### Overview

`/settings/models` exists with a working Profiles tab: list, create, edit, delete, reset to default. The Groups tab renders a read-only list.

### Changes Required:

#### 1. Client and hooks
**File**: `apps/ui/src/api/client.ts`, `apps/ui/src/api/types.ts`, `apps/ui/src/api/hooks/use-model-profiles.ts`, new `apps/ui/src/api/hooks/use-swarm-model-groups.ts`, `apps/ui/src/api/hooks/index.ts`
**Changes**: `createModelProfile`, `updateModelProfile`, `deleteModelProfile`, `fetchSwarmModelGroups`, `fetchSwarmModelGroup`; type `ModelProfileSeed` on `ModelProfile`; type `SwarmModelGroup` (not `ModelGroup`, which the picker already uses). Mutations invalidate `["model-profiles"]` and `["model-groups"]` (a profile delete can change a group). Errors carry the HTTP status, as `runtimePoolResponse` does (`client.ts:449`).

#### 2. Route and nav
**File**: `apps/ui/src/app/routes.tsx`, `apps/ui/src/pages/settings/settings-layout.tsx`, `apps/ui/src/components/layout/app-sidebar.tsx`, `apps/ui/src/pages/settings/settings-layout.test.tsx`, `packages/ui-e2e/specs/routes.ts`
**Changes**: `settings/models`, `admin(...)`, `nav({ title: "Models", parent: "Settings", keywords: ["profile", "group", "tier", "model"] })`, wrapped in `withModelsSnapshot`. Add to the rail and the flyout next to Configuration; update the pinned order and the route smoke list.

#### 3. Page and profile dialog
**File**: new `apps/ui/src/pages/settings/models-page.tsx`, new `apps/ui/src/pages/settings/models/profile-dialog.tsx`, new `apps/ui/src/lib/model-seed-badge.ts`
**Changes**: Tabs Profiles / Groups. Profiles `DataGrid` (autoHeight, `MobileList` below `md`) with columns name, harness, model, effort, fallbacks, seed badge; harness filter. Dialog fields: name and harness (create only), model (`ModelCombobox` with `modelGroupsForHarness`, `creatable` sets `allowCustomModel`), effort (`effortLevelsFor`, cleared by `effortAfterChange`), description, fallbacks (ordered, same-harness profiles; uses the sortable list from phase 3, so phase 2 ships an add/remove list and phase 3 adds drag), credential allowlist read-only. Server 400 messages show inside the dialog. Row actions: Edit, Reset to default (tier seeds whose state is not `default`; confirm, then PATCH with `seed.defaults`), Delete (hidden for `tier:` seeds; `AlertDialog` shows the 409 text when references block it). A 403 renders the tab read-only with a note that profile writes need the operator key.

#### 4. Agent settings link
**File**: `apps/ui/src/components/shared/agent-runtime-settings.tsx`
**Changes**: A "Manage profiles" link to `/settings/models` under the profile select.

### Success Criteria:

#### Automated Verification:
- [ ] Unit tests: `bun test apps/ui/src/lib/model-seed-badge.test.ts apps/ui/src/pages/settings/models/profile-dialog.test.tsx apps/ui/src/pages/settings/settings-layout.test.tsx`
- [ ] Route registry test: `bun test apps/ui/src/app/routes.test.tsx`
- [ ] Design tokens: `cd apps/ui && bun run check:tokens`
- [ ] Types: `bun run tsc:check:tsc`
- [ ] Local gate: `bun run check:local`

#### Automated QA:
- [ ] New `packages/ui-e2e/specs/models-settings.spec.ts` (role and name selectors, cleanup in `finally`, `clean.assertClean()`): create `claude-test-x` with an effort, edit its model, delete it; edit `claude-smart` effort and see `Edited`, reset and see `Default`; try to delete a profile a schedule holds and see the 409 text. Run `bun run e2e:ui -- specs/models-settings.spec.ts`
- [ ] `agent-browser` screenshots of the Profiles tab (desktop and phone width) and the dialog, for the PR `## Before / after`, plus a recording of the create-edit-reset flow

#### Manual Verification:
- [ ] Taras reads the badge wording and the seed reset confirm copy

**Implementation Note**: After this phase, pause for manual confirmation.

---

## Phase 3: Groups tab with ordered members

### Overview

The Groups tab supports create, description edit, member add, remove and drag reorder, delete, and reset of a seeded group.

### Changes Required:

#### 1. Sortable list
**File**: new `apps/ui/src/components/shared/sortable-list.tsx`
**Changes**: A vertical `@dnd-kit/sortable` list with keyboard sensors (space to lift, arrows to move) and a remove button per row. Used for group members here and for profile fallbacks (replaces the phase 2 add/remove list).

#### 2. Group hooks
**File**: `apps/ui/src/api/client.ts`, `apps/ui/src/api/hooks/use-swarm-model-groups.ts`
**Changes**: `createSwarmModelGroup`, `updateSwarmModelGroupDescription`, `replaceSwarmModelGroupMembers`, `deleteSwarmModelGroup`. An edit sends PATCH only when the description changed and PUT only when the members changed.

#### 3. Group dialog and tab
**File**: new `apps/ui/src/pages/settings/models/group-dialog.tsx`, `apps/ui/src/pages/settings/models-page.tsx`
**Changes**: List with name, description, member chips in order (each chip shows its harness), seed badge. Dialog: name (create only), description, member list (sortable, 1-20), an add-member combobox over all profiles with a harness badge, and a note when a harness has two members ("only the first runs on that harness"). Reset to default PUTs `seed.defaults.members` and PATCHes the description. Delete hidden for `tier:` seeds; the 409 text shows when a task or schedule holds the group. A name that a profile holds shows the server's `name-taken` message.

### Success Criteria:

#### Automated Verification:
- [ ] Unit tests: `bun test apps/ui/src/components/shared/sortable-list.test.tsx apps/ui/src/pages/settings/models/group-dialog.test.tsx`
- [ ] Design tokens: `cd apps/ui && bun run check:tokens`
- [ ] Types: `bun run tsc:check:tsc`
- [ ] Local gate: `bun run check:local`

#### Automated QA:
- [ ] `packages/ui-e2e/specs/models-settings.spec.ts` gains a groups block: create a group of two profiles, reorder with the keyboard, assert via `api.get` that `members` changed order; reorder `smart`, see `Differs from default`, reset, see `Default`; create a group named like an existing profile and see the error. Run `bun run e2e:ui -- specs/models-settings.spec.ts`
- [ ] `agent-browser` screenshots of the Groups tab and dialog, plus a recording of a drag reorder

#### Manual Verification:
- [ ] Drag feel on a touch device (phone width in a real browser)

**Implementation Note**: After this phase, pause for manual confirmation.

---

## Phase 4: Profile and group choice in task create and schedules

### Overview

Task create and both schedule dialogs pick a group, a profile or (schedules only) a raw model from one "Model" picker; the body carries `modelGroup` or `profile`.

### Changes Required:

#### 1. Shared picker and mapping
**File**: new `apps/ui/src/components/shared/model-choice-picker.tsx`, new `apps/ui/src/lib/model-choice.ts`
**Changes**: Value type `ModelChoice = default | group(name) | profile(name) | model(id) | tier(tier)`. `tier` is display-only, for a legacy schedule. `modelChoiceToCreateBody(choice)` sets one field; `modelChoiceToUpdateBody(prev, next)` returns nothing when unchanged, else the chosen field plus `null` for the other three. Picker sections: Groups (tier groups first), Profiles. With an agent chosen, profiles filter to the agent's harness and groups to those with a member on it (joined against the profile list); with no agent, everything shows with a harness badge. With an agent and a profile, run `useModelProfileCheck` and block submit on `fail`, as agent settings does.

#### 2. Task create
**File**: `apps/ui/src/pages/tasks/create-task-dialog.tsx`, `apps/ui/src/pages/tasks/page.tsx`, `apps/ui/src/api/client.ts`, `apps/ui/src/lib/task-effort.ts`, `apps/ui/src/lib/task-retry.ts`, `apps/ui/src/api/types.ts`
**Changes**: Replace the "Model tier" select with the picker (the four tier groups cover today's tier choices). Add `profile` and `modelGroup` to `api.createTask`. `taskEffortOptions` takes the choice: a profile gives its harness and model; a group gives the first member on the agent's harness; no agent keeps today's guessed levels. Retry copies `profile` and `modelGroup`. Add `modelGroup` to `AgentTask` if missing.

#### 3. Schedules
**File**: `apps/ui/src/components/schedules/schedule-dialog.tsx`, `apps/ui/src/pages/schedules/[id]/page.tsx`, `apps/ui/src/api/hooks/use-schedules.ts`, `apps/ui/src/api/types.ts`
**Changes**: Replace the "Model Tier" select with the picker; keep the raw `ModelCombobox` below it as "Custom model", disabled while a group or profile is chosen and clearing them when set. Add `profile` and `modelGroup` to `ScheduledTask` and the create input. Edit uses `modelChoiceToUpdateBody`, so an untouched legacy `modelTier` stays. Show the group or profile on the schedule detail page.

### Success Criteria:

#### Automated Verification:
- [ ] Unit tests: `bun test apps/ui/src/lib/model-choice.test.ts apps/ui/src/lib/task-effort.test.ts apps/ui/src/lib/task-retry.test.ts apps/ui/src/components/shared/model-choice-picker.test.tsx`
- [ ] Mapping cases (create body has exactly one field; an unchanged legacy tier sends no model field; tier to group sends `modelGroup` plus three nulls): `bun test apps/ui/src/lib/model-choice.test.ts -t "modelChoiceTo"`
- [ ] Design tokens: `cd apps/ui && bun run check:tokens`
- [ ] Types: `bun run tsc:check:tsc`
- [ ] Local gate: `bun run check:local`

#### Automated QA:
- [ ] `packages/ui-e2e/specs/create-task.spec.ts` extended: create a task with group `smart` and one with a profile; assert the `POST /api/tasks` body via `page.waitForRequest` and the stored task via `api.get`
- [ ] New `packages/ui-e2e/specs/schedule-model-choice.spec.ts`: create a schedule with a profile, edit it to a group, assert `profile` cleared and `modelGroup` set via `api.get`; seed a schedule with `modelTier: "smart"`, edit only its name, assert `modelTier` unchanged
- [ ] `agent-browser` screenshots of both pickers, before and after

#### Manual Verification:
- [ ] None

**Implementation Note**: After this phase, pause for manual confirmation.

---

## Open questions

1. **Tier select becomes group.** Phase 4 sends `modelGroup: "smart"` where the form sent `modelTier: "smart"`. A tier task never hard-fails (it falls back to the seed, then the map); a group with no passing member hard-fails at claim. For an agent-targeted task the server rejects that at create with a 400, and pool claims skip workers with no passing member, so I rate the risk low. Recommendation: send `modelGroup`, following the tier deprecation. Alternative: keep sending `modelTier` for the four tier groups.
2. **Raw model on task create.** Task create has no raw model today. Keep it that way (recommended), or add "Custom model" as schedules have?
3. **Credential allowlist editing.** Out of scope here (read-only). Needed in v1?
4. **Usage counts.** Delete relies on the 409 text. Is a "used by" column worth a new endpoint now?
5. **Badge wording.** `Default` / `Default, refresh pending` / `Edited` / `Migrated` for profiles, `Default` / `Differs from default` for groups. OK?
6. **Nav placement.** A top-level "Models" entry in Settings, admin-only, not under `advanced`. OK?

## Appendix

- **Follow-up plans**: usage endpoint; profile and group write MCP tools; credential allowlist editor; group refresh at boot when a new harness seed appears.
- **Derail notes**:
  - Groups migration comments say `308`, the file is `314_model_groups.sql`.
  - A profile whose stored credential allowlist is unreadable reads as `credentials: null`, the same as "whole pool" (`src/be/db/model-profiles.ts:42-64`).
  - If the dashboard ever moves to `kind: "user"` session auth, profile writes 403 (operator-only). Phase 2 handles the 403 read-only, but the RBAC split between profiles (operator) and groups (user) is worth a decision then.
- **References**:
  - `runbooks/model-tiers.md`
  - `apps/ui/CLAUDE.md`, `apps/ui/docs/primitives.md`, `DESIGN.md`
  - Pattern: `apps/ui/src/pages/settings/runtime-controllers-page.tsx`, `packages/ui-e2e/specs/runtime-pools.spec.ts`

---
date: 2026-12-02
author: Claude (for Taras)
status: completed
autonomy: autopilot
topic: RBAC E2E round: fix the found bugs, add API and dashboard E2E coverage for roles and gates
research: thoughts/taras/research/2026-12-02-rbac-e2e-round/findings.md
---

# RBAC E2E round Implementation Plan

## Overview

A test round on the merged role management (#3818, #3835, #3842, #3843, #3850, #3873) found bugs in the API and the dashboard and gaps in the E2E suites. This plan fixes the confirmed and suspected bugs and adds black-box and Playwright coverage for roles and gates, so a regression fails CI.

- **Motivation**: Taras asked for a round of API and UI E2E tests on gates, roles and edge cases (2026-12-02). Five agents audited and probed main@1cf83a74a9.
- **Related**:
  - Findings: `thoughts/taras/research/2026-12-02-rbac-e2e-round/findings.md` (F, D and T ids below come from it) and the five reports next to it.
  - Hotfix #3884 (F1 to F3, out of scope here), merged 2026-12-02 as f7155c5: admin-only setup scripts, repo exec config and extensions, migration 406. Lesson: taking a verb out of an area does not remove it from stored custom roles; that needs a migration (or a read-time filter, as Phase 5 does for `debug`).
  - Previous plan: `thoughts/taras/plans/2026-11-29-rbac-role-management.md`.
  - Follow-up issues: #3879 (resource access), #3880 (identity propagation), #3881 (admin and sessions), #3882 (`can()` reads role rows), #3883 (least-privilege default).

## Current State Analysis

**Last admin (F4).** `assertNotLastAdmin` (`src/be/rbac-roles.ts:474-477`) guards merge (`src/http/users.ts:1752`). `setUserRoles` repeats the check inline (`rbac-roles.ts:530-537`). Suspension does not: `PATCH /api/users/{id}` passes `status` to `updateUser` (`users.ts:1828,1849`, `src/be/db.ts:9416-9459`), and the `manage-user` tool does the same (`src/tools/manage-user.ts:271-290`). Deletion through `manage-user` (`:356-364`, `deleteUser` at `db.ts:9469`) has no guard either. Confirmed live: suspending both admins of a throwaway stack returned 200 twice and left 0 active admins.

**Checks outside the write transaction.**
- F13: `ensureRoleManager` (`src/http/user-roles.ts:255-285`) reads the actor's grant before `setUserRoles` (`:440`) and the role create, PATCH and DELETE transactions (`:322,357,395`). Nothing re-reads it inside.
- F14: the vote recheck (`src/http/approval-requests.ts:696-723`) runs only when `currentApprovers.roles?.length` (`:704`). Approvals that list only users, or nobody, keep the pre-transaction check (`src/http/person-responder.ts:58-61`).
- F22: REST uses `isActiveUser` (`src/http/auth.ts:72-76`: active and not merged). `/mcp-user` checks only `status` (`src/http/mcp-user.ts:30-38`).

**Default role (F19, F20).** A configured default that is not eligible makes `describeDefaultRole` answer `effective: "admin"` (`rbac-roles.ts:163-171`), and `applyDefaultRole` leaves the trigger's admin role in place (`:174-184`). The env value is not validated (`:153-155`). On Postgres, `ensureDefaultRoleTrigger()` is empty (`packages/storage-postgres/src/repositories/rbac.ts:11-12`), so a dropped trigger stays dropped. SQLite recreates it.

**Inputs and reads.**
- F12: `POST /api/invites` body is a non-strict `z.object` (`users.ts:628-632`). `roles: [...]` is dropped without an error.
- D3: `authorizeRead` in `src/http/kv.ts:422-451` gates only private families, overflow and `apps`. Any person reads `user:<otherId>`. No production code reads `user:<id>` KV today.
- D4: `POST /api/approval-requests` (`approval-requests.ts:960-1027`) does not warn when listed roles lack `approval.respond`. `inspectApprovers` in `rbac-roles.ts:726-748` already computes it for the CLI. Responses in `apps.ts:1393-1399` and `scripts.ts:817` show the `warnings` pattern.
- D6: role PATCH `expected` (`user-roles.ts:134-142`, `sameAccess` at `:242-252`) compares areas and sections, not the description.

**Realtime (F15).** `src/realtime/transport.ts` authorizes an `app:<id>` subscribe once (`:354`, `authorizeAppRealtime` in `src/realtime/auth.ts:234-279`). `checkSession` (`:309-317`) re-checks the session and user status, not app access. Session shares already use a revocation topic (`transport.ts:441-466`, `sessionAccessTopic` in `auth.ts:296-298`). Role changes publish nothing. Design doc `thoughts/taras/design-docs/swarm-apps.md` I11: every app runtime surface enforces `app.use`.

**Dashboard.** Paths in this list are under `apps/ui/src/`.
- F5: the API client handles only 401 (`apps/ui/src/api/client.ts:238-247`, listeners in `apps/ui/src/api/access-rejection.ts:59-81`). whoami has a 60 s stale time and refetches on focus (`apps/ui/src/api/hooks/use-whoami.ts:29-43`).
- F6: "New improvement" shows for everyone (`components/improvements/improvement-header-button.tsx:59-72`, `improvements-sheet.tsx:26`).
- F7: `/tasks/:id` shows "Task not found" for a 403 after retries (`pages/tasks/[id]/page.tsx:658-670`). The model is `useTaskLineage` and `SessionNoAccess`.
- F8: `session-panel.tsx:256-270` and `new-session-view.tsx:90-100` check only `task.create.own`.
- F9: `pages/approval-requests/[id]/page.tsx:446-450`, `lib/json-render/approval.tsx:43-44,142-143`.
- F10: `pages/comb/page.tsx:41-56` links every person to Configuration.
- F11: `pages/settings/role-detail-page.tsx:224-252` keeps the mutation error.
- F16: `components/onboarding/onboarding-redirect.tsx:49` uses `useCan`; `first-task-invite-prompt.tsx:96` uses `useIsAdmin`.
- F17: `pages/people/[id]/access-card.tsx:95-99,163-164` waits forever when whoami fails.
- F18: `api/hooks/use-whoami.ts:20-22` keys the persisted whoami on the last 4 token characters. `lib/all-users-scope.ts` already uses `sha256Hex(apiKey).slice(0, 32)`.
- F21: `app/routes.tsx:339` guards lineage with `tasks` only, while `/tasks/:id` accepts `tasks` or `sessions` (`:330-337`).

**Settings pages (Taras, 2026-12-02).** People, Roles, Secrets and Setup are admin-only today: no permission area lists their pages (`src/rbac/permission-areas.ts:10-30`), and Setup needs `config.write.any`. Servers and Appearance are browser-local and open to everyone. The other settings pages follow their area: Configuration (configuration, ai-providers, extensions, repos, templates, debug), Integrations (playground, fetch-credentials), Agents & runtime (runtime-pools). Debug is listed under Configuration, but its SQL explorer needs a grants-all role (`apps/ui/src/pages/debug/page.tsx:186-204`), so a Configuration role sees only a note.

**Tests.**
- Black-box scenarios may not import `src/` (scripts/e2e/README.md rules 1-9). They run on SQLite and Postgres in CI. Fixtures are SQLite and get copied to Postgres (`scripts/e2e/sut.ts:408-436`).
- `openapi.json` carries no RBAC posture (`src/http/openapi.ts:77-87`). The probe's sweep (`thoughts/taras/research/2026-12-02-rbac-e2e-round/sweep/`) reads `routeRegistry`, which a scenario cannot import.
- No scenario races two admins or two `expected` writes. `rbac-role-management.ts:392-441` shows a role change on an open `/mcp-user` session. `realtime-apps-guards.ts` changes roles between sockets, never on an open one.
- New unit tests are only for allowlisted paths (`scripts/unit-test-allowlist.txt`): `src/be/migrations/`, `apps/ui/`, `packages/`. RBAC server coverage goes into `scripts/e2e/scenarios/`.
- Playwright fixtures: `asUser`, `api` (with `patch`), stubbed `/health` and `/api/whoami` (`roles.spec.ts:343-357`, `organization-name.spec.ts:217-225`), phone viewport (`role-sections.spec.ts:302`).

## Desired End State

- No path leaves the swarm without an active admin: role PUT, merge, suspension, `invited` status and deletion all answer 409 `last_admin`.
- Role writes, votes and `/mcp-user` re-check the person inside the write or with the same predicate as REST.
- A default role that does not exist fails closed to `viewer`, and Postgres restores the default-role trigger on boot.
- `user:<otherId>` KV needs admin. An open app socket loses events once the person loses app access. Role description edits honor `expected`. Approval creation warns about roles that cannot answer. Invites reject unknown keys.
- The dashboard follows a demotion at the first admission 403, hides controls a role cannot use, and shows correct messages (F6 to F11, F16 to F18, F21). Debug is admin-only. The Roles editor says that Approvals Manage can cancel any approval, and notes which reads stay open.
- CI has: a route-by-role sweep over every operation, race scenarios, open-transport scenarios, and Playwright specs for role changes in an open tab, admin pages, old APIs, connection switches, suspended people and phones.

Verify: `bun run e2e --only <new scenarios>` and `bun run e2e:ui -- <new specs>` pass locally; CI passes on both engines.

## What We're NOT Doing

- F1 to F3: they ship in #3884.
- Resource access rules, identity propagation, admin session reads, `can()` reading role rows, a least-privilege built-in default: #3879 to #3883.
- D2 (an admin reads another person's sessions through a minted token): #3881.
- D5: `prompt-template.write` stays in Configuration Manage (Taras's earlier decision; it steers agents but runs no code).
- D7 (a deleted role's name reused by an open approval): left as is.
- Gating the people directory, owner-less tasks, agent KV and task realtime channels (Taras chose D3 "user KV only"). The Roles page notes them.
- An API-restart fixture for the roles gate latch (T15): out of scope, noted in the Appendix.

## Implementation Approach

- Two PRs. PR 1 (Phases 1 to 4) is server-side: Codex `gpt-6.2-sol` implements, `gpt-6.2-astra` reviews, Claude judges every diff. PR 2 (Phases 5 and 6) is the dashboard: Opus 5.5 implements, `gpt-6.2-astra` reviews.
- Bugs first, tests second inside each PR, so each new test proves a fix (fails on main, passes on the branch).
- Each fix gets a black-box scenario or a Playwright spec, never a new server unit test (allowlist), except the migration-free storage method in Phase 2 (contract suite under `packages/`).
- The route sweep reads the posture from the served `openapi.json` through a new `x-rbac` extension, so the scenario stays black-box. If `@asteasolutions/zod-to-openapi` rejects `x-` keys on `registerPath`, add them in a post-pass over the generated document.
- PR 2 needs a server change for Debug (sections served to the dashboard drop pages that no area owns). It is small and stays in PR 2 so the UI and the rule land together.

## Quick Verification Reference

- `bun run check:local` (Biome, `bun check`, drift, affected tests, scoped E2E)
- `bun run tsc:check:tsc`
- `bun run test:root -- --parallel=4`
- `bun run e2e --only <name>[,<name>]`
- `bun run e2e:ui -- <spec path>`
- `bun run docs:openapi` (after a route schema change)
- `bash scripts/check-db-boundary.sh && bash scripts/check-audit-columns.sh && bash scripts/check-e2e-boundary.sh`

---

## Phase 1: Last-admin guard on every path (F4)

### Overview

Suspension, a move to `invited` and deletion refuse to remove the last active admin, with the same 409 `last_admin` as role PUT. Deliverable: the guard in `updateUser` and `deleteUser` callers, plus a black-box scenario.

### Changes Required:

#### 1. Guard on status changes
**File**: `src/http/users.ts` (PATCH handler, transaction at `:1847`), `src/tools/manage-user.ts` (`:271-290`)
**Changes**: when `status` changes from `active` to anything else, call `await assertNotLastAdmin(id)` first inside the existing transaction. Map `LastAdminError` to 409 `{ error: "last_admin" }` (HTTP) and `toolErr` (MCP), as the merge route does at `users.ts:1787`.

#### 2. Guard on deletion
**File**: `src/be/db.ts` (`deleteUser`, `:9469-9476`), `src/tools/manage-user.ts` (`:356-364`)
**Changes**: call `assertNotLastAdmin(id)` inside `deleteUser`'s transaction after `userExists`. A merged source is not an active admin, so the merge job still passes. Catch the error in `manage-user`.

#### 3. Scenario
**File**: `scripts/e2e/scenarios/rbac-last-admin.ts` (new, order in the 600 band, check `bun run e2e --list`)
**Changes**: boot a fixture SUT with two admins (seed through the API). Suspend admin A: 200. Suspend admin B: 409 `last_admin`, B stays active. Same for `status: "invited"`. Through `/mcp` as the lead: `manage-user` suspend and delete of the last admin are refused. Reactivate A, then the suspension of B passes.

### Success Criteria:

#### Automated Verification:
- [x] Scenario passes: `bun run e2e --only rbac-last-admin`
- [x] Scenario fails on main's server code (after the phase commit, so the checkout restores the fix): `for f in src/http/users.ts src/be/db.ts src/tools/manage-user.ts; do git show origin/main:$f > $f; done; bun run e2e --only rbac-last-admin; git checkout -- src/http/users.ts src/be/db.ts src/tools/manage-user.ts` (expect "expected 409, got 200")
- [x] Related scenarios pass: `bun run e2e --only platform-users-lifecycle,platform-users-access,rbac-role-management,rbac-default-role` (no scenario is named `platform-users`)
- [x] Checks pass: `bun run check:local`

#### Automated QA:
- [x] On a throwaway stack (`PORT=3415 DATABASE_PATH=/tmp/rbac-round-qa/db.sqlite AGENT_SWARM_API_KEY=123123 bun run start:http`), the agent suspends every admin through the API and confirms that the last call answers 409 and that `GET /api/users` still lists one active admin.

#### Manual Verification:
- [ ] None.

**Implementation Note**: commit as `[phase 1] last-admin guard on suspension and deletion`.

---

## Phase 2: Re-check inside the write, fail closed (F13, F14, F22, F19, F20, F12)

### Overview

Role writes, votes and `/mcp-user` use the person's current state at commit time. A bad default role fails closed. Invites reject unknown keys. Deliverable: the server changes and one scenario per fix.

### Changes Required:

#### 1. Actor re-check in role writes (F13)
**File**: `src/be/rbac-roles.ts`, `src/http/user-roles.ts`
**Changes**: add `assertActorManagesRoles(actorUserId)` that uses `isActiveGrantAllUser` (`rbac-roles.ts:475`). Call it first inside the `setUserRoles` transaction when `actorUserId !== null`, and inside the role create, PATCH and DELETE transactions. Map its error to 403 `role_manager_changed`.

#### 2. Vote re-check for every approval (F14)
**File**: `src/http/approval-requests.ts` (`:696-723`)
**Changes**: re-read the user (active, not merged) and `approval.respond` for every user vote. Keep the listed-approver match inside the `roles?.length` branch.

#### 3. `/mcp-user` eligibility (F22)
**File**: `src/http/auth.ts`, `src/http/mcp-user.ts:30-38`
**Changes**: export `isActiveUser` and use it in `resolveActiveUser`.

#### 4. Default role fails closed (F19)
**File**: `src/be/rbac-roles.ts` (`describeDefaultRole`, `applyDefaultRole`)
**Changes**: when a configured default (env or stored, not `admin`) is not eligible, new people get the built-in `viewer` and `effective` reads `viewer`. The bootstrap exception (no other active admin) stays.

#### 5. Postgres trigger heal (F20)
**File**: `packages/storage-postgres/src/repositories/rbac.ts` (`ensureDefaultRoleTrigger`), `packages/storage/test/contract/rbac.ts`
**Changes**: `CREATE OR REPLACE FUNCTION` from `src/be/migrations/postgres/parts/triggers.sql:854-862`, then `CREATE OR REPLACE TRIGGER` (Postgres 14+; the project supports 16+). Contract test: drop the trigger, run the ensure method, insert a user, expect the admin role row.

#### 6. Strict invite body (F12)
**File**: `src/http/users.ts:628-632`
**Changes**: `.strict()`, as `user-roles.ts:204` does. Run `bun run docs:openapi`.

#### 7. Scenarios
**File**: `scripts/e2e/scenarios/rbac-write-rechecks.ts` (new)
**Changes**:
- F13: admin A starts a role PUT while admin B demotes A in the same moment (`Promise.all` of the two writes, repeated 10 times on fresh users). After each round, no write by a demoted A has landed.
- F14: a user-only approval; remove `approval.respond` from the voter's role, then vote: 403.
- F22: a merge source token on `/mcp-user`: refused.
- F19: `RBAC_DEFAULT_ROLE=does-not-exist` in env: a new person gets `viewer`, `GET /api/rbac/roles` shows `effective: "viewer"`.
- F12: `POST /api/invites` with `roles: [...]`: 400.

**Done (2026-12-02), deviation from the plan (Taras decided):** the F13 and F14 in-transaction rechecks follow `RBAC_ENABLED`, as admission does (`ensureRoleManager`, `approvalResponder`). With RBAC on, main already refuses a demoted admin or a revoked voter at admission; the fix closes the short window between admission and the transaction, which a black-box test cannot hit on demand. So no scenario fails on main for F13 and F14: the cases pin the refusal, and Phase 4 races stress the window. On Postgres (SERIALIZABLE), a write that read the grant before a revocation serializes before it. F12, F19 and F22 each fail on their own revert.

### Success Criteria:

#### Automated Verification:
- [x] Scenario passes: `bun run e2e --only rbac-write-rechecks`
- [ ] Postgres contract: `bun run test:storage:postgres` (needs `STORAGE_TEST_POSTGRES_URL`; CI job "Storage Engine Checks" when not available locally). Not run locally (no Docker); CI covers it.
- [x] Related scenarios pass: `bun run e2e --only rbac-default-role,trigger-rbac-default-role,workflow-approvals,slack-approval-buttons,invites,mcp-user-code-mode,mcp-user-events`
- [x] OpenAPI is fresh: `bun run docs:openapi && git diff --exit-code openapi.json`
- [x] Checks pass: `bun run check:local`

#### Automated QA:
- [x] On the throwaway stack, the agent sends `POST /api/invites` with `{ "email": "...", "roles": ["viewer"] }` and sees 400 that names the unknown key.

#### Manual Verification:
- [ ] None.

**Implementation Note**: commit as `[phase 2] re-check inside the write, fail closed`.

---

## Phase 3: Reads, realtime, warnings (D3, F15, D6, D4)

### Overview

Another person's `user:<id>` KV needs admin. An open app socket stops getting events when the person loses app access. Role description edits honor `expected`. Approval creation warns about listed roles that cannot answer. Deliverable: the server changes and their scenarios.

### Changes Required:

#### 1. `user:<id>` KV gate (D3)
**File**: `src/http/kv.ts` (`authorizeRead`, next to the `apps` branch at `:432`)
**Changes**: for `user:<id>` namespaces, a user-token caller reads only its own id unless grants-all. Agents and the operator key keep their access. Lists (`:810`) use the same gate.

#### 2. App access topic (F15)
**File**: `src/realtime/auth.ts`, `src/realtime/transport.ts`, `src/be/rbac-roles.ts`
**Changes**: add `userAccessTopic(userId)` next to `sessionAccessTopic`. Publish it after commit from `setUserRoles` and from role PATCH and DELETE (`invalidateRoleHoldersAfterCommit`, `rbac-roles.ts:442-448`), and on suspension. On the event, the transport re-runs `authorizeRoomNamespace` for each `app:` and `presence:app:` subscription of that user, unsubscribes the denied ones and sends an error frame (the session-share pattern at `transport.ts:441-466`).

#### 3. Description in `expected` (D6)
**File**: `src/http/user-roles.ts` (`:134-142`, `sameAccess` at `:242-252`)
**Changes**: optional `expected.description` (string or null). A mismatch answers 409 `role_changed`. Old clients that omit it keep working. Run `bun run docs:openapi`.

#### 4. Approval warnings (D4)
**File**: `src/be/rbac-roles.ts` (extract `inspectApprovers` from `:726-748`), `src/http/approval-requests.ts` (201 schema at `:445`, handler at `:1023`)
**Changes**: the 201 response carries `warnings: string[]` when a listed role does not exist or lacks `approval.respond`. The stored row does not change. The workflow executor path does not change (roles there can be dynamic).

#### 5. Scenarios
**File**: `scripts/e2e/scenarios/rbac-access-reads.ts` (new), and extend `scripts/e2e/scenarios/realtime-apps-guards.ts`, `rbac-role-management.ts`, `workflow-approvals.ts`
**Changes**:
- D3: person A writes `user:<A>`; person B reads it: 403; an admin reads it: 200; A reads it: 200.
- F15: open one socket as a requester, subscribe to `app:<id>`, then remove the role's app access through role PATCH. Expect an error frame, and no further app events after a row write.
- D6: two PATCHes with the same `expected` description: the second gets 409.
- D4: create an approval listing `viewer`: 201 with a warning that names `viewer`; listing `admin`: no warning.

**Done (2026-12-02), additions from review:** the `user:<id>` gate (`canAccessUserNamespace`) also covers realtime rooms (WebSocket join, HTTP room GET, script SDK, MCP room-get). Sockets use the REST active-user predicate. Merge and deletion also publish the user access topic. A presence update cannot undo an eviction. Follow-ups (not in this round): RBAC enabled by config reload does not re-check open sockets; removing an app page keeps its presence members; app deletion leaves the rows channel; row events during a re-check are dropped (polling covers them); the dashboard ignores eviction frames; `kv.write.any` can write another person's `user:<id>` KV.

### Success Criteria:

#### Automated Verification:
- [x] Scenarios pass: `bun run e2e --only rbac-access-reads,realtime-apps-guards,rbac-role-management,workflow-approvals`
- [x] KV scenarios still pass: `bun run e2e --only kv-app-namespace-read,script-durable-objects`
- [x] OpenAPI is fresh: `bun run docs:openapi && git diff --exit-code openapi.json`
- [x] Checks pass: `bun run check:local`

#### Automated QA:
- [x] On the throwaway stack with the dashboard (`VITE_PROXY_TARGET=http://localhost:3415 bunx vite --port 5415`), the agent opens an app as a requester with `agent-browser` (`AGENT_BROWSER_SESSION=rbac-round-qa`), removes the role's app access through the API, and confirms that the open page stops updating and shows an error instead of stale rows. Result (2026-12-02): the socket gets error frames within 12 ms and new rows never show. The page shows the polling alert "Query failed ... Showing the last rows that loaded"; the dashboard ignores the realtime error frame itself (follow-up).

#### Manual Verification:
- [ ] None.

**Implementation Note**: commit as `[phase 3] reads, realtime access, warnings`.

---

## Phase 4: Route sweep, races and open transports (T1 to T8)

### Overview

CI checks every HTTP operation against every role, races role writes, and changes credentials under open connections. Deliverable: `x-rbac` in the served OpenAPI and four scenarios. This closes PR 1.

### Changes Required:

#### 1. Posture in OpenAPI
**File**: `src/http/openapi.ts` (`:48-88`)
**Changes**: each operation gets `x-rbac`: `{ permission, alsoAdmits }` or `{ ungated: true }`. Public routes are already marked by the missing `security`. Regenerate `openapi.json`, the docs reference and the SDK types (`bun run docs:openapi`).

#### 2. Route-by-role sweep (T1)
**File**: `scripts/e2e/scenarios/rbac-route-sweep.ts` (new), port of `thoughts/taras/research/2026-12-02-rbac-e2e-round/sweep/sweep.ts`
**Changes**: read `GET /openapi.json`. For each operation with a posture, call it as admin, requester, viewer, auditor, a custom role per area at Manage, and a role with zero verbs, with a dummy id and `{}` body. Expected admission comes from `/api/whoami` grants and `x-rbac` (the rule in `src/rbac/admission.ts:34-59`). Fail on any mismatch, with the list. Skip routes that call outside services or change the process (the probe's `RISKY` list), with the skip list in the scenario.

#### 3. Races (T2)
**File**: `scripts/e2e/scenarios/rbac-races.ts` (new)
**Changes**: two admins demote each other at the same time (10 rounds): exactly one write lands, one active admin remains. Two PATCHes and two PUTs from one `expected`: one 200, one 409.

#### 4. Open transports and credentials (T3, T4, T5, T6, T8)
**File**: `scripts/e2e/scenarios/rbac-open-transports.ts` (new)
**Changes**:
- T3: one open `/mcp-user` session and REST calls with the same token through suspension, merge, token revoke and an auditor grant: each change refuses the next call on both.
- T4: a user script run whose person loses `script.run` mid-run: the next nested call is refused.
- T5: config list, by-id and resolved responses before and after the person loses `config.read.secrets`: secrets masked on all three.
- T6: a viewer cannot write app KV on a stored row through the generic KV write routes.
- T8: a viewer with Title `admin` is refused on a sample of admin routes and admin MCP tools.

#### 5. Default role per creation path (T7)
**File**: `scripts/e2e/scenarios/rbac-default-role.ts` (extend)
**Changes**: with `RBAC_DEFAULT_ROLE=requester`, a person created through Slack (mock), Chat SDK identity resolution, OAuth and AgentMail gets `requester`. Use the existing mocks (`scripts/e2e/` Slack and AgentMail mocks).

### Success Criteria:

#### Automated Verification:
- [x] Scenarios pass: `bun run e2e --only rbac-route-sweep,rbac-races,rbac-open-transports,rbac-default-role`
- [x] Sweep reports 0 mismatches and lists its skips: `bun run e2e --only rbac-route-sweep 2>&1 | grep -E "mismatches: 0|skipped:"`
- [x] Postgres run of the race scenario (CI "E2E Contract on Postgres"; locally `bun run e2e --engine postgres --only rbac-races` when `E2E_POSTGRES_URL` is set)
  - Result (2026-12-03): Codex ran it with a local Postgres 18: 4/4 pass, races 10/10 rounds overlapped.
- [x] OpenAPI freshness: `bun run docs:openapi && git diff --exit-code openapi.json docs-site/public/openapi.d.ts`
- [x] Coverage gate: `bun run e2e --strict`
  - Result: local gaps are only the Postgres-only scenarios (no `E2E_POSTGRES_URL`) and the known divergence-vector-search failure; Codex six-shard strict merge with Postgres passed 521/521 routes.
- [x] Full gate before opening PR 1: `bun run check:local && bun run lint && bun run lint:slop && bun run tsc:check:tsc && bun run test:root -- --parallel=4 && bun run e2e && bun run e2e:ui && bash scripts/check-db-boundary.sh && bash scripts/check-e2e-boundary.sh && bun run check:dep-graph`
  - Result: all green except known Mac failures (unit: credential-check + 3 docker-entrypoint; e2e: divergence-vector-search) and two UI specs: sessions-sidebar (flaky, passed on rerun) and models-settings "create, edit and delete a profile" (also fails on origin/main@3539f3fab1).

#### Automated QA:
- [x] The agent temporarily drops `permission` from one write route in a WIP commit, runs `bun run e2e --only rbac-route-sweep`, confirms that the sweep names that route, then removes the WIP commit.

#### Manual Verification:
- [ ] None.

**Implementation Note**: commit as `[phase 4] route sweep, races, open transports`. Open PR 1 after this phase. Babysit it with desplega-bot until approved.

---

## Phase 5: Dashboard fixes (F5 to F11, F16 to F18, F21, D1, D3 note, Debug)

### Overview

The dashboard follows a demotion at once, hides what a role cannot use, and says the right thing. Debug becomes admin-only. Deliverable: the UI changes with unit tests where `apps/ui` has them. Paths without `src/` or `apps/` at the start are under `apps/ui/src/`.

### Changes Required:

#### 1. Refetch whoami on an admission 403 (F5)
**File**: `apps/ui/src/api/client.ts` (`:238-247`), `apps/ui/src/api/access-rejection.ts`, `apps/ui/src/components/layout/use-access-check.ts`
**Changes**: a 403 whose `error` starts with `Forbidden: admission` notifies a new `noteForbidden` listener. The listener refetches whoami by its exact key, at most once per 5 s.

#### 2. Controls and messages (F6 to F11)
**Files and changes**:
- `improvement-header-button.tsx`, `improvements-sheet.tsx`: show "New improvement" only with `useCan("improvement.submit")`.
- `api/client.ts` (`fetchTask`), `api/hooks/use-tasks.ts` (`useTask`), `pages/tasks/[id]/page.tsx`: attach `status`, no retry on 403 and 404, show `SessionNoAccess` for 403.
- `session-panel.tsx`, `new-session-view.tsx`: without `useCanSee("sessions")` say "Your role cannot start sessions."
- `pages/approval-requests/[id]/page.tsx`, `lib/json-render/approval.tsx`, `lib/approval-format.ts`: a listed approver without `approval.respond` reads "You are listed as an approver, but your role cannot answer approval requests."
- `pages/comb/page.tsx`: the Configuration link only with `useCanSee("configuration")`.
- `pages/settings/role-detail-page.tsx`: reset the create and update mutations on a name edit.

#### 3. Prompts, access card, whoami key, lineage (F16 to F18, F21)
**Files and changes**:
- `onboarding-redirect.tsx`: `useCanPrompt("config.write.any")`.
- `first-task-invite-prompt.tsx`: `useCanPrompt("user.role.manage")`.
- `access-card.tsx`: when whoami failed (not pending, no id), say "Could not check your account. Reload to try again."
- `use-whoami.ts`: key `["whoami", apiUrl, sha256Hex(apiKey).slice(0, 32)]` through a shared helper next to `allUsersScopeIdentity`. Same for `access-rejection.ts:21`.
- `app/routes.tsx:339`: lineage takes `["tasks", "sessions"]`.

#### 4. Editor text and Debug (D1, D3, Taras's settings question)
**Files and changes**:
- `pages/settings/role-access-grid.tsx`: a UI-local help line for the Approvals area: "Manage can also cancel any approval request."
- `role-detail-page.tsx` (`VisibilityNote`): "Some reads stay open to every signed-in person: the people directory, tasks with no owner, and agent data."
- `src/rbac/permission-areas.ts`: remove `debug` from the Configuration area pages. The server drops a stored page that no area owns when it serves `sections` (whoami and the role catalog), so roles saved with `debug` lose it without a migration. Check `src/rbac/sections.ts` and the whoami builder for the exact place.

### Success Criteria:

#### Automated Verification:
- [x] Dashboard checks: `cd apps/ui && bun run lint && bunx tsc -b`
- [x] Dashboard unit tests: `bun run test:root -- --parallel=4 apps/ui/src` (updated mocks in `onboarding-redirect.test.tsx`, `first-task-invite-prompt.test.tsx`, `access-rejection.test.ts`, `use-access-check.test.tsx`, `settings-layout.test.tsx`, `routes.test.tsx`)
- [x] Debug scenario: `bun run e2e --only rbac-area-levels` (the Configuration role's sections exclude `debug`)
- [x] Full root suite (a UI change that imports from `src/`): `bun run test:root -- --parallel=4`
  - Result (2026-12-03): 23567 pass, 4 known Mac failures (credential-check, 3 docker-entrypoint).
- [x] Checks pass: `bun run check:local`

#### Automated QA:
- [x] With `agent-browser` (`AGENT_BROWSER_SESSION=rbac-round-qa`) on the throwaway stack: demote an open requester tab through the API, click a gated control, and confirm that the sidebar follows within 5 s without a reload. Capture before and after screenshots for the PR.
- [x] As a role with zero pages, the agent confirms that "New improvement" is gone and the sessions message reads "Your role cannot start sessions."
  - Result (2026-12-03): before and after screenshots in the PR 2 body. Each Phase 5 fix also has a Playwright test in `packages/ui-e2e/specs/role-sections.spec.ts` that fails with its fix reverted (Taras's rule). Review additions: whoami request and key bound to one connection, Connect page keys use the digest, no refusal loop on whoami, per-connection cooldown, listener above Setup, task page follow-up reads gated on task access, session picker hidden without task.create.own.

#### Manual Verification:
- [ ] None.

**Implementation Note**: commit as `[phase 5] dashboard follows roles, Debug admin-only`.

---

## Phase 6: Dashboard specs (T9 to T14, T16, T17)

### Overview

Playwright covers role changes in an open tab, admin pages, older APIs, connection switches, suspended people and phones. Deliverable: new and extended specs. This closes PR 2.

### Changes Required:

#### 1. Role change in an open tab (T9)
**File**: `packages/ui-e2e/specs/role-sections.spec.ts`
**Changes**: an open requester tab; demote through `api`; click a gated control; expect the sidebar to drop the page without `page.reload()`. Promote: the page appears after a window focus event.

#### 2. Admin pages and Home tiles (T10, T11)
**File**: `packages/ui-e2e/specs/role-sections.spec.ts`, `packages/ui-e2e/specs/people-roles.spec.ts`
**Changes**: an admin user token walks People, Roles, Secrets and Debug with no 403. A requester's Home has no link to a hidden page. A Configuration Manage role does not see Debug, People, Roles or Secrets.

#### 3. Older APIs (T12)
**File**: `packages/ui-e2e/specs/role-sections.spec.ts`
**Changes**: whoami without `sections`: the legacy pages show. Whoami without `grants`: no admin prompt opens (org name, setup redirect, invite prompt).

#### 4. Palette and connection switch (T13, T14)
**File**: `packages/ui-e2e/specs/role-sections.spec.ts`, `packages/ui-e2e/specs/connections.spec.ts` (new)
**Changes**: after a demotion, palette recents and search providers do not offer hidden pages, and the page sends no 403 requests. Switch user A, then the operator key, then user B in one browser: the sidebar, recents and landing page follow each connection without a reload.

#### 5. Suspended person and phones (T16, T17)
**File**: `packages/ui-e2e/specs/people-roles.spec.ts`, `packages/ui-e2e/specs/role-sections.spec.ts`
**Changes**: suspend the open tab's person: the tab shows the sign-in or access screen, not every page. Sessions-only person on 390x844: the sheet lists only Sessions and Settings, and the "Setup required" sheet does not show worker commands.

### Success Criteria:

#### Automated Verification:
- [x] Specs pass three times: `bun run e2e:ui -- --repeat-each=3 specs/role-sections.spec.ts specs/people-roles.spec.ts specs/connections.spec.ts`
- [x] Full UI suite: `bun run e2e:ui`
- [x] Spec types: `bun run e2e:ui:tsc`
- [x] Full gate before opening PR 2: `bun run check:local && bun run lint && bun run lint:slop && bun run tsc:check:tsc && bun run test:root -- --parallel=4 && bun run e2e && bun run e2e:ui && bash scripts/check-db-boundary.sh && bash scripts/check-e2e-boundary.sh && bun run check:dep-graph`
  - Result (2026-12-03): 111 passed (3 runs). Full UI suite: green except models-settings profile edit (also fails on main) and a sessions-sidebar flake that passes alone. Full gate: green except known Mac failures and local Postgres-only coverage gaps; core-task-controls and divergence-list-order flaked once and passed on rerun. T17 found probe S-8 (worker commands for every role), fixed in health-badge.tsx with a test that fails without it.

#### Automated QA:
- [x] The agent reverts the F5 fix in a WIP commit, runs the T9 spec, confirms that it fails, then removes the WIP commit.

#### Manual Verification:
- [ ] Taras opens a requester tab on a phone, demotes that person from his desktop, and confirms that the phone tab follows after one tap.

**Implementation Note**: commit as `[phase 6] dashboard role specs`. Open PR 2. Babysit it with desplega-bot until approved.

---

## Manual E2E

Boot from the worktree root on a fresh database:

```bash
rm -rf /tmp/rbac-round-e2e && mkdir -p /tmp/rbac-round-e2e
PORT=3416 DATABASE_PATH=/tmp/rbac-round-e2e/db.sqlite AGENT_SWARM_API_KEY=123123 DESPLEGA_TELEMETRY_ENV=test bun run start:http &
(cd apps/ui && VITE_PROXY_TARGET=http://localhost:3416 bunx vite --port 5416 --strictPort) &
API=http://localhost:3416; OP="Authorization: Bearer 123123"
```

**Last admin (Phase 1)**

```bash
A=$(curl -s -X POST $API/api/users -H "$OP" -H 'content-type: application/json' -d '{"name":"Admin A","email":"a@example.com"}' | jq -r .user.id)
B=$(curl -s -X POST $API/api/users -H "$OP" -H 'content-type: application/json' -d '{"name":"Admin B","email":"b@example.com"}' | jq -r .user.id)
curl -s -X PATCH $API/api/users/$A -H "$OP" -H 'content-type: application/json' -d '{"status":"suspended"}' -o /dev/null -w '%{http_code}\n'   # 200
curl -s -X PATCH $API/api/users/$B -H "$OP" -H 'content-type: application/json' -d '{"status":"suspended"}' -w '\n'                       # 409 last_admin
```

**Fail-closed default (Phase 2)**

```bash
# restart with RBAC_DEFAULT_ROLE=does-not-exist, then:
curl -s $API/api/rbac/roles -H "$OP" | jq .defaultRole        # effective: "viewer"
C=$(curl -s -X POST $API/api/users -H "$OP" -H 'content-type: application/json' -d '{"name":"New","email":"c@example.com"}' | jq -r .user.id)
curl -s $API/api/users/$C/roles -H "$OP" | jq '[.roles[].name]'   # ["viewer"]
```

**User KV and approval warning (Phase 3)**

```bash
TA=$(curl -s -X POST $API/api/users/$A/mcp-tokens -H "$OP" -H 'content-type: application/json' -d '{"label":"e2e"}' | jq -r .plaintext)
# write user:<A> with A's token, read it with another requester's token: 403; with the operator key: 200
curl -s -X POST $API/api/approval-requests -H "$OP" -H 'content-type: application/json' \
  -d '{"title":"Check","approvers":{"roles":["viewer"],"policy":"any"},"questions":[{"id":"ok","type":"boolean","label":"OK?"}]}' | jq .warnings
```

**Route sweep (Phase 4)**

```bash
bun run e2e --only rbac-route-sweep    # 0 mismatches, skips listed
```

**Dashboard (Phases 5 and 6)**
- Open `http://localhost:5416/?apiUrl=http://localhost:5416&apiKey=<requester token>`. Demote the person through `PUT /api/users/{id}/roles`, then click a gated control: the sidebar follows without a reload.
- As a Configuration Manage person, Settings shows Configuration, Extensions, Repos and Templates, and no Debug, People, Roles or Secrets.

Clean up: stop both processes, `rm -rf /tmp/rbac-round-e2e`.

---

## Appendix

- **Follow-up plans**: #3879 to #3883 (design issues, maintainers only).
- **Derail notes**:
  - T15 (roles gate latch across an API restart) needs a Playwright fixture that restarts the API. Not in this round.
  - Probe UI suspicious items S-5 to S-8 (org-name modal without skip on a fresh install, role Delete button enabled with holders, phone "No group" text, "Setup required" sheet for a Sessions-only person). S-8 is covered by Phase 6 T17; the others are cosmetic.
  - `useGrantsKnown` in `apps/ui/src/lib/use-can.ts` has no caller (audit-ui). Delete it in Phase 5 if nothing needs it.
  - Production custom roles holding `repo.exec-config.write` or `extension.*` were not checked (migration 406 in #3884 removes them on deploy).
- **References**:
  - Research: `thoughts/taras/research/2026-12-02-rbac-e2e-round/findings.md` and its five reports, `sweep/`.
  - Design doc: `thoughts/taras/design-docs/swarm-apps.md` (I11).
  - Runbooks: `runbooks/testing.md`, `scripts/e2e/README.md`, `runbooks/postgres.md`.

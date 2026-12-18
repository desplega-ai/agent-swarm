---
date: 2026-12-17
author: taras
topic: "Ontology: row events, links and typed actions (tasks as the first built-in record type)"
status: in-progress
autonomy: autopilot
commit: per-phase
---

# Ontology: row events, links and actions Implementation Plan

## Overview

Make app rows and tasks behave like typed records the rest of the swarm can react to, point at and act on. Three phases, one per epic step: `row-events` (writes emit events that start workflows), `links` (a `ref` column kind with `expand` and `backlinks`), `actions` (typed, validated actions that scripts can call, plus built-in task actions). Tasks are the first built-in record type (`swarm:task`).

- **Motivation**: Taras agreed the shape on 2026-12-17 ("ok let's do that"). Research section 8.4 items 1 to 3 (object-change automations, link types, one action definition for every caller).
- **Related**: `thoughts/taras/research/2026-10-10-swarm-building-blocks-ontology.md` section 8 (PR #2044), Epics app epic `ontology`.

## Current State Analysis

Checked on `main@760a564`. Each premise from the brief, with the verdict.

| # | Premise | Verdict | Evidence |
|---|---|---|---|
| 1 | The event bus is in-process, one API replica only | **Correct, and enforced.** The Helm chart refuses `api.replicas != 1` "on SQLite and on Postgres". | `src/realtime/bus.ts:6-29` (a Node `EventEmitter`), `src/workflows/event-bus.ts:19-27`, `charts/agent-swarm/templates/api-statefulset.yaml:7-8`, `src/apps/realtime-events.ts:18` |
| 2 | App column kinds: string, number, boolean, date, enum, json | **Correct.** | `src/apps/definition.ts:25` (`ColumnKindSchema`), value check `src/apps/definition.ts:135-146` |
| 3 | Agents can run app actions; scripts are refused; input is untyped | **Correct.** | Refusal `src/tools/app-action-run.ts:47-48`; untyped input `src/tools/app-action-run.ts:24`, `src/apps/action-runner.ts:42`; action schema has no params `src/apps/definition.ts:388-408`; no `app_action*` in `src/scripts-runtime/sdk-allowlist.ts:213-230` |
| 4 | Tasks emit status-change events, but triggers cannot listen | **Correct, with detail.** Tasks emit one bus event per terminal transition (`task.completed`, `failed`, `cancelled`, `skipped`, `superseded`, `reopened`, `created`, `unassigned`), not one per status change. Trigger names are a closed `z.enum` of GitHub, Jira, Azure DevOps and Slack names. The log is **not** a single choke point: 15 sites write `task_status_change`, but claim, release, accept, reject, supersede and reopen log `task_claimed`, `task_released`, `task_accepted`, `task_rejected`, `task_superseded`, `task_reopened`, and sweeps (draft timeout, reviewing expiry) write status with no log row. Log writes are also best-effort (`try {} catch {}`). | Emits `src/be/db/tasks/write.ts:519-535` (after commit), `src/be/db.ts:2579`; names `src/types.ts:3409-3425`, enum at `src/types.ts:3498`; other log types `src/be/db.ts:2637-2762`, `src/be/db/tasks/write.ts:962`, `src/be/db/tasks/reopen.ts:201`; status writes `packages/storage/src/repositories/tasks.ts` (`UPDATE agent_tasks ... status`, about 20 statements) and `packages/storage-sqlite/src/repositories/tasks.ts` |
| 5 | The row-store write path has a UI ping next to where the emit would go | **Half right.** The ping is in `withMutationLock`, once per model and debounced 250 ms, with no row data. A row event needs per-row `before`/`after`, so it belongs in the three inner write functions, registered with `afterCommit`. | Ping `src/apps/row-store.ts:240-260`, debounce `src/apps/realtime-events.ts:20-30`; inner writes `src/apps/row-store.ts:322-332` (create), `:750-786` (patch), `:886-919` (delete); `afterCommit` drops hooks on rollback and keeps only the last attempt's hooks on a Postgres retry, `packages/storage-sqlite/src/client.ts:608-617`, `packages/storage-postgres/src/client.ts:27-28` |

Two further corrections to the agreed shape:

- **`runAs` already exists in effect.** An event-triggered run already acts as the workflow's creator: `decideWorkflowRunPrincipal` picks `createdByAgentId`, and the run stores that decision (migration 367). `event:<name>` is only the idempotency principal of the delivery dedup, not the run's identity. Event runs carry no `requestedByUserId`. `src/workflows/run-principal.ts:16-33`, `src/workflows/triggers.ts:344-352`.
- **`match` needs `appId`.** Model names are app-local (`apps:<appId>` namespace, `src/apps/row-store.ts:86-88`), so `match: {model}` alone would fire on every app that has a model of that name.

Existing pieces this plan reuses:

- **Event triggers**: `handleEventTrigger` with `delivery_id` dedup in the run's own transaction (`src/workflows/triggers.ts:336-391`, table from migration 242). Listener wiring loops over `WORKFLOW_EVENT_TRIGGER_NAMES` (`src/workflows/index.ts:64-77`). Matching: `src/workflows/event-trigger-match.ts:39-66`. Per-family match fields: `src/types.ts:3452-3456`.
- **Filter language**: wait-node filters already have an object form (dot-path deep-equal) and a string form (QuickJS predicate, 50 ms cap). `src/workflows/wait-filter.ts:1-17`, `src/workflows/predicate-sandbox.ts`. Used for both `match.where` and action `validate`.
- **Loop guard**: script run tokens already carry `objectChain` and `depth`. Durable objects refuse re-entry when their identity is in the chain, and nested script calls stop at depth 16. `src/utils/request-auth-context.ts:7-12,115-122`, `src/be/scripts/durable.ts:82-85,142-146`, `src/http/scripts.ts:838-843`. The workflow `swarm-script` node passes only `sourceStepId` today (`src/workflows/executors/swarm-script.ts:162`).
- **Rate data**: `idx_workflow_runs_workflow_started` (migration 175) and `workflow_runs.triggerType` (migration 133) make "event runs of this workflow in the last minute" an index read. No migration needed for the cap.
- **Indexes for backlinks**: indexed columns get `<model>/idx/<column>/<value>/<rowId>` keys, and `listAppRows` reads them for equality filters. `src/apps/row-store.ts:106-124,461-491`.
- **Task verbs**: HTTP `POST /api/tasks/:id/cancel` and `/reopen` (`src/http/tasks.ts:667,684`), `cancelTask` (`src/be/db/tasks/write.ts:705`), reopen in `src/be/db/tasks/reopen.ts`. RBAC verbs `task.cancel.own|any`, `task.reopen.any` (`src/rbac/legacy-policy.ts:277-288`). **There is no task retry primitive**: only the heartbeat re-creates a task (`src/heartbeat/heartbeat.ts:1101`).

## Desired End State

- A workflow with `triggers: [{type:"event", eventName:"app.row.updated", match:{appId, model:"issues", changed:["status"], where:{"after.status":"needs-repro"}}}]` starts once per matching row write, as its creator.
- A workflow with `eventName:"swarm:task.updated", match:{where:{"after.status":"failed"}}` starts once per task that moves to `failed`.
- A workflow that writes the row it listens to stops after 3 hops, or at once when it is already in the origin chain. A workflow starts at most `N` event runs per minute; the rest are skipped and logged.
- A model column `{kind:"ref", to:"customers", onDelete:"nullify"}` holds a row id. `app-rows-list` and named queries accept `expand:["customer"]` and `backlinks:[{model:"invoices", via:"customer"}]`. A `ref` to `swarm:task` expands to a task summary the caller may read.
- An action declares `params` (with `ref` kinds) and `validate`. A bad call fails with 400 and issues before anything runs. A script calls the flat SDK method `ctx.swarm.app_actionRun({appId, action, input})` with the script owner's permission. `swarm:task.cancel` and `swarm:task.reopen` run through `ctx.swarm.task_actionRun({action, input})`, which shares the param check and the origin guard but authorizes on task verbs only.

Verify with the per-phase tests below plus one end-to-end walkthrough in Phase 3.

## What We're NOT Doing

- Swarm-wide object types (lifting models out of one app). Refs point inside one app, or at `swarm:task`.
- Other built-in record types (page, agent, memory, file). The `swarm:` prefix leaves room.
- Durable outbox or multi-replica delivery (Decision 1).
- `onDelete: "cascade"` (Decision 4).
- A new `runAs` field on workflows (Decision 2).
- Row- or field-level security, action log as data, propose-then-apply (research 8.4 items 4 to 6).
- `wait` nodes on row or task events. The four new names never go on the shared bus (Phase 1 item 1), so a wait could not receive them, and workflow save refuses a `wait` node that names one. A global wait has no read check (`src/workflows/executors/wait.ts:33`, `src/workflows/resume.ts:1391-1400`), so putting rows on the bus would leak them.
- A ref picker or link chip in the dashboard. A `ref` cell renders as its id string in v1.

## Implementation Approach

- Dispatch after commit, in process, on the replica that wrote, straight to `handleEventTrigger`, not through `workflowEventBus`. Only triggers whose creator can read the row start. `handleEventTrigger` reads workflows from the database and dedups by `delivery_id`, the same guarantee GitHub and Jira triggers have today.
- One loop guard for triggers and actions: the origin chain rides on the existing `objectChain` provenance for scripts, and on a new `originChain` column on both `workflow_runs` and `agent_tasks`. A task gets its chain when it is created, from the run or action that created it.
- Tasks get one event, `swarm:task.updated`, snapshotted inside the transaction by the storage repository at every status write, independent of the log.
- `ref` is stored as a string row id, indexed by default, so `backlinks` is an index read and typegen maps it to `string`.
- Sequencing: `row-events` first (it builds the guard), then `links` (independent, could run in parallel), then `actions` (uses the guard, and `ref` param kinds).

## Quick Verification Reference

- Targeted tests: `bun test src/tests/<file>.test.ts`
- Before the PR: `bun run check:local`, `bun run check:unit-test-allowlist`, `bun run check:script-types`
- MCP or HTTP surface changed: `bun run docs:openapi`
- Postgres parity: `bun run test:storage:postgres`

---

## Phase 1: row-events

### Overview

Deliverable: app row writes emit `app.row.created|updated|deleted` and task status changes emit `swarm:task.updated`; workflows trigger on them with `match: {appId, model, changed, where}`, behind the shared loop guard and a per-workflow rate cap.

Event payload (both families):

```ts
{
  appId, model, rowId,            // tasks: appId omitted, model "swarm:task", rowId = taskId
  op: "created" | "updated" | "deleted",
  before: Row | null, after: Row | null,
  changed: string[],              // column names whose value differs; created/deleted = every set column
  origin: { kind: "user"|"agent"|"script"|"workflow"|"sync"|"system", runId?, userId?, agentId?, chain: string[] },
  delivery_id,                    // rows: `${appId}:${model}:${rowId}:${after?.updatedAt ?? deletedAt}:${op}`; tasks: a UUID minted at snapshot time
}
```

`before`, `after` and `origin` are captured inside the writing transaction. The after-commit hook sends that snapshot and never re-reads the record, so a `failed` immediately followed by a reopen delivers two events, `failed` then `pending`, not two copies of the latest state.

### Changes Required:

#### 1. Row event emitter
**File**: `src/apps/row-events.ts` (new, beside `src/apps/realtime-events.ts`)
**Changes**: `queueRowEvent(...)` computes `changed` and registers `getStorage().afterCommit(() => dispatchOntologyEvent(name, snapshot))`. It skips an `updated` event whose `changed` is empty (a no-op sync pass). Origin comes from `options.actor` (`src/apps/row-store.ts:41-55`) plus `getCurrentRunProvenance()` for `runId` and `chain`.

**File**: `src/workflows/ontology-dispatch.ts` (new)
**Changes**: `dispatchOntologyEvent(name, payload)` calls `handleEventTrigger(name, payload, registry)` directly. It never calls `workflowEventBus.emit`, so no `wait` node and no other bus listener sees row or task data. `src/workflows/index.ts:68` skips the four names when it wires bus listeners.

**File**: `src/apps/row-store.ts`
**Changes**: call `queueRowEvent` in `createRowUnlocked` (`:322`), the create loop of `createAppRows` (`:380-391`), `patchPreparedRowsUnlocked` (`:750-786`, which already holds `existing` as `before`), and `deleteAppRows` (`:897-918`, which already reads each row). Do not emit from import (`writeImportedAppRows`), schema migration (`writeAppRowForMigrationUnlocked`, `rebuildAppColumnIndexUnlocked`) or `purgeAppRows`: those are snapshots or app deletion, not record changes.

#### 2. Task event
The log is not a choke point (Current State, row 4), so the hook goes where status is written.

**File**: `packages/storage/src/repositories/tasks.ts`, `packages/storage-sqlite/src/repositories/tasks.ts`, `packages/storage-postgres/src/repositories/tasks.ts`
**Changes**: every repository method whose `UPDATE agent_tasks` sets `status` ends with `RETURNING *` and calls `this.onTaskTransition(beforeStatus, row)` for each returned row whose status changed. `beforeStatus` comes from the method's own pre-read, or from its `WHERE status = ...` pin for sweeps (draft timeout, reviewing expiry). Covers claim, release, accept, reject, supersede, reopen, terminal writes and sweeps, with or without a log row.

**File**: `src/be/db/tasks/transition-events.ts` (new)
**Changes**: registers the repository listener at startup. Inside the transaction it builds the snapshot (`before: {status}`, `after: <task summary>`, `changed: ["status"]`, origin from `row.originChain` and `row.agentId`, a fresh `delivery_id`) and registers `afterCommit(() => dispatchOntologyEvent("swarm:task.updated", snapshot))`. Keep the existing per-status bus events: `resume.ts`, deferred waits and the Slack relay use them.

**File**: `src/tests/task-status-writes-guard.test.ts` (new)
**Changes**: a source scan of the three task repositories. Any method whose SQL sets `status` on `agent_tasks` and does not call `onTaskTransition` fails the test, so a new status write cannot skip the event.

#### 3. Trigger schema and matcher
**File**: `src/types.ts`
**Changes**: add `app.row.created`, `app.row.updated`, `app.row.deleted`, `swarm:task.updated` to `WORKFLOW_EVENT_TRIGGER_NAMES` (`:3409`) and export them as `ONTOLOGY_EVENT_NAMES`, which the bus wiring skips (item 1). Extend `EventTriggerMatchSchema` (`:3431`) with `appId` (string), `model` (string), `changed` (string array, any-of) and `where` (wait-filter object or string form). `eventTriggerMatchFields` (`:3452`): `app.row.*` allows `appId, model, changed, where` and requires `appId`; `swarm:task.updated` allows `changed, where`.

**File**: `src/workflows/event-trigger-match.ts`
**Changes**: compare `appId`/`model` exactly, `changed` as overlap, and `where` through `src/workflows/wait-filter.ts` against the whole payload.

**File**: `src/workflows/validation.ts` (or wherever triggers are checked on save)
**Changes**: an `app.row.*` trigger saves only when the workflow's creator holds `app.use` on `match.appId`. Without that, a workflow could read rows of an app its author cannot see. A `swarm:task.updated` trigger needs the creator to be a lead, or a `where` that pins `after.agentId` or `after.requestedByUserId` to someone the creator may read. Exact rule: confirm against `src/rbac` during the build. Save also refuses a `wait` node whose `eventName` is in `ONTOLOGY_EVENT_NAMES`.

**File**: `src/workflows/triggers.ts`
**Changes**: the save check is not enough, since access can be revoked later. For the four names, `handleEventTrigger` re-runs the same read check per matching workflow at dispatch (`app.use` on `appId`; task read on the task) and skips with a logged reason when it fails.

#### 4. Loop guard and rate cap
**File**: `src/be/migrations/456_workflow_run_origin_chain.sql` and `src/be/migrations/postgres/456_workflow_run_origin_chain.sql` (both new)
**Changes**: `ALTER TABLE workflow_runs ADD COLUMN originChain TEXT` and `ALTER TABLE agent_tasks ADD COLUMN originChain TEXT` (JSON arrays, null outside ontology chains). Server-set, never from `triggerData` or task input, the same rule migration 133 applied to `triggerType`.

**File**: `src/workflows/origin-guard.ts` (new)
**Changes**: `checkOrigin(chain, self)`: refuse when `chain.length >= 3` or `chain.includes(self)` (`self` = `workflow:<id>` or `action:<appId>/<name>`). `eventRunsInLastMinute(workflowId)` over `idx_workflow_runs_workflow_started`, counting `triggerType = 'event'` runs that are not `skipped`. Cap: 30 per workflow per minute, overridable by the swarm config key `ONTOLOGY_EVENT_RUNS_PER_MINUTE`.

**File**: `src/workflows/triggers.ts`
**Changes**: in `handleEventTrigger` (`:336`), for the four new names only: run `checkOrigin` and the cap before `startWorkflowExecution` as a fast path (log a skip, write no run), and pass `originChain: [...payload.origin.chain, "workflow:<id>"]` and `rateCap: true` in the start options. A 5-second per-event-name cache of `getWorkflowsByEventName` keeps a 10k-row sync pass from doing 10k reads (`shortcut:` comment, drop it when a workflow write busts the cache).

**File**: `src/workflows/engine.ts`
**Changes**: the fast path is racy: two sync events can both read 29 and both take slot 30. Inside the run-creation transaction (`:360-375`), next to the cooldown recheck that already guards the same race, recheck `eventRunsInLastMinute` when `rateCap` is set and record the loser as a skipped run with `error: "rate-cap"`. Persist `originChain` on the run.

**File**: `src/workflows/executors/swarm-script.ts`
**Changes**: the `swarm-script` node passes `objectChain: run.originChain, depth: run.originChain.length` next to `sourceStepId` (`:162`), so rows the script writes carry the chain.

**File**: task creation (`createTaskWithSiblingAwareness` and the workflow agent-task executor)
**Changes**: a task created by a workflow step stores `run.originChain`; a task created by a `kind:"task"` action stores `[...callerChain, "action:<appId>/<name>"]` (today `src/apps/action-runner.ts:199` drops the chain); a task created from another task's session inherits that task's chain. Reopen updates the row in place (`repo.reopenFailedTask`, `src/be/db/tasks/reopen.ts:169`; SQL at `packages/storage/src/repositories/tasks.ts:2499-2528` sets status, agent and counters only), so it gains an `originChain` argument written in the same `UPDATE ... RETURNING *`: `swarm:task.reopen` passes `[...callerChain, "action:swarm:task.reopen"]`, and a person's reopen through HTTP or MCP passes `null`, a fresh origin. The next failure's `swarm:task.updated` then carries the chain that already holds `workflow:<id>`, and `checkOrigin` skips the workflow that reopened it. `queueRowEvent` and the task snapshot read the chain from `X-Source-Task-Id` → `task.originChain`, so a workflow or action whose agent writes the trigger row is still caught.

#### Multi-replica behaviour

Today the chart pins one API replica. With more than one: the event fires on the replica that committed the write, and `handleEventTrigger` reads workflows and dedups from the database, so each write starts each matching workflow once. The rate cap (rechecked in the run-creation transaction) and the origin chain are in the database or on the run token, so they hold across replicas. One gap remains, present today for every event and on one replica too: a crash between commit and dispatch loses the event (Decision 1). The per-model mutation lock is in-process (`src/apps/row-store.ts:74`); this phase does not change that.

#### Rollout and rollback

- Rollout: the emit is free when no workflow subscribes (one cached read per name). No flag needed; the new trigger names do nothing until someone saves a workflow with them.
- Rollback: revert the PR. Migration 455 adds two nullable columns and stays. Saved workflows with the new names fail schema parse after a revert, so disable them first (`list-workflows`, filter by `eventName`).

### Success Criteria:

#### Automated Verification:
- [x] Row events: `bun test src/tests/app-row-events.test.ts` (new: create, patch, delete emit once each with correct `before`, `after`, `changed`; a no-op patch emits nothing; a rolled-back transaction emits nothing; import and purge emit nothing)
- [x] Task events: `bun test src/tests/task-updated-event.test.ts` (new: one `swarm:task.updated` per status change through claim, release, accept, reject, supersede, reopen, terminal writes and the draft sweep; a task set to `failed` and reopened at once delivers `after.status` `failed` then `pending`; a transition whose log write throws still emits)
- [x] Status-write guard: `bun test src/tests/task-status-writes-guard.test.ts`
- [x] Triggers: `bun test src/tests/workflow-triggers-v2.test.ts` (extend: `appId`, `model`, `changed`, `where` matching; `app.row.*` without `appId` rejected on save; a trigger whose creator lost `app.use` after save does not start)
- [x] No bus leak: `bun test src/tests/app-row-events.test.ts` (a pending global `wait` on `app.row.updated`, inserted directly, is not resumed by a row write; saving a `wait` node with that name is refused)
- [x] Guard: `bun test src/tests/ontology-origin-guard.test.ts` (new: a workflow that patches its own trigger row runs once and the second hop is skipped as "already in chain"; a chain of 3 distinct workflows stops at the third; 31 events in a minute start 30 runs; two concurrent deliveries at count 29 start one run and record one `rate-cap` skip; a `kind:"task"` action whose agent patches the trigger row is skipped as "already in chain"; a reopen with a chain writes it on the row and a person's reopen clears it to `null`)
- [x] Principal unchanged: `bun test src/tests/workflow-script-principal.test.ts`
- [x] Postgres parity: `bun run test:storage:postgres`
- [x] Gates: `bun run check:local && bun run check:unit-test-allowlist`

#### Automated QA:
- [x] On a local API: create an app with model `issues`, save a workflow on `app.row.updated` with `where: {"after.status": "needs-repro"}`, patch a row through `app-row-patch`, and confirm with `GET /api/workflow-runs?workflowId=<id>` that one run exists with `triggerType: "event"` and the row in its trigger data.

#### Phase 1 implementation notes (deviations from the plan)

- Run listing is `GET /api/workflows/<id>/runs`; `GET /api/workflow-runs?workflowId=` does not exist on main. The run row stores `triggerType: "event"`, which the list response does not expose.
- `swarm:task.updated` save rule, from `src/rbac`: `task.read.own` (requesterOwnsTask) passes every agent and the operator, so no lead-only rule; a person must pin `where["after.requestedByUserId"]` to their own id and hold `task.read.own` in role mode. Dispatch rechecks `task.read.own` (tasks) and `app.use` (rows) per delivery.
- Save checks live in `src/workflows/ontology-access.ts` (HTTP and MCP create/update). Seeders, extension assets and version restore skip them; the per-delivery check covers those.
- The `before` status comes from a pre-read where a status write's WHERE does not pin it. `releasePendingPoolTask` keeps its plain `run` (a test intercepts it) and reads the row back.
- The subscriber cache is cleared after every workflow write commits, besides its 5 s TTL.
- A new task's chain: explicit (action tasks), else its workflow run's, else the script token's `objectChain`, else its source, dispatching or parent task's. Durable-object ids in `objectChain` are not origin hops and are filtered out.
- The bus-leak test asserts no `workflowEventBus` listener sees a row event (waits resume only through the bus) instead of inserting a wait row.

#### Manual Verification:
- [ ] Taras reads the trigger JSON shape in the docs page and confirms it reads as intended.

**Implementation Note**: After this phase, pause for manual confirmation.

---

## Phase 2: links

### Overview

Deliverable: a `ref` column kind (`{kind:"ref", to:"<model>" | "swarm:task", onDelete?: "restrict" | "nullify"}`), and `expand` and `backlinks` on row listing, named queries and the HTTP query route.

### Changes Required:

#### 1. Schema and validation
**File**: `src/apps/definition.ts`
**Changes**: add `ref` to `ColumnKindSchema` (`:25`), keep it out of `ScalarColumnKindSchema` (`:31`) for user config and element props. `ColumnDefSchema` (`:166`) gets `to` and `onDelete`, valid only for `ref`. Definition check: `to` names a model of the same app or `swarm:task`; `onDelete` is not allowed for `swarm:task` (tasks are not deleted by app writes); `onDelete: "nullify"` is refused on a `required: true` column, since required values reject `null` and every nullify would fail. `isValidColumnValue` (`:135`): a `ref` value matches the row-id shape (`IMPORT_ROW_ID`, `src/apps/row-store.ts:529`: 1-128 of `[A-Za-z0-9_-]`; task UUIDs fit), so its index value, cut at 128 characters (`src/apps/row-store.ts:95-103`), is never truncated. Write-time existence check in `prepareValues` for app refs (one `getKvMany` per batch); `swarm:task` refs check `getTaskById` existence only.

**File**: `src/apps/bundle.ts`
**Changes**: imports skip `prepareValues`: `prepareImportedRows` (`:392`, `src/apps/row-store.ts:538`) checks values through `validValue` (`src/apps/row-store.ts:128-131`) only, so the shape rule above applies but existence does not. After the prepare loop (`:380-399`), build the set of imported row ids per model and check every app `ref` value against its target model's set; a dangling ref is a row issue and the import returns the existing 400 `invalid bundle rows`. The app is new on import, so the bundle is the only place a target can live. `swarm:task` refs keep their value unchecked (a bundle from another swarm names tasks that do not exist here) and count in one warning; expansion of a missing task already returns `null`.

**File**: `src/apps/row-store.ts`
**Changes**: `isIndexed` (`:112`) returns true for `ref`, so `backlinks` and `onDelete` are index reads.

**File**: `src/apps/schema-migrate.ts`
**Changes**: `string -> ref` keeps values that resolve and reports the rest as issues; `ref -> string` is free. Adding a `ref` column rebuilds its index (existing `rebuildAppColumnIndexUnlocked`).

**File**: `src/apps/script-types.ts`
**Changes**: typegen maps `ref` to `string`, with a doc comment naming the target.

#### 2. onDelete
**File**: `src/apps/row-store.ts`
**Changes**: `deleteAppRows` (`:886`), for each model of the app with a `ref` to the deleted model, finds referencing rows by reading the `ref` index prefix with `listLiveKeys`, not `listAppRows`: `listAppRows` stops at `LIST_ROW_CAP` (100000) and drops an index bucket over `INDEX_LIST_MAX_KEYS` (`:411-413,441,498`), so the 100001st dependent would be missed. Index values are truncated and SQL equality is loose (`:419-420`), so each hit is re-read and its value compared before use. Both bounds count verified referencing rows, not index keys: the scan pages the prefix and skips false positives until it reaches the bound or the prefix ends, so collisions ahead of a real dependent cannot hide it. `restrict` stops at 20 verified rows and refuses the delete with a validation issue naming them (any one refuses). `nullify` aborts the delete with an issue at `ONDELETE_NULLIFY_MAX` (10000) + 1 verified rows across the whole delete, else patches every verified row to `null` in the same transaction. The other model's lock is taken in sorted model-name order first, the same order `purgeAppRows` uses (`:954-973`), so two deletes cannot deadlock. Nullified rows emit `app.row.updated` through Phase 1.

#### 3. expand and backlinks
**File**: `src/http/apps.ts`
**Changes**: `AppQueryDefSchema` (`src/apps/definition.ts:374`) gains `expand?: string[]` (ref columns of the model) and `backlinks?: Array<{model, via, limit?}>` (`via` is a `ref` column of `model` pointing here). `applyQuery` (`:1231`) and `selectAppRows` attach `row.$expand.<column>` (the target row, or `null`, one batched `getKvMany` per column) and `row.$backlinks["<model>.<via>"]` as `{rows, hasMore}`. Backlinks are limited per parent row (default 20, max 100), not through `listAppRows` and its caps: for each parent, page the `via` index prefix with `listLiveKeys`, point-read and re-check the rows, skip false positives until `limit + 1` verified rows or the prefix end, and set `hasMore` from the extra verified row. A `swarm:task` expansion returns `{id, title, status, agentId, updatedAt}` only when the caller passes the task read check, else `{id}`.

**File**: `src/tools/app-rows.ts`, `src/tools/app-get.ts` (registers `app-query`)
**Changes**: same two options on `app-rows-list` and `app-query`.

#### Multi-replica behaviour

`expand` and `backlinks` are reads with no state. `onDelete` runs in the delete's database transaction. The in-process model lock is the same limit as today.

#### Rollout and rollback

- Rollout: additive kind; existing definitions parse unchanged.
- Rollback: an app saved with a `ref` column fails parse after a revert and shows the existing "definition needs repair" state (`definitionNeedsRepair`). Before reverting, list apps with `ref` columns and patch them to `string` (values are already strings).

### Success Criteria:

#### Automated Verification:
- [ ] Schema: `bun test src/tests/app-ref-columns.test.ts` (new: `to` must exist; `onDelete` refused on `swarm:task`; `nullify` refused on a required ref; a dangling ref is refused on write; a ref over 128 characters or outside `[A-Za-z0-9_-]` is refused; a bundle import with a dangling app ref returns 400 `invalid bundle rows` and creates no app; an imported `swarm:task` ref to a missing task imports with a warning)
- [ ] onDelete: `bun test src/tests/app-ref-columns.test.ts` (restrict blocks, nullify clears and emits `app.row.updated`, two concurrent cross-deletes finish; with `ONDELETE_NULLIFY_MAX` lowered to 3 in the test, a delete with 4 dependents aborts and changes nothing, and restrict still finds a dependent when `listAppRows` caps are lowered below it; with index rows for 21 colliding false positives inserted directly ahead of one real dependent, restrict still refuses and nullify still clears it; with `ONDELETE_NULLIFY_MAX` at 3, 5 false positives plus 3 real dependents nullify all 3)
- [ ] Query: `bun test src/tests/app-query-expand.test.ts` (new: `expand`, `backlinks` with per-parent limit and `hasMore`, false-positive index rows inserted directly ahead of real children neither count toward `limit` nor set `hasMore`, `swarm:task` expansion hidden from a caller without task read)
- [ ] Typegen: `bun run check:script-types`
- [ ] Gates: `bun run check:local && bun run check:unit-test-allowlist && bun run docs:openapi`

#### Automated QA:
- [ ] Through MCP on a local API: create `customers` and `invoices` (ref `customer`), insert two invoices, call `app-rows-list` on `customers` with `backlinks`, and check both invoices come back under `$backlinks["invoices.customer"]`.

#### Manual Verification:
- [ ] A dashboard app table with a `ref` column still renders (as the id string).

**Implementation Note**: After this phase, pause for manual confirmation.

---

## Phase 3: actions

Depends on Phase 1 for the origin guard.

### Overview

Deliverable: actions with typed `params` and a `validate` rule checked before run; `runAction` callable from scripts with the script owner's permission; built-in `swarm:task.cancel` and `swarm:task.reopen`.

### Changes Required:

#### 1. Typed params and validate
**File**: `src/apps/definition.ts`
**Changes**: every `AppActionDefSchema` variant (`:388`) gains `params?: Record<name, {kind, required?, enum?, to?}>` (kinds: the scalar kinds plus `ref`) and `validate?: WaitFilter` (object or string form over `{input, caller}`).

**File**: `src/apps/action-runner.ts`
**Changes**: before the kind branch (`:61`), check `input` against `params` (unknown keys refused, `ref` resolved like a column) and run `validate`. A failure returns `400 {error: "invalid action input", issues}`, the shape the route already documents (`src/http/apps.ts:817`). Actions without `params` keep today's free-form input.

#### 2. runAction from scripts
**File**: `src/tools/app-action-run.ts`
**Changes**: allow `callOrigin === "script-sdk"` (`:47`), keep extensions refused. The `app.use` check (`:50-56`) already runs on `info.agentId`, which for a script call is the run's owning agent. Before running: `checkOrigin(provenance.objectChain, "action:<appId>/<name>")` from Phase 1.

**File**: `src/apps/action-runner.ts`
**Changes**: script actions forward the caller's `objectChain` and `depth` plus the action's own identity into `runSavedScriptAsAgent` provenance (`:117-123`, which passes only `sourceScriptRunId` today).

**File**: `src/scripts-runtime/sdk-allowlist.ts`, `src/scripts-runtime/types/swarm-sdk.d.ts`
**Changes**: `app_actionRun: "app-action-run"` and `task_actionRun: "task-action-run"` (`:213` block). SDK methods are flat keys on `ctx.swarm`, so scripts call `ctx.swarm.app_actionRun({appId, action, input})`. There is no nested `ctx.swarm.app.*` namespace: `ctx.swarm` is a Proxy that returns a tool caller for any unknown string key (`src/scripts-runtime/swarm-sdk.ts:917-925`), so `ctx.swarm.app` is a function and `ctx.swarm.app.actionRun` is undefined. Typegen (`src/apps/script-types.ts`) emits an input type per action from its `params` for callers to annotate with; no wrapper method.

#### 3. Built-in task actions
`app-action-run` cannot carry them: its input requires `appId` and `action` must match `AppNameSchema` (no `:` or `.`) (`src/tools/app-action-run.ts:20-23`), and the tool is admitted on `app.use` (`rbac: {permission: "app.use"}`), which a task-only caller may lack.

**File**: `src/apps/builtin-actions.ts` (new), `src/tools/task-action-run.ts` (new)
**Changes**: a `task-action-run` tool with input `{action: "swarm:task.cancel" | "swarm:task.reopen", input}` and `rbac: {ungated: "checks task.cancel.own|any or task.reopen.any per task"}`. `swarm:task.cancel` (`params: {task: {kind:"ref", to:"swarm:task", required:true}, reason?: string}`) calls `cancelTask`; `swarm:task.reopen` (`params: {task, agentId?, unassign?}`) calls `reopenTask` (`src/be/db/tasks/reopen.ts:46`), the path behind `POST /api/tasks/:id/reopen`, with `originChain: [...callerChain, "action:swarm:task.reopen"]` (Phase 1, task creation) so the reopened row carries the chain. Authorization is the task verbs only, never app permissions. Params, `validate` and `checkOrigin(chain, "action:swarm:task.<verb>")` go through the same helpers as app actions. Script callers are allowed, extensions refused, as for `app-action-run`. `swarm:task.retry` per Decision 3.

#### 4. Docs and API surface
**File**: `docs-site` app guide and workflow triggers guide, `MCP.md`, `openapi.json`
**Changes**: document `params`, `validate`, `app_actionRun`, `task_actionRun`, the built-in actions, `ref`, `expand`/`backlinks` and the new trigger names; regenerate with `bun run docs:openapi`.

#### Multi-replica behaviour

`runAction` is a synchronous call on the replica that receives it; the chain rides on the run token, so the guard holds on any replica.

#### Rollout and rollback

- Rollout: actions without `params` behave as today. The script path opens only for `app.use` holders, the same gate agents pass now.
- Rollback: `AppActionDefSchema` variants are plain `z.object`s (`src/apps/definition.ts:388-408`), so after a revert `params` and `validate` are silently stripped and the action runs with no validation. Before reverting, list apps whose actions declare `params` or `validate` and remove those actions with `app-patch` (re-add them after the fix ships). Scripts that call `app_actionRun` or `task_actionRun` then fail with "unknown SDK method".

### Success Criteria:

#### Automated Verification:
- [ ] Params and validate: `bun test src/tests/app-action-params.test.ts` (new: missing required, wrong kind, dangling ref, failing `validate` each return 400 with issues and run nothing)
- [ ] Script path: `bun test src/tests/app-action-run-tool.test.ts` (extend: a script calling flat `ctx.swarm.app_actionRun` runs as its owner; `typeof ctx.swarm.app.actionRun` is `"undefined"` (`ctx.swarm.app` itself is a Proxy tool caller, not undefined); an owner without `app.use` is refused; an extension is still refused; an action that calls itself is refused as "already in chain")
- [ ] Built-ins: `bun test src/tests/app-builtin-task-actions.test.ts` (new: through `ctx.swarm.task_actionRun`, an owner with `task.cancel.own` and no `app.use` on any app cancels its own task; one without the task verb is refused; reopen needs `task.reopen.any`; a workflow on `swarm:task.updated` with `where: {"after.status": "failed"}` that calls `swarm:task.reopen`, with the same task failing twice, starts one reopening run and skips the second as "already in chain"; `app-action-run` with a `swarm:` name is still refused by its schema)
- [ ] Rollback guard: the same test parses a definition with `params` through the pre-change schema shape and asserts the keys vanish, documenting why the rollback step removes those actions
- [ ] SDK types: `bun run check:script-types`
- [ ] Gates: `bun run check:local && bun run check:unit-test-allowlist && bun run docs:openapi`

#### Automated QA:
- [ ] End to end on a local API: app `triage` with model `issues` and action `close_issue` (`params: {issue: {kind:"ref", to:"issues", required:true}, reason: {kind:"string", required:true}}`, `validate: {"input.reason": ...}`; `reason` is declared because unknown keys are refused before `validate` runs); a workflow on `app.row.updated` with `where: {"after.status": "stale"}` runs a script node that calls `ctx.swarm.app_actionRun({appId, action: "close_issue", input})`, whose script patches the same row. Check: one workflow run, one action run, the row closed, and the second-hop event skipped with reason "already in chain".

#### Phase 3 implementation notes (deviations from the plan)

- Tests: Rule 1 of `scripts/unit-test-allowlist.txt` refuses new unit tests that import API code, and every Phase 3 path is reachable over HTTP and MCP, so `app-action-params.test.ts` and `app-builtin-task-actions.test.ts` became the black-box scenario `scripts/e2e/scenarios/app-actions-typed.ts`. The existing script-origin test in `app-action-run-tool.test.ts` now admits scripts and covers an owner without `app.use` (an in-process policy swap). The rollback guard is `src/tests/app-action-rollback-guard.test.ts` (zod only).
- The origin guard runs in `runAppAction`, so the REST route and the MCP tool share it. It reads the script run token's chain only, not the calling agent's task chain: a Phase 1 test keeps an action task's agent free to call that action again. A refusal is `409 {error: "origin guard: <reason>"}` on REST and a tool error on MCP.
- A string `validate` is compiled when the app is saved (`parseAppDefinition`), like a trigger's `where`.
- `swarm:task.cancel` reuses the `cancel-task` handler. For an agent the gate is `task.cancel.any` (lead or creator): `task.cancel.own` passes every agent in `src/rbac`, so it cannot be the gate. `task-action-run` is registered on the agent MCP server only.
- A tool refusal reaches a script as `{success: false, message}`, not a throw.
- Typegen emits one `ActionInputs` interface per app namespace (`App_<Name>.ActionInputs["<action>"]`) instead of a named type per action.
- Automated QA: the workflow matches `changed: ["status"]`, not `where: {"after.status": "stale"}`. The action's own write sets `closed`, which a `stale` filter would never match, so the second hop would stop on the filter and the guard would go untested.
- `app-action-status` stays out of the SDK: `app_actionRun` takes `waitSeconds`.

#### Manual Verification:
- [ ] Taras runs one built-in action (`swarm:task.cancel`) from a script against a throwaway task and confirms the result.

**Implementation Note**: After this phase, pause for manual confirmation.

---

## Decisions for Taras

1. **Delivery guarantee.** In-process dispatch after commit loses the event if the API crashes in the gap between commit and dispatch. That holds with one replica too: a single replica can crash. GitHub and Jira triggers accept the same loss today, and the gap is milliseconds. A durable outbox table plus a leased dispatcher removes it, at the cost of a table, a poller and a lease. **Recommendation: in-process now**, because an occasional lost event on a crash is acceptable for the v1 use cases (triage, notifications, status follow-ups). Build the outbox when a workflow appears that must not miss a change (billing, compliance, an external system kept in sync).
2. **`runAs`.** Event runs already act as the workflow's creator and store that decision on the run (`src/workflows/run-principal.ts:16-33`). **Recommendation: no new field.** Add one only when a real workflow needs an owner other than its creator.
3. **`swarm:task.retry`.** No task retry primitive exists; reopen already returns a failed task to the queue in place. **Recommendation: ship `cancel` and `reopen` only**, and drop `retry` rather than invent "copy the task" semantics.
4. **`onDelete`.** `cascade` deletes across models under several locks and can wipe a lot from one click. **Recommendation: `restrict` and `nullify` only in v1**, default `restrict`. `nullify` is refused on a `required` ref (a required value cannot be `null`), and a `nullify` delete aborts when it would touch more than `ONDELETE_NULLIFY_MAX` rows (Phase 2 item 2).
5. **Sync writes.** A sync pass can write thousands of rows, but "a synced Linear issue changed status" is a core use case. **Recommendation: emit for sync writes**, only when a value changed, with `origin.kind: "sync"` matchable in `where`, and the per-workflow rate cap as the brake. The brake only holds with the cap rechecked inside the run-creation transaction (Phase 1 item 4, `src/workflows/engine.ts`); the pre-check alone lets concurrent sync events overshoot it.

---

## Appendix

- **Follow-up plans**: outbox delivery (if Decision 1 flips), more built-in record types (`swarm:page`, `swarm:agent`), action log as data.
- **Derail notes**: the per-model mutation lock (`src/apps/row-store.ts:74`) and the realtime UI ping are in-process too; both need a shared lock or bus before the chart allows a second API replica, independent of this epic. Trigger names mix styles (`github.issue.opened` vs `swarm:task.updated`); the `swarm:` prefix was chosen to match `ref to: "swarm:task"`.
- **References**:
  - Research: `thoughts/taras/research/2026-10-10-swarm-building-blocks-ontology.md` section 8
  - Epic: Epics app, slug `ontology`

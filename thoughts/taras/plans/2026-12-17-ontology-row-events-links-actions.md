---
date: 2026-12-17
author: taras
topic: "Ontology: row events, links and typed actions (tasks as the first built-in record type)"
status: draft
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
| 4 | Tasks emit status-change events, but triggers cannot listen | **Correct, with detail.** Tasks emit one bus event per terminal transition (`task.completed`, `failed`, `cancelled`, `skipped`, `superseded`, `reopened`, `created`, `unassigned`), not one per status change. Trigger names are a closed `z.enum` of GitHub, Jira, Azure DevOps and Slack names. Every status change does write one `task_status_change` log row (15 sites). | Emits `src/be/db/tasks/write.ts:519-535` (after commit), `src/be/db.ts:2579`; names `src/types.ts:3409-3425`, enum at `src/types.ts:3498`; log sites `src/be/db/tasks/write.ts` (9), `src/be/db.ts` (5), `src/be/db/tasks/slack-fold.ts` (1); log writer `src/be/db.ts:1759-1785` |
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
- An action declares `params` (with `ref` kinds) and `validate`. A bad call fails with 400 and issues before anything runs. A script calls `ctx.swarm.app.runAction({appId, action, input})` with the script owner's permission. `swarm:task.cancel` and `swarm:task.reopen` run through the same path.

Verify with the per-phase tests below plus one end-to-end walkthrough in Phase 3.

## What We're NOT Doing

- Swarm-wide object types (lifting models out of one app). Refs point inside one app, or at `swarm:task`.
- Other built-in record types (page, agent, memory, file). The `swarm:` prefix leaves room.
- Durable outbox or multi-replica delivery (Decision 1).
- `onDelete: "cascade"` (Decision 4).
- A new `runAs` field on workflows (Decision 2).
- Row- or field-level security, action log as data, propose-then-apply (research 8.4 items 4 to 6).
- `wait` nodes on row events. They would work by name, but they listen per process and are not part of this epic.
- A ref picker or link chip in the dashboard. A `ref` cell renders as its id string in v1.

## Implementation Approach

- Emit after commit, in process, on the replica that wrote. `handleEventTrigger` reads workflows from the database and dedups by `delivery_id`, so this is the same guarantee GitHub and Jira triggers have today.
- One loop guard for triggers and actions: the origin chain rides on the existing `objectChain` provenance for scripts, and on a new `workflow_runs.originChain` column for runs. Tasks inherit it through `workflowRunId`.
- Tasks get one event, `swarm:task.updated`, hooked at the single log writer every status change already goes through, not at 15 call sites.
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
  delivery_id,                    // rows: `${appId}:${model}:${rowId}:${after?.updatedAt ?? deletedAt}:${op}`; tasks: the task_status_change log row id
}
```

### Changes Required:

#### 1. Row event emitter
**File**: `src/apps/row-events.ts` (new, beside `src/apps/realtime-events.ts`)
**Changes**: `queueRowEvent(...)` computes `changed` and registers `getStorage().afterCommit(() => workflowEventBus.emit(...))`. It skips an `updated` event whose `changed` is empty (a no-op sync pass). Origin comes from `options.actor` (`src/apps/row-store.ts:41-55`) plus `getCurrentRunProvenance()` for `runId` and `chain`.

**File**: `src/apps/row-store.ts`
**Changes**: call `queueRowEvent` in `createRowUnlocked` (`:322`), the create loop of `createAppRows` (`:380-391`), `patchPreparedRowsUnlocked` (`:750-786`, which already holds `existing` as `before`), and `deleteAppRows` (`:897-918`, which already reads each row). Do not emit from import (`writeImportedAppRows`), schema migration (`writeAppRowForMigrationUnlocked`, `rebuildAppColumnIndexUnlocked`) or `purgeAppRows`: those are snapshots or app deletion, not record changes.

#### 2. Task event
**File**: `src/be/db.ts`
**Changes**: in `createLogEntry` (`:1759`), when `eventType === "task_status_change"` and the insert succeeded, register an `afterCommit` hook that reads the task and emits `swarm:task.updated` with `before: {status: oldValue}`, `after: <task summary>`, `changed: ["status"]`, `delivery_id: <log row id>`. Origin: `task.workflowRunId` resolves the chain (item 4). One hook covers all 15 status-change sites. Keep the existing per-status events: `resume.ts`, deferred waits and the Slack relay use them.

#### 3. Trigger schema and matcher
**File**: `src/types.ts`
**Changes**: add `app.row.created`, `app.row.updated`, `app.row.deleted`, `swarm:task.updated` to `WORKFLOW_EVENT_TRIGGER_NAMES` (`:3409`). This also wires the bus listener (`src/workflows/index.ts:64-77`). Extend `EventTriggerMatchSchema` (`:3431`) with `appId` (string), `model` (string), `changed` (string array, any-of) and `where` (wait-filter object or string form). `eventTriggerMatchFields` (`:3452`): `app.row.*` allows `appId, model, changed, where` and requires `appId`; `swarm:task.updated` allows `changed, where`.

**File**: `src/workflows/event-trigger-match.ts`
**Changes**: compare `appId`/`model` exactly, `changed` as overlap, and `where` through `src/workflows/wait-filter.ts` against the whole payload.

**File**: `src/workflows/validation.ts` (or wherever triggers are checked on save)
**Changes**: an `app.row.*` trigger saves only when the workflow's creator holds `app.use` on `match.appId`. Without that, a workflow could read rows of an app its author cannot see. A `swarm:task.updated` trigger needs the creator to be a lead, or a `where` that pins `after.agentId` or `after.requestedByUserId` to someone the creator may read. Exact rule: confirm against `src/rbac` during the build.

#### 4. Loop guard and rate cap
**File**: `src/be/migrations/445_workflow_run_origin_chain.sql` and `src/be/migrations/postgres/445_workflow_run_origin_chain.sql` (both new)
**Changes**: `ALTER TABLE workflow_runs ADD COLUMN originChain TEXT` (JSON array, null for runs not started by an ontology event). Server-set, never from `triggerData`, the same rule migration 133 applied to `triggerType`.

**File**: `src/workflows/origin-guard.ts` (new)
**Changes**: `checkOrigin(chain, self)`: refuse when `chain.length >= 3` or `chain.includes(self)` (`self` = `workflow:<id>` or `action:<appId>/<name>`). `eventRunsInLastMinute(workflowId)` over `idx_workflow_runs_workflow_started`, with `triggerType = 'event'`. Cap: 30 per workflow per minute, overridable by the swarm config key `ONTOLOGY_EVENT_RUNS_PER_MINUTE`.

**File**: `src/workflows/triggers.ts`
**Changes**: in `handleEventTrigger` (`:336`), for the four new names only: run `checkOrigin` and the cap before `startWorkflowExecution`, log a skip with the reason, and pass `originChain: [...payload.origin.chain, "workflow:<id>"]` in the start options. A 5-second per-event-name cache of `getWorkflowsByEventName` keeps a 10k-row sync pass from doing 10k reads (`shortcut:` comment, drop it when a workflow write busts the cache).

**File**: `src/workflows/engine.ts`, `src/workflows/executors/swarm-script.ts`
**Changes**: persist `originChain` on the run. The `swarm-script` node passes `objectChain: run.originChain, depth: run.originChain.length` next to `sourceStepId` (`swarm-script.ts:162`), so rows the script writes carry the chain.

**File**: `src/apps/row-events.ts`, `src/be/db.ts`
**Changes**: an agent write with `X-Source-Task-Id` resolves `task.workflowRunId` to `run.originChain`, so a workflow that creates a task whose agent writes the row is still caught.

#### Multi-replica behaviour

Today the chart pins one API replica. With more than one: the event fires on the replica that committed the write, and `handleEventTrigger` reads workflows and dedups from the database, so each write starts each matching workflow once. The rate cap and the origin chain are in the database or on the run token, so they hold across replicas. Two gaps remain, both present today for every event: a crash between commit and emit loses the event (Decision 1), and `wait` nodes listen per process. The per-model mutation lock is in-process (`src/apps/row-store.ts:74`); this phase does not change that.

#### Rollout and rollback

- Rollout: the emit is free when no workflow subscribes (one cached read per name). No flag needed; the new trigger names do nothing until someone saves a workflow with them.
- Rollback: revert the PR. Migration 445 adds a nullable column and stays. Saved workflows with the new names fail schema parse after a revert, so disable them first (`list-workflows`, filter by `eventName`).

### Success Criteria:

#### Automated Verification:
- [ ] Row events: `bun test src/tests/app-row-events.test.ts` (new: create, patch, delete emit once each with correct `before`, `after`, `changed`; a no-op patch emits nothing; a rolled-back transaction emits nothing; import and purge emit nothing)
- [ ] Task events: `bun test src/tests/task-updated-event.test.ts` (new: one `swarm:task.updated` per status change, `delivery_id` equals the log row id)
- [ ] Triggers: `bun test src/tests/workflow-triggers-v2.test.ts` (extend: `appId`, `model`, `changed`, `where` matching; `app.row.*` without `appId` rejected on save)
- [ ] Guard: `bun test src/tests/ontology-origin-guard.test.ts` (new: a workflow that patches its own trigger row runs once and the second hop is skipped as "already in chain"; a chain of 3 distinct workflows stops at the third; 31 events in a minute start 30 runs)
- [ ] Principal unchanged: `bun test src/tests/workflow-script-principal.test.ts`
- [ ] Postgres parity: `bun run test:storage:postgres`
- [ ] Gates: `bun run check:local && bun run check:unit-test-allowlist`

#### Automated QA:
- [ ] On a local API: create an app with model `issues`, save a workflow on `app.row.updated` with `where: {"after.status": "needs-repro"}`, patch a row through `app-row-patch`, and confirm with `GET /api/workflow-runs?workflowId=<id>` that one run exists with `triggerType: "event"` and the row in its trigger data.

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
**Changes**: add `ref` to `ColumnKindSchema` (`:25`), keep it out of `ScalarColumnKindSchema` (`:31`) for user config and element props. `ColumnDefSchema` (`:166`) gets `to` and `onDelete`, valid only for `ref`. Definition check: `to` names a model of the same app or `swarm:task`; `onDelete` is not allowed for `swarm:task` (tasks are not deleted by app writes). `isValidColumnValue` (`:135`): a `ref` value is a non-empty string. Write-time existence check in `prepareValues` for app refs (one `getKvMany` per batch); `swarm:task` refs check `getTaskById` existence only.

**File**: `src/apps/row-store.ts`
**Changes**: `isIndexed` (`:112`) returns true for `ref`, so `backlinks` and `onDelete` are index reads.

**File**: `src/apps/schema-migrate.ts`
**Changes**: `string -> ref` keeps values that resolve and reports the rest as issues; `ref -> string` is free. Adding a `ref` column rebuilds its index (existing `rebuildAppColumnIndexUnlocked`).

**File**: `src/apps/script-types.ts`
**Changes**: typegen maps `ref` to `string`, with a doc comment naming the target.

#### 2. onDelete
**File**: `src/apps/row-store.ts`
**Changes**: `deleteAppRows` (`:886`), for each model of the app with a `ref` to the deleted model: `restrict` refuses the delete with a validation issue naming the referencing rows; `nullify` patches those rows to `null` in the same transaction. The other model's lock is taken in sorted model-name order first, the same order `purgeAppRows` uses (`:954-973`), so two deletes cannot deadlock. Nullified rows emit `app.row.updated` through Phase 1.

#### 3. expand and backlinks
**File**: `src/http/apps.ts`
**Changes**: `AppQueryDefSchema` (`src/apps/definition.ts:374`) gains `expand?: string[]` (ref columns of the model) and `backlinks?: Array<{model, via, limit?}>` (`via` is a `ref` column of `model` pointing here). `applyQuery` (`:1231`) and `selectAppRows` attach `row.$expand.<column>` (the target row, or `null`) and `row.$backlinks["<model>.<via>"]` (rows, default 20, max 100), one batched read per column. A `swarm:task` expansion returns `{id, title, status, agentId, updatedAt}` only when the caller passes the task read check, else `{id}`.

**File**: `src/tools/app-rows.ts`, `src/tools/app-get.ts` (registers `app-query`)
**Changes**: same two options on `app-rows-list` and `app-query`.

#### Multi-replica behaviour

`expand` and `backlinks` are reads with no state. `onDelete` runs in the delete's database transaction. The in-process model lock is the same limit as today.

#### Rollout and rollback

- Rollout: additive kind; existing definitions parse unchanged.
- Rollback: an app saved with a `ref` column fails parse after a revert and shows the existing "definition needs repair" state (`definitionNeedsRepair`). Before reverting, list apps with `ref` columns and patch them to `string` (values are already strings).

### Success Criteria:

#### Automated Verification:
- [ ] Schema: `bun test src/tests/app-ref-columns.test.ts` (new: `to` must exist; `onDelete` refused on `swarm:task`; a dangling ref is refused on write)
- [ ] onDelete: `bun test src/tests/app-ref-columns.test.ts` (restrict blocks, nullify clears and emits `app.row.updated`, two concurrent cross-deletes finish)
- [ ] Query: `bun test src/tests/app-query-expand.test.ts` (new: `expand`, `backlinks` with limit, `swarm:task` expansion hidden from a caller without task read)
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
**Changes**: `app_actionRun: "app-action-run"` (`:213` block), so scripts call `ctx.swarm.app.actionRun({appId, action, input})`. A typed per-app helper through the existing `App_<Name>` typegen (`src/apps/script-types.ts`) maps `params` to an input type.

#### 3. Built-in task actions
**File**: `src/apps/builtin-actions.ts` (new)
**Changes**: `swarm:task.cancel` (`params: {task: {kind:"ref", to:"swarm:task", required:true}, reason?: string}`) calls `cancelTask`; `swarm:task.reopen` (`params: {task, agentId?, unassign?}`) calls the reopen path behind `POST /api/tasks/:id/reopen`. Each checks the existing RBAC verbs (`task.cancel.own|any`, `task.reopen.any`) for the caller, never app permissions. `app-action-run` resolves a `swarm:`-prefixed `action` with no `appId` to these. `swarm:task.retry` per Decision 3.

#### 4. Docs and API surface
**File**: `docs-site` app guide and workflow triggers guide, `MCP.md`, `openapi.json`
**Changes**: document `params`, `validate`, `actionRun`, the built-in actions, `ref`, `expand`/`backlinks` and the new trigger names; regenerate with `bun run docs:openapi`.

#### Multi-replica behaviour

`runAction` is a synchronous call on the replica that receives it; the chain rides on the run token, so the guard holds on any replica.

#### Rollout and rollback

- Rollout: actions without `params` behave as today. The script path opens only for `app.use` holders, the same gate agents pass now.
- Rollback: revert. Definitions with `params`/`validate` fail parse after a revert; strip those keys first. Scripts that call `actionRun` fail with "unknown SDK method".

### Success Criteria:

#### Automated Verification:
- [ ] Params and validate: `bun test src/tests/app-action-params.test.ts` (new: missing required, wrong kind, dangling ref, failing `validate` each return 400 with issues and run nothing)
- [ ] Script path: `bun test src/tests/app-action-run-tool.test.ts` (extend: a script call runs as its owner; an owner without `app.use` is refused; an extension is still refused; an action that calls itself is refused as "already in chain")
- [ ] Built-ins: `bun test src/tests/app-builtin-task-actions.test.ts` (new: cancel and reopen respect `task.cancel.*` and `task.reopen.any`)
- [ ] SDK types: `bun run check:script-types`
- [ ] Gates: `bun run check:local && bun run check:unit-test-allowlist && bun run docs:openapi`

#### Automated QA:
- [ ] End to end on a local API: app `triage` with model `issues` and action `close-issue` (`params: {issue: ref issues}`, `validate: {"input.reason": ...}`); a workflow on `app.row.updated` with `where: {"after.status": "stale"}` runs a script node that calls `actionRun("close-issue")`, whose script patches the same row. Check: one workflow run, one action run, the row closed, and the second-hop event skipped with reason "already in chain".

#### Manual Verification:
- [ ] Taras runs one built-in action (`swarm:task.cancel`) from a script against a throwaway task and confirms the result.

**Implementation Note**: After this phase, pause for manual confirmation.

---

## Decisions for Taras

1. **Delivery guarantee.** In-process emit after commit loses the event if the API crashes in the gap, the same as GitHub/Jira triggers today. A durable outbox table plus a leased dispatcher removes that, at the cost of a table, a poller and a lease. **Recommendation: in-process now**, outbox only when the chart allows more than one API replica.
2. **`runAs`.** Event runs already act as the workflow's creator and store that decision on the run (`src/workflows/run-principal.ts:16-33`). **Recommendation: no new field.** Add one only when a real workflow needs an owner other than its creator.
3. **`swarm:task.retry`.** No task retry primitive exists; reopen already returns a failed task to the queue in place. **Recommendation: ship `cancel` and `reopen` only**, and drop `retry` rather than invent "copy the task" semantics.
4. **`onDelete`.** `cascade` deletes across models under several locks and can wipe a lot from one click. **Recommendation: `restrict` and `nullify` only in v1**, default `restrict`.
5. **Sync writes.** A sync pass can write thousands of rows, but "a synced Linear issue changed status" is a core use case. **Recommendation: emit for sync writes**, only when a value changed, with `origin.kind: "sync"` matchable in `where`, and the per-workflow rate cap as the brake.

---

## Appendix

- **Follow-up plans**: outbox delivery (if Decision 1 flips), more built-in record types (`swarm:page`, `swarm:agent`), action log as data.
- **Derail notes**: the per-model mutation lock (`src/apps/row-store.ts:74`) and the realtime UI ping are in-process too; both need a shared lock or bus before the chart allows a second API replica, independent of this epic. Trigger names mix styles (`github.issue.opened` vs `swarm:task.updated`); the `swarm:` prefix was chosen to match `ref to: "swarm:task"`.
- **References**:
  - Research: `thoughts/taras/research/2026-10-10-swarm-building-blocks-ontology.md` section 8
  - Epic: Epics app, slug `ontology`

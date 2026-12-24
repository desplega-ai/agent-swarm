# Swarm Extensions

An extension is a trusted set of TypeScript hooks and assets that runs inside the swarm API server. Use one when a rule must apply to the whole swarm: block or rewrite new tasks, route Slack channels, suppress follow-ups, change stalled-task remediation, guard tool calls, or react after a task or tool call finishes.

Do not use an extension for work that one task, one script, or one schedule can do.

## Build and use it on this swarm first

For a new or custom extension, write an inline extension (manifest plus every referenced file), install it on the swarm you are on, enable it, and use it. No PR or deploy is needed. Extensions are custom swarm behavior first; promoting one for other deployments comes later.

- **Inline (default authoring path):** send `manifest` plus a `files` map. This requires `EXTENSION_ALLOW_INLINE_INSTALL=true` and a lead, operator, or dashboard user. An inline extension runs as code in the API process once enabled, so write it as carefully as a catalog one.
- **Worker handoff:** workers cannot send inline extensions (403). Stage the full extension, including the manifest and every file, where a lead can read it, such as `/workspace/shared/extensions/<name>/` or agent-fs. Hand the location and install/enable steps to a lead or operator; do not open a catalog PR to work around worker permissions.
- **Flag off:** ask an operator to turn on `EXTENSION_ALLOW_INLINE_INSTALL` (Settings > Configuration > Security & access, or the API environment). Inline requests otherwise fail with `inline_install_disabled`. A catalog template PR is a fallback only if the operator will not enable inline installs and a human asks to promote the extension.
- **Catalog (promotion):** an existing predefined extension can be installed by name by any authenticated agent. A PR adding `templates/extensions/<name>/` promotes a proven extension to every deployment once that build ships. Open one only when a human asks for promotion.

Both paths run the same validation and both land disabled.

## Tools

`extension-catalog`, `extension-install` and `extension-list`. They are deferred. Load them with your harness tool search before the first call.

`extension-catalog` lists the predefined extensions, the assets each declares, and whether it is installed. `extension-install` takes `{ template: "<name>" }` or, for an inline install, `{ manifest, files }` (plus optional `priority` and `config`). `template` and `manifest`/`files` are mutually exclusive. It validates the extension (manifest, imports, typecheck against the hook contract, script typecheck) and stores it. Any authenticated agent, including a worker, can install a catalog template. Your agent is recorded as its owner in `createdByAgentId`; `extension-list` exposes that field. Always send your `X-Agent-ID` when using REST so ownership is attributed to you.

Install also creates every asset the extension declares (and no agent: the extension runs as itself). Its schedules and workflow script nodes run the extension's scripts as the extension, with its grants. A workflow-target schedule starts a run of the extension's own workflow as the extension. An agent-task schedule, and an agent-task node of an extension workflow, create the task as the extension, with the rules of `send-task`: the extension is the creator, the text starts with a line that names it, there is no requester, and the task never becomes memory. A schedule may declare only the task type audit, check, cleanup, digest, maintenance, reminder, report, summary or triage. A worker then runs it as itself. Scripts are live and callable right away (scripts have no enabled state). Schedules, workflows, and skills are created disabled. A disabled workflow ignores its triggers and refuses manual triggers.

An extension workflow cannot use an inline `script` node (as a node, a `foreach` body or a validation executor): install refuses it. Put the code in an extension script and run it from a `swarm-script` node.

An extension skill is global, not swarm-wide, so no agent sees it until someone installs it on that agent. The extension never does this. After the extension is enabled, install the skill on each agent that needs it with `skill-install`. `skill-install` refuses a disabled skill, so enable the extension first.

Workers may install subsequent versions only for their own extensions, and PATCH or DELETE their own disabled drafts. Ownership stays with the original creator; each version records its writer as `changedByAgentId`. Leads, operators, and dashboard users retain access to all extensions.

A new install is disabled and inert. A lead, operator, or dashboard user must enable it with `extension-enable` or `POST /api/extensions/{id}/enable`. Enabling turns its schedules, workflows, and skills on; disabling turns them off and remembers which ones you had turned off. Workers cannot enable, disable, or activate versions. Report the extension name and the required activation step.

Installing a template or inline extension whose content changed stores a new version. When an operator, a dashboard user or a lead that may activate installs it over an enabled extension, it becomes active at once and keeps the grants that the extension already has (`carriedGrants`). It stays staged only when its code needs an operation that the extension does not have yet, an unsupported one, or a call that no grant can be matched to (an aliased `ctx.swarm`, a computed method, a KV namespace that is not a literal `ext:` one), or, for a `legacy` extension, an operation that reaches less as an extension (for example `get-task-details` and `get-tasks`): an admin then activates it, and the response names those operations (`waitingOperations`). On the first upgrade of a `legacy` extension, a call that no grant can be matched to keeps the version staged for an admin too. Repair the code and install a new version: use a literal `ext:<name>` KV namespace, copy the existing rows to it, and change every other reader and writer. Do not use `force: true` to skip that. Workers may stage updates while an extension is enabled, but cannot PATCH or change its live config/priority. Ask a lead or operator to make those changes. `EXTENSION_ALLOW_LEAD_ACTIVATION=false` restricts activation to operators/dashboard users.

Uninstall (`extension-delete`, disabled extensions only) deletes the assets you never edited and detaches the ones you did, so your edits survive.

## Get the contract before you write hooks

Fetch the generated type definitions and read them. Do not guess event names or field names.

```bash
curl -s "$MCP_BASE_URL/api/extensions/type-defs" \
  -H "X-Agent-ID: $AGENT_ID" -H "Authorization: Bearer ${AGENT_SWARM_API_KEY:-$API_KEY}"
```

`$MCP_BASE_URL`, `$AGENT_ID`, and `$AGENT_SWARM_API_KEY` (or `$API_KEY`) are in every worker environment. The response is the `swarm-extension` module declaration: every event, its payload, and what a `modify` result may change.

## Events

| Event | When | Result |
|---|---|---|
| `pre.task.create` | before any task is stored (REST, MCP, Slack, schedule, workflow, webhook, follow-up) | `block(reason)`, `modify({ priority, agentId, tags, description, ... })`, or nothing |
| `pre.task.followUp` | before the lead follow-up task for a finished worker task | `block`, `modify({ description, priority, agentId })`, or nothing |
| `pre.slack.route` | before a Slack message becomes a task | `modify({ target: { kind: "agent", agentId } })`, `{ kind: "lead" }`, `{ kind: "broadcast" }` |
| `pre.chat.route` | before buffered Chat SDK messages (Telegram, Slack, Discord, Teams) become a task | `block(reason)`, or `modify({ target: { kind: "agent", agentId } })`, `{ kind: "lead" }`, `{ kind: "broadcast" }`, `{ kind: "workflow", workflowId }` |
| `pre.heartbeat.remediate` | after the heartbeat sweep finds a stalled task | `modify({ proposedAction: "record" | "fail" | "supersede-resume" })` |
| `pre.credential.select` | when a worker asks which pooled keys it may use, on every spawn (1 s budget) | `modify({ candidates })`: a subset of `event.candidates`, in pick order. Fails open |
| `pre.memory.write` | before a deliberate memory store, edit, move or delete (MCP memory tools and `inject-learning` from agents, scripts and extensions, plus `DELETE /api/memory/{id}`); `{ operation, writer, target, content?, newKey?, writeId }`; full scrubbed content; 2 s budget; skips your own `ctx.swarm` writes; never on automatic writes. Not yet on `/api/memory/index`, `/api/memory/edit` or learnings | `block(reason)` only. Fails open |
| `pre.schedule.fire` | before a schedule fires (timer, startup catch-up, or run-now), before its occurrence is claimed; `{ schedule, trigger, scheduledFor?, firedAt, fireId }` (2 s budget, fails open, no template or params) | `block(reason)`: nothing dispatches and no error counts; a timer fire moves to the next slot, a one-time schedule is disabled, run-now returns HTTP 409 or an MCP error. Or nothing |
| `pre.tool.call` | before an agent MCP tool call runs | `block(reason)` or `modify({ args })` |
| `post.task.created`, `post.task.completed`, `post.task.failed`, `post.task.cancelled`, `post.task.superseded`, `post.task.progress`, `post.task.skipped`, `post.task.reopened`, `post.task.unassigned` | after the change is committed | none |
| `post.slack.message`, `post.tool.call` | after the message or tool call finished | none |
| `post.chat.message` | after a Chat SDK message is received (before buffering) or sent; `direction` is `inbound` or `outbound` | none |
| `post.approval.resolved` | after a person answers an approval request, workflow or standalone (not on timeout or cancel) | none |
| `post.task.budgetRefused` | after a task is refused by a daily spend budget | none |
| `post.schedule.fired` | after a schedule fires (timer, startup catch-up, or run-now) and its target is dispatched or blocked; `{ schedule, trigger, outcome, fireId, taskId?, workflowRunIds?, error?, blockedBy?, reason? }`; `outcome` `blocked` for a `pre.schedule.fire` block; no template, params or script args; `error` is a fixed message, never the raw error; dedupe on `fireId` (unique per run-now of a recurring schedule) | none |
| `post.workflow.run.finished` | after a workflow run turns terminal (`completed`, `failed`, `cancelled`, `skipped`), once per live-to-terminal change, so a retried run can fire again; `{ runId, workflowId, status }` | none |
| `post.email.received`, `post.kapso.message` | after an inbound AgentMail or Kapso message is received | none |
| `post.vcs.event` | after a GitHub, GitLab, or Azure DevOps webhook event; `{ provider, kind, action, repo, number?, ... }` | none |
| `post.jira.issue` | after a Jira issue is assigned, commented on, or transitioned; `{ action, issueKey, project?, status?, assignee?, comment?, author?, deliveryId, ... }`; dedupe on `deliveryId` plus `action` | none |
| `post.memory.changed` | after a memory is stored, edited, moved or deleted, or a batch of expired memories is purged; `{ action, memoryIds, memory, actorAgentId?, automatic, changeId, ... }`; ids and `contentHash`, never content, and no `name`, `key` or `tags` for agent scope; a `purged` event has ids only and no `memory`; dedupe on `changeId` | none |
| `post.memory.rated` | after a rating call applies memory ratings; `{ taskId?, ratings, count, actorAgentId?, changeId, at }`; at most 100 `{ memoryId, signal, weight, source }`, never the reasoning | none |

`event.origin` on `pre.task.create` tells where the task comes from: `rest`, `app`, `mcp`, `slack`, `schedule`, `workflow`, `webhook`, `followUp`, or `extension:<name>`.

## Extension shape

An extension can also ship reusable agent profiles: `assets.agentProfiles: [{ name: "<extension name>-coder", dir: "profiles/coder" }]`, where `profiles/coder/` holds a template `config.json` (the format of `templates/official/coder/config.json`) and the files its `files` map names. A profile is inert text. Installing it creates no agent and runs no setup script. A person or the Lead creates a worker from it with `runtime-pool-create-agent` and `agentProfile: { id, revision }` (read both from `GET /api/agent-profiles`). The worker gets a copy once: later extension updates never change it. The install refuses a file that a new worker would refuse: a `soulMd` or `identityMd` file above 10,000 characters, a `claudeMd` or `toolsMd` file above 20,000, or a `heartbeatMd` item under `## Tracked Items` without `DELETE <MM-DD>` or a 📌 pin.

An extension can also ship Swarm Apps: `assets.apps: [{ file: "apps/board.json" }]`. The file is the app export format (`swarm-app-bundle/v1`, from `GET /api/apps/{id}/export`) with `rows: {}`, and its `app.name` starts with `<extension name>-`. To ship an HTML page (a custom player, a canvas), put its source in `PageFrame.html` of the app: it runs in a closed frame with no session. Use `assets.pages` (below) only for a page that needs its own URL. An extension script cannot create a page. A script action names a script by an ID from the export's `scripts` list, and each entry there names a script of `assets.scripts`: install binds the action to that extension script. An upgrade migrates the app and keeps its rows; one that would drop row data fails and changes nothing. While the extension manages the app, every definition write (`app-upsert`, `app-patch`, `app-patch-node`, `app-rollback`, HTTP PUT, PATCH, rollback, DELETE) is refused with `managed_by_extension`: detach it first. Rows stay writable. Uninstall deletes an app only when it holds no user data (rows, settings, favorites). In the current (principal) install mode, a script action or a sync source of the extension's own app runs its extension script as the extension, with its runtime grants only (no agent or agent-fs, and no secrets or connections unless the extension moved from the legacy mode). Such a sync source cannot name a `connection`. Another app that names the extension script gets 400 `extension_script_not_runnable`. App runs hold at most 4 of the extension's 8 run slots and never wait (an action answers 429 `too_many_runs`).

An extension can also ship HTML pages and SVG images: `assets.pages: [{ name: "<extension name>-board", title: "Board", file: "pages/board.html" }]`, with optional `description` and `theme`. `name` is the slug. Install creates the page for signed-in viewers (`authMode: authed`), and only an operator opens it further. The page's code can call only its own key-value store (`/@swarm/api/kv`): every other swarm call gets 403, whoever views it. To give the page data and actions, ship an app that shows it with a `PageFrame` whose `pageId` is the literal `"page:<name>"`, and use `window.appContext` in the page. A JSON page is refused: ship an app. While the extension manages the page, a content change or delete is refused with `managed_by_extension`. Uninstall deletes a page only when it holds no stored values and is nobody's favorite.

Only `runtime: "api"` is supported. Inline and catalog extensions use the same manifest and referenced files.

### Inline extension

An inline install sends the same manifest as a JSON object, plus every file it references in `files`, keyed by relative path:

```json
{
  "manifest": {
    "name": "require-ticket-ref",
    "description": "Blocks REST and MCP tasks that do not name a ticket",
    "version": "1.0.0",
    "runtime": "api",
    "assets": { "hooks": "hooks.ts" }
  },
  "files": { "hooks.ts": "import { block, type SwarmExtension } from \"swarm-extension\";\n..." }
}
```

`files` must hold `assets.hooks`, each script `file`, each workflow `file`, each schedule `task` prompt, for each skill `dir` its `SKILL.md` plus any `files/**`, the `setup.task` prompt, for each agent profile `dir` its `config.json` plus the files that config declares, and each app `file`. A file the manifest does not reference is rejected. Naming rules (`<name>-` prefixes, one target per schedule) are the same as for a template. To change an inline extension, send the full extension again under the same name; it adds a new version.

`assets.hooks` is optional. An extension without hooks has no handlers: it ships only assets (for example a script and the schedule that runs it) and must declare at least one. Leave `hooks.ts` out of `files` then, or install rejects it as unreferenced.

### Setup task (one time, for the Lead)

A manifest can name a Markdown prompt file: `"setup": { "task": "prompts/setup.md" }` (top level, beside `assets`; include the file in `files`). The first enable of the installation sends the Lead one task with that prompt. No hooks and no grant. It never fires twice on its own: after a cancelled or timed-out approval or a failed task, a person can run it again from the extension page, so write the prompt to be safe to repeat. If it fails (no Lead, a blocking hook), enable still succeeds, the run log shows a `lifecycle.setup-task` error, and enabling again retries.

Write the prompt for the Lead: what to draft, that a person must approve it with `request-human-input` (the person who enabled the extension with a user token and has a linked chat account gets the link; otherwise share the returned URL), and then which schedule to turn on with `update-schedule` (`params`, `enabled: true`). A schedule with `placeholders` stays off until then.

Make a repeat run work. When it can skip a step, name the API field that proves the step is done, and read it over HTTP: the text of a list tool can leave fields out. When setup stops early (for example, a key is missing) and no approval request is open, end the task as `failed`: a completed setup cannot run again.

To prepare something in code first, add `"setup": { "script": { "name": "<name>-prepare", "args": {} } }`, alone or beside `task`. It names a script of `assets.scripts`. It runs once, in the background, before the task, as the extension: only its runtime grants (grant them before the enable), no secrets unless the extension moved from the legacy mode, at most 60 seconds. If it fails, there is no task, and `setupScript.error` and a `lifecycle.setup-script` run log entry say why. Enabling again retries. A crash can run it twice, so make it safe to repeat.

### Catalog template reference (promotion only)

A predefined extension is a directory `templates/extensions/<name>/` with exactly one manifest, `manifest.yaml`, `manifest.yml` or `manifest.json`, plus the files it references and a `README.md`. Only `runtime: "api"` is supported. Type the manifest with the generated JSON Schema, `templates/extensions/manifest.schema.json`:

```yaml
# yaml-language-server: $schema=../manifest.schema.json
name: task-digest
description: Daily digest of completed and failed tasks
version: 1.0.0
runtime: api
assets:
  hooks: hooks.ts
  scripts:
    - name: task-digest-collect          # must start with "<name>-"
      file: scripts/collect.ts
      description: Count tasks finished in the last 24 hours
  schedules:
    - name: task-digest-daily            # must start with "<name>-"
      script: task-digest-collect        # target: a script declared above (args: optional)
      cronExpression: "0 9 * * *"        # or intervalMs, exactly one
      timezone: UTC
    - name: task-digest-review           # target: an agent task
      task: prompts/review.md            # Markdown prompt file; {{REPO_URL}} renders the param
      taskType: digest                   # optional; not a reserved type (deferred, resume, ...)
      tags: [digest]                     # optional
      modelTier: smol                    # optional start value; the operator picks agent, model, profile
      placeholders: [REPO_URL]           # params the operator must set; it stays off until then
      requires: [github]                 # integrations that must be set up
      cronExpression: "0 9 * * 1"
    - name: task-digest-weekly           # target: a workflow of this extension, by its name
      workflow: task-digest-report
      cronExpression: "0 9 * * 1"
  workflows:
    - file: workflows/report.yaml        # YAML or JSON; its `name` must start with "<name>-"
  skills:
    - dir: skills/task-digest-guide      # SKILL.md + optional files/**; frontmatter `name` must start with "<name>-"
```

A workflow file holds `name`, optional `description`, `definition`, and optional `triggers`, `cooldown`, `input`, `triggerSchema`, `placeholders` and `requires`. Install validates the definition. A schedule or workflow with `placeholders` or `requires` stays off at enable: the operator sets its `params` and turns it on. An extension never names an agent ID or a model profile. A `swarm-script` node can call the extension's own scripts. A skill directory holds only `SKILL.md` and `files/**`; each file under `files/` becomes a skill file.

A JSON manifest carries `"$schema": "../manifest.schema.json"` instead. After changing a template, run `bun run build:extension-catalog` and commit `src/extensions/catalog.generated.json`.

### Hook rules (all extensions)

Rules for `hooks.ts`:

- Import only from `swarm-extension`, `zod`, and `stdlib`. Relative imports, other packages, and dynamic imports are rejected.
- Export the extension as `default`. Export `config` (a Zod schema) when the extension takes configuration. Activation validates `config` against it.
- Return `block(reason)` or `modify(data)` from pre hooks. Return nothing to continue.
- Keep handlers fast. A handler is cancelled after 5 seconds. Five consecutive failures auto-disable the extension.
- Handlers run outside database transactions and must not assume ordering with other extensions. Use `priority` in `api.on(event, handler, { priority })` when order matters (lower runs first).

## Minimal hooks file

```ts
import { block, modify, type SwarmExtension } from "swarm-extension";
import { z } from "zod";

export const config = z.object({ pattern: z.string().default("DES-\\d+") });

const manifest = {
  name: "require-ticket-ref",
  description: "Blocks REST and MCP tasks that do not name a ticket",
  version: "1.0.0",
  runtime: "api",
  assets: { hooks: "hooks.ts" },
  config,
} as const;

const extension: SwarmExtension<typeof manifest> = (api) => {
  api.on("pre.task.create", (event, ctx) => {
    if (event.origin !== "rest" && event.origin !== "mcp") return;
    if (new RegExp(ctx.config.pattern).test(event.description)) return;
    return block(`Task must reference a ticket matching ${ctx.config.pattern}`);
  });

  api.on("post.task.completed", async (event, ctx) => {
    await ctx.state.incr("completed");
    ctx.log.info("task completed", { id: event.task.id });
  });
};

export default extension;
```

## Context (`ctx`)

- `ctx.config`: the validated configuration.
- `ctx.state`: per-extension key-value store (`get`, `set`, `incr`, `del`).
- `ctx.swarm`: the swarm SDK. Call any script-exposed tool by name with underscores, for example `await ctx.swarm.slack_post({ channelId, message })` or `await ctx.swarm.task_send({ ... })`. Calls made from a hook carry the extension's own identity, which can use only the operations an admin granted (`db-query`, `get-config`, `get-tasks`, `slack-post`, `system-one-decide`, `send-task`, `get-task-details`, `list-workflows`, `get-workflow`, `list-workflow-runs`, `get-workflow-run`, `trigger-workflow`, `retry-workflow-run`, `script-run`, `app-list`, `app-get`, `app-query`, `app-rows-list`, `app-row-get`, `app-row-create`, `app-rows-create`, `app-row-patch`, `app-row-delete`, `app-rows-delete`, `memory-search`, `memory-get`, `memory-read-swarm`, `memory-store`, `memory-edit`, `memory-delete`, `slack-start-thread`, `slack-update`, `chat-post`, `request-human-input`, `cancel-approval-request`, `task-content-read`, `kv-namespace:ext:<namespace>`). `task-content-read` controls whether task hooks (`post.task.*`, `pre.task.followUp`, `pre.task.steer`, `pre.heartbeat.remediate`) receive full task content or only the reduced task (`id`, `status`, timestamps, `agentId`, `parentTaskId`, `taskType`, `tags`, `source`, `creatorAgentId`); check optional fields such as `event.task.task` and `event.output` before reading them. This grant covers task events only, not `pre.task.create` and not tool-call hooks (`pre.tool.call` and `post.tool.call`). The task, workflow, script, app data, memory, chat and human input tools act only on the extension's own work: a workflow, script or managed app it owns, a task it sent, private memories it created, Slack messages it posted, or detached approval requests it created; `memory-read-swarm` is a separate grant for reading shared swarm memories, `slack-post` keeps its existing Slack targets, `slack-start-thread` and `chat-post` post only to verified channels (no direct messages or group DMs), and chat posting tools share a 60 calls per minute limit per installation. A run that it starts with `workflow_trigger` or `workflow_retryRun` executes only `swarm-script`, `property-match`, `code-match`, `foreach` and time-mode `wait` nodes, and only a hook (not a script run) can start one; `ctx.state` and the `kv_*` methods on its own state namespace (the default) need no grant. A denied call fails the run and counts toward auto-disable, unless a `pre` handler still blocks, modifies or throws. Grants bind to one version: a new version whose code uses an operation without a grant stays staged after install (`runtimeOperations.ungranted` lists them), and `extension-activate-version` refuses it until an admin grants that version. Calls resolve with `{ success, status, data }` and do not throw on a tool error. `success` is false when the tool refused the call. Check `success` and throw when the hook must fail. A method with a REST route answers its REST shape: the entry for `kv_get`, `kv_set` and `kv_incr`, `{ entries, total, namespace }` for `kv_list`, `{ configs }` for `config_get` (secret values stay masked), the query result for `db_query`, and `{ error }` with status 403 or 400 on a refusal. `task_list` is the exception: it answers `{ tasks }` with the `get-tasks` rows and takes only the `get-tasks` filters. The type definitions import `SwarmSdk` from `swarm-sdk`. Call the `script-query-types` tool (or `GET /api/scripts/type-defs`) to get `swarm-sdk.d.ts` with every method name and argument type before you use `ctx.swarm`.
- `ctx.log`: structured logger. Entries appear in the extension run log on the dashboard.
- `ctx.signal`: abort signal for the 5-second cap.

## Verify

1. Call `extension-list` and confirm the name, version, and `enabled: false`. The install response lists the assets it created.
2. Enable it as a lead or operator, or hand off the enable step to one. After it is enabled, the dashboard run log shows every dispatch with its result (`continue`, `modify`, `block`, or `error`).
3. Trigger the event once and confirm the effect (for example, a blocked REST task returns HTTP 422 with your reason).

## Repair an extension after an upgrade

An extension with `identityMode: legacy` acts with wide rights. Its first upgrade gives it only its own runtime grants. No rollback undoes that. Self-made extensions from before v2.22.0 can break there.

Find the cause:

- `GET /api/extensions/{id}`: `identityMode`, and in `runtimeOperations` of each version `ungranted`, `unsupported` and `unmapped` (code, file, line).
- The run log (`GET /api/extensions/{id}/runs`): an `error` row names each denied operation.

| Symptom | Cause | Repair |
|---|---|---|
| The new version stays staged | `waitingOperations` names the calls | `ungranted`: an admin activates it. `unmapped` or `unsupported`: change the code |
| A denied `kv-*` operation | the KV namespace is not a literal `ext:<name>` | Write `ext:<name>` in the call, copy the rows, change every other reader and writer |
| A script gets no token, or a masked value | an extension never gets a secret | Move that work to a script and a workflow outside the extension |
| A schedule or workflow is refused: "differs from the installed package" | someone edited its script, workflow or schedule on the swarm | Put the edit in the extension files and install a new version |
| A gate lets everything pass | its handler was denied, and a `pre` hook fails open | Install a repaired version now, and ask an admin to activate it |

Rules:

1. Copy KV rows, do not move them. The old version reads the old rows until the switch. Delete them some days later.
2. Raise the version in the manifest, and in `hooks.ts` when it has one.
3. Do not roll back a broken gate, and do not disable it: both let everything pass. Go forward to a repaired version.
4. Do not use `force: true`, and do not edit grants yourself. Tell an admin what waits and why.
5. After the switch, trigger the event once with input that the gate must block. "No error" is not a proof.

## Common mistakes

- Guessing event names. Fetch the type definitions.
- Using `import` from a package other than `swarm-extension`, `zod`, or `stdlib`.
- Returning a plain object instead of `block(...)` or `modify(...)`.
- Modifying fields the event does not allow. Read the `*Modify` type for that event.
- Expecting the extension to run after install. Its hooks, schedules, workflows, and skills are off until a lead or operator enables it.
- Expecting agents to see an extension skill after enable. Install it on each agent with `skill-install`.
- Sending an inline `manifest`/`files` install as a worker, or without `EXTENSION_ALLOW_INLINE_INSTALL` on. Workers stage the full inline extension for a lead or operator. With the flag off, ask an operator to turn it on; a catalog PR requires a human promotion request and is a fallback only if the operator will not enable inline installs.
- Sending both `template` and `manifest`/`files`. Pick one.
- Blocking tasks from every origin. Check `event.origin` so schedules, workflows, and follow-ups keep working unless you mean to block them.

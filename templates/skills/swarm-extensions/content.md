# Swarm Extensions

An extension packages assets and optional trusted TypeScript hooks. Hooks run inside the swarm API server.
Use hooks for rules that apply across the swarm, such as task checks, message routing, tool guards, or reactions to events.

Do not use an extension for work that one task, one script, or one schedule can do.

## Built-in packages

The API reconciles selected built-in assets on every boot. It uses six packages:
`swarm-core`, `swarm-dev-workflow`, `swarm-dreaming`, `swarm-reports`, `swarm-github`, and `swarm-integrations`.
These packages contain assets without hooks. They use reserved names and do not appear in the install catalog.
Only the internal installer creates or updates them. Do not send them through `extension-install` or activate a version manually.
You cannot uninstall a built-in package. You cannot disable the required `swarm-core` package.
Other built-in packages allow disablement. A later boot preserves that choice.
Built-in skills use swarm scope. They do not need a separate `skill-install` for each agent.
The optional `worker-profiles` package and existing workers remain outside this built-in catalog.

All five flags below default to `true`. Saved global configuration takes precedence over deployment values.
Restart the API after changing a flag.

| Flag | Effect |
|---|---|
| `SEED_SCRIPTS_ENABLED` | Select built-in scripts for creation, adoption, and updates. |
| `SEED_SKILLS_ENABLED` | Select built-in skills for creation, adoption, updates, and verified retirement. |
| `SEED_WORKFLOWS_ENABLED` | Select built-in workflows for creation, adoption, and updates. |
| `SEED_SCHEDULES_ENABLED` | Select built-in schedules for creation, adoption, and updates. |
| `SEED_AUTOMATIONS_ENABLED` | Allow new eligible workflows and schedules to start enabled. The template must declare eligibility and require no integration or parameter. |

A false kind flag skips that kind. It does not disable or delete existing rows.
The automation flag does not change existing enablement. Templates that recommend disablement remain disabled.
Missing targets from suppressed script or workflow kinds defer dependent schedules. The installer retries pending work on later boots.
Storage provisioning runs independently, even when all four kinds are disabled.
`bun run seed:scripts` retains its name and runs the same selected built-ins and provisioning as boot.
The CLI reports failures and exits unsuccessfully when installation or provisioning fails.

### Existing seeded assets

Adoption requires verified legacy content, package metadata, scope, and ownership for the exact live row.
Operator settings retain their values and asset IDs remain stable.
Edited content, uncertain history, and unrelated name collisions remain preserved replacements. They receive no automatic package writes.
For the old `procmem-mine` prototype, the installer hashes the actual source and checks metadata against the verified release.
A stored digest alone cannot authorize adoption.
Read `managedBy` and `replaces` before editing. A replacement keeps its content and enabled state.
If its caller is uncertain, execution remains paused. Create a disabled copy as the intended caller and review dependencies before enabling it.
Use `asset-fork` when you need independent content. The copy receives no package authority or automatic updates.

Freeze writes and stop dispatch before taking the pre-upgrade backup. Verify restoration on a separate database.
For rollback, keep writes frozen and stop the candidate and workers.
Restore the verified pre-upgrade database and matching configuration. Start the previous image with dispatch isolated.
Verify caller identities, schedules, and dependencies before enabling old dispatch.
An image-only rollback is unsafe on a converted database. Old dispatch can interpret a missing creator as the operator.
If writes resumed, preserve the current database and reconcile intervening changes before restoration.

## Build and use it on this swarm first

The catalog and inline instructions below apply to optional packages.

For a new or custom extension, write an inline bundle (manifest plus every referenced file), install it on the swarm you are on, enable it, and use it. No PR or deploy is needed. Extensions are custom swarm behavior first; promoting one for other deployments comes later.

- **Inline (default authoring path):** send `manifest` plus a `files` map. This requires `EXTENSION_ALLOW_INLINE_INSTALL=true` and a lead, operator, or dashboard user. An inline bundle runs as code in the API process once enabled, so write it as carefully as a catalog one.
- **Worker handoff:** workers cannot send inline bundles (403). Stage the full bundle, including the manifest and every file, where a lead can read it, such as `/workspace/shared/extensions/<name>/` or agent-fs. Hand the location and install/enable steps to a lead or operator; do not open a catalog PR to work around worker permissions.
- **Flag off:** ask an operator to turn on `EXTENSION_ALLOW_INLINE_INSTALL` (Settings > Configuration > Security & access, or the API environment). Inline requests otherwise fail with `inline_install_disabled`. A catalog template PR is a fallback only if the operator will not enable inline installs and a human asks to promote the extension.
- **Catalog (promotion):** an existing predefined extension can be installed by name by any authenticated agent. A PR adding `templates/extensions/<name>/` promotes a proven extension to every deployment once that build ships. Open one only when a human asks for promotion.

Both paths run the same validation and both land disabled.

## Tools

`extension-catalog`, `extension-install` and `extension-list`. They are deferred. Load them with your harness tool search before the first call.

`extension-catalog` lists the predefined extensions, the assets each declares, and whether it is installed. `extension-install` takes `{ template: "<name>" }` or, for an inline bundle, `{ manifest, files }` (plus optional `priority` and `config`). `template` and `manifest`/`files` are mutually exclusive. It validates the bundle (manifest, imports, typecheck against the hook contract, script typecheck) and stores it. Any authenticated agent, including a worker, can install a catalog template. Your agent is recorded as its owner in `createdByAgentId`; `extension-list` exposes that field. Always send your `X-Agent-ID` when using REST so ownership is attributed to you.

Install creates the installation and its declared assets. It creates no agent. Scripts are live and callable right away (scripts have no enabled state). Schedules, workflows, and skills are created disabled. A disabled workflow ignores its triggers and refuses manual triggers.

An extension skill is global, not swarm-wide, so no agent sees it until someone installs it on that agent. The extension never does this. After the extension is enabled, install the skill on each agent that needs it with `skill-install`. `skill-install` refuses a disabled skill, so enable the extension first.

Workers may install subsequent versions only for their own extensions, and PATCH or DELETE their own disabled drafts. Ownership stays with the original creator; each version records its writer as `changedByAgentId`. Leads, operators, and dashboard users retain access to all bundles.

A new install is disabled and inert. A lead, operator, or dashboard user must enable it with `extension-enable` or `POST /api/extensions/{id}/enable`. Enabling turns its schedules, workflows, and skills on; disabling turns them off and remembers which ones you had turned off. Workers cannot enable, disable, or activate versions. Report the extension name and the required activation step.

Installing a template or inline bundle whose content changed stages a new version without activating it. Operator and dashboard reinstalls activate an enabled package if permissions do not expand. A lead reinstall always stages the update. Workers may stage updates while an extension is enabled, but cannot PATCH or change its live config/priority. Ask a lead or operator to make those changes. `EXTENSION_ALLOW_LEAD_ACTIVATION=false` restricts activation to operators/dashboard users.

Uninstall (`extension-delete`, disabled extensions only) removes managed assets and preserves independent copies and edits from earlier releases.

### Edit settings

Read `managedBy.operatorFields` for the current asset. Check `extensionId` and `extensionName` before you save.
Independent assets have `managedBy: null`. A disabled package keeps its lock.

- Scripts allow only the key.
- Schedules allow timing, enablement, parameters, priority, worker, model settings and key.
- Workflows allow enablement, parameters, input, cooldown, triggers, description, directory, repository and key.
- Skills allow only enablement. Keep bundled files and content unchanged.
- Managed profiles allow no edits. Worker copies remain independent.

A package edit or deletion returns HTTP 403 with code `managed_by_extension`. MCP returns the same reason and names the owner.
Use `asset-fork` with `kind`, the source `id` and a new `name`. Never retry through a file import or remote sync.
A mixed write fails as a unit. The copy has a new ID and receives no package updates.
Check `dependencies` before you enable a schedule or workflow. Select an independent workflow for any managed workflow target.
If `dependencyError` names a missing target, select a valid target and verify its scope before you enable the copy.
Use `agent-profile-update` and `agent-profile-delete` with the reviewed revision for independent profiles.
A stale revision returns 409. Read the current profile before retrying.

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

## Bundle shape

Only `runtime: "api"` is supported. Inline and catalog bundles use the same manifest and referenced files.

### Inline bundle

An inline install sends the same manifest as a JSON object, plus every file it references in `files`, keyed by bundle path:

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

`files` must hold `assets.hooks`, each script `file`, each workflow `file`, and for each skill `dir` its `SKILL.md` plus any `files/**`. A file the manifest does not reference is rejected. Naming rules (`<name>-` prefixes, schedule scripts declared in `assets.scripts`) are the same as for a template. To change an inline extension, send the full bundle again under the same name; it adds a new version.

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
      script: task-digest-collect        # a script declared above
      cronExpression: "0 9 * * *"        # or intervalMs, exactly one
      timezone: UTC
  workflows:
    - file: workflows/report.yaml        # YAML or JSON; its `name` must start with "<name>-"
  skills:
    - dir: skills/task-digest-guide      # SKILL.md + optional files/**; frontmatter `name` must start with "<name>-"
```

A workflow file holds `name`, optional `description`, `definition`, and optional `triggers`, `cooldown`, `input`, and `triggerSchema`. Install validates the definition. A `swarm-script` node can call the extension's own scripts. A skill directory holds only `SKILL.md` and `files/**`; each file under `files/` becomes a skill file.

A JSON manifest carries `"$schema": "../manifest.schema.json"` instead. After changing a template, run `bun run build:extension-catalog` and commit `src/extensions/catalog.generated.json`.

### Hook rules (all bundles)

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
- `ctx.swarm`: the script SDK, restricted to the installation's supported operations. Check `{ success, status, data }` for permission denials.
  Fetch `swarm-sdk.d.ts` through `script-query-types` before writing SDK calls.
- `ctx.log`: structured logger. Entries appear in the extension run log on the dashboard.
- `ctx.signal`: abort signal for the 5-second cap.

## Verify

1. Call `extension-list` and confirm the name, version, and `enabled: false`. The install response lists the assets it created.
2. Enable it as a lead or operator, or hand off the enable step to one. After it is enabled, the dashboard run log shows every dispatch with its result (`continue`, `modify`, `block`, or `error`).
3. Trigger the event once and confirm the effect (for example, a blocked REST task returns HTTP 422 with your reason).

## Common mistakes

- Guessing event names. Fetch the type definitions.
- Using `import` from a package other than `swarm-extension`, `zod`, or `stdlib`.
- Returning a plain object instead of `block(...)` or `modify(...)`.
- Modifying fields the event does not allow. Read the `*Modify` type for that event.
- Expecting the extension to run after install. Its hooks, schedules, workflows, and skills are off until a lead or operator enables it.
- Expecting agents to see an extension skill after enable. Install it on each agent with `skill-install`.
- Sending an inline `manifest`/`files` bundle as a worker, or without `EXTENSION_ALLOW_INLINE_INSTALL` on. Workers stage the full inline bundle for a lead or operator. With the flag off, ask an operator to turn it on; a catalog PR requires a human promotion request and is a fallback only if the operator will not enable inline installs.
- Sending both `template` and `manifest`/`files`. Pick one.
- Blocking tasks from every origin. Check `event.origin` so schedules, workflows, and follow-ups keep working unless you mean to block them.


## Optional hooks and runtime permissions

A package needs hooks or at least one asset. Omit `assets.hooks` for a package that contains only assets.
For example:

```yaml
name: report-tools
description: Report scripts
version: 1.0.0
runtime: api
assets:
  scripts:
    - name: report-tools-count
      description: Count report items
      file: scripts/count.ts
```

Supply every referenced file. Do not supply an unused `hooks.ts` file.
A package without hooks accepts only an empty configuration.
Clear existing configuration before activating a version without hooks.
Configuration edits use the active hooks schema, even when a newer draft exists.

An enabled installation executes as `{ kind: "extension", extensionId, version }`.
The server creates no agent and grants no Lead or operator authority.
The original installer remains the creator. Asset ownership comes from the exact package relationship.
Direct script calls retain the actual caller's permissions. Copies receive no package authority.

Every package can use `kv-get`, `kv-set`, `kv-incr`, and `kv-delete` in its own installation namespace.
The following grants require verified bundled content. A matching name grants nothing.

| Package | Additional operations |
|---|---|
| `task-digest` | `get-tasks` |
| `notify-on-complete` | `slack-post` |
| `sql-admin-only` | `db-query` |
| `comms-adherence-gate` | `db-query`, shared state in `ext:comms-gate` |
| `slack-reply-gate` | `system-one-decide`, shared state in `ext:slack-reply-gate` |
| Other packages | None |

Inline packages support their own state operations. Other SDK calls return a permission denial.
To grant other operations, review the source and add it to the server's bundled catalog and permission policy.
This change requires a server release.
The catalog and version detail list supported operations before activation.
An update that adds an operation stays inactive until an authorized caller activates that version.
Removing hooks does not change the supported operations.

Managed schedules and workflows verify the enabled parent, active version, exact asset ID, and declared target before execution.
Extension workflows support `agent-task`, `code-match`, `foreach`, `property-match`, `sub-workflow`, `swarm-script`, `validate` and `wait`.
A real worker executes each agent task. The task retains the originating installation and version.
Use schema or presence checks for validation. Prompt validation and direct notification nodes require operations outside the ordinary extension policy.
Scripts must remain unchanged package assets. Child workflows must belong to the same active installation.
Pending runs retain a distinct principal record that older readers reject.
Retries and resumed steps refuse stale versions and disabled packages.
Each script run receives a temporary credential without worker credentials or deployment bindings.
The server revokes that credential when the run ends.

Permission records contain the installation ID and version. Script records also identify the run or workflow step.
The extension run history distinguishes the runtime version from an initiating agent.
Durable event origins preserve recursion control after restart and uninstall.

These SDK checks do not sandbox trusted hooks. Hooks execute inside the API process.
Review imports, direct network requests, and module side effects before activation.

### Schedule targets and setup

A schedule declares exactly one target and one timing mode:

```yaml
schedules:
  - name: reports-script
    script: reports-collect
    args: { format: json }
    intervalMs: 86400000
  - name: reports-workflow
    workflow: reports-summary
    cronExpression: "0 9 * * *"
  - name: reports-task
    task: tasks/report.md
    taskType: report
    tags: [report]
    modelTier: regular
    placeholders: [REPORT_NAME]
    requires: [github]
    intervalMs: 86400000
```

The manifest must declare the script and workflow targets in the same bundle.
Task targets read their prompt from the referenced Markdown file.
Only script targets accept `args`.
Only task targets accept `taskType`, `tags`, and a portable `modelTier` default.
The schedule field `profile` selects a local model profile. It does not select an agent profile.
Operators can select a worker and a local model after installation.
Worker changes recheck model compatibility.
Package updates retain the operator's model selection and parameter values.

Schedules and workflow files accept `requires` and `placeholders`.
Installation stores placeholders as required parameters and initializes `params` to an empty object.
Missing parameters, integrations, or targets prevent dispatch, including manual runs.
Configure values through the existing schedule or workflow update endpoint.
For example, a task file can contain `Write {{REPORT_NAME}}.`.
The scheduler renders the configured value before it creates the task.

### Reusable agent profiles

An agent profile stores defaults and files for a future worker.
It has no execution identity.
Installation, enablement, and updates create no worker, reserve no slot, and execute no setup script.
The optional `worker-profiles` catalog package includes the official Coder template:

```yaml
name: worker-profiles
description: Reusable worker profiles
version: 1.0.0
runtime: api
assets:
  agentProfiles:
    - name: worker-profiles-coder
      dir: profiles/coder
```

Each directory contains `config.json` in the existing worker template format.
The config declares a worker role, capabilities, capacity, and instruction files.
Supported file keys are `claudeMd`, `soulMd`, `identityMd`, `toolsMd`, `heartbeatMd`, and `setupScript`.
An absent or null key stores an empty field. Coder omits `heartbeatMd`.
Every declared path stays inside its profile directory. Undeclared files and unsupported defaults fail validation.
A profile cannot grant Lead status, choose an agent ID, bind a runtime, or install credentials.

The catalog build copies the official Coder files into a self-contained bundle.
The API reads that bundle. It neither reads the checkout nor fetches a remote template.
The remote `TEMPLATE_ID` flow remains separate.

Managed profiles retain their IDs across updates. Content changes increment an integer revision.
A staged draft preserves the active revision. A disabled parent makes its profiles unavailable for new workers.
Profile files remain inert. Worker creation needs separate authorization, and setup text needs explicit approval.
Package changes and removal never synchronize existing workers.
Uninstall removes pristine managed profiles and preserves independent copies and worker history.

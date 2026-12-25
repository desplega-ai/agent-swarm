# MCP Tools Reference

> Auto-generated from source. Do not edit manually.
> Run `bun run docs:mcp` to regenerate.

## Capability Flags

Every tool group is gated by a capability flag on the API server. The set of
enabled capabilities comes from the `CAPABILITIES` env var (or the
`CAPABILITIES` global swarm-config entry); when unset, the defaults apply.
Setting `CAPABILITIES` **replaces** the whole list — it is not additive — so
include every capability you want, not just the extras.

Capability flags shape the **externally exposed MCP tool list only** — they
hide tools from agents, they are not feature kill-switches. The scripts SDK
bridge always builds a full-surface server (its surface is governed by the
SDK allowlist instead), and HTTP REST routes are generally not gated.

- Enabled by default: `core`, `task-pool`, `config`, `scripts`, `mcp`, `profiles`, `repo`, `scheduling`, `memory`, `tracker`, `workflows`, `skills`, `pages`, `metrics`, `kv`, `slack`
- Disabled by default: `primitives`, `prompt-templates`, `agentmail`, `kapso`, `chat-sdk`, `swarm-x`, `messaging`

## Table of Contents

- [Core Tools](#core-tools)
  - [join-swarm](#join-swarm)
  - [poll-task](#poll-task)
  - [get-swarm](#get-swarm)
  - [get-tasks](#get-tasks)
  - [get-metrics](#get-metrics)
  - [send-task](#send-task)
  - [create-task-plan](#create-task-plan)
  - [list-model-profiles](#list-model-profiles)
  - [check-model-profile](#check-model-profile)
  - [get-task-details](#get-task-details)
  - [store-progress](#store-progress)
  - [my-agent-info](#my-agent-info)
  - [cancel-task](#cancel-task)
  - [task-action-run](#task-action-run)
  - [link-add](#link-add)
  - [link-list](#link-list)
  - [link-remove](#link-remove)
  - [submit-improvement](#submit-improvement)
  - [resolve-user](#resolve-user)
  - [manage-user](#manage-user)
  - [user-roles](#user-roles)
  - [db-query](#db-query)
  - [get-oauth-access-token](#get-oauth-access-token)
  - [data-query](#data-query)
  - [integration-status](#integration-status)
  - [accept-steer](#accept-steer)
  - [steer-task](#steer-task)
- [Task Pool Tools](#task-pool-tools)
  - [task-action](#task-action)
- [Config Tools](#config-tools)
  - [set-config](#set-config)
  - [get-config](#get-config)
  - [list-config](#list-config)
  - [delete-config](#delete-config)
  - [credential-bindings](#credential-bindings)
  - [model-catalog-refresh](#model-catalog-refresh)
  - [model-catalog-overlay-upsert](#model-catalog-overlay-upsert)
- [Scripts Tools](#scripts-tools)
  - [script-search](#script-search)
  - [script-connections](#script-connections)
  - [script-apis](#script-apis)
  - [script-run](#script-run)
  - [script-upsert](#script-upsert)
  - [extension-delete](#extension-delete)
  - [extension-enable](#extension-enable)
  - [extension-disable](#extension-disable)
  - [extension-activate-version](#extension-activate-version)
  - [extension-asset-detach](#extension-asset-detach)
  - [extension-catalog](#extension-catalog)
  - [extension-install](#extension-install)
  - [extension-list](#extension-list)
  - [extension-search](#extension-search)
  - [runtime-pool-list](#runtime-pool-list)
  - [runtime-pool-upsert](#runtime-pool-upsert)
  - [runtime-pool-delete](#runtime-pool-delete)
  - [runtime-pool-bind-agent](#runtime-pool-bind-agent)
  - [runtime-pool-create-agent](#runtime-pool-create-agent)
  - [runtime-controller-list](#runtime-controller-list)
  - [script-delete](#script-delete)
  - [script-query-types](#script-query-types)
  - [launch-script-run](#launch-script-run)
  - [get-script-run](#get-script-run)
  - [list-script-runs](#list-script-runs)
- [MCP Server Tools](#mcp-server-tools)
  - [mcp-server-create](#mcp-server-create)
  - [mcp-server-update](#mcp-server-update)
  - [mcp-server-delete](#mcp-server-delete)
  - [mcp-server-get](#mcp-server-get)
  - [mcp-server-list](#mcp-server-list)
  - [mcp-server-install](#mcp-server-install)
  - [mcp-server-uninstall](#mcp-server-uninstall)
- [Profiles Tools](#profiles-tools)
  - [update-profile](#update-profile)
  - [context-history](#context-history)
  - [context-diff](#context-diff)
- [Repo Tools](#repo-tools)
  - [get-repos](#get-repos)
  - [update-repo](#update-repo)
- [Scheduling Tools](#scheduling-tools)
  - [list-schedules](#list-schedules)
  - [create-schedule](#create-schedule)
  - [defer-task](#defer-task)
  - [await-tasks](#await-tasks)
  - [update-schedule](#update-schedule)
  - [patch-schedule](#patch-schedule)
  - [delete-schedule](#delete-schedule)
  - [run-schedule-now](#run-schedule-now)
- [Memory Tools](#memory-tools)
  - [memory-search](#memory-search)
  - [memory-store](#memory-store)
  - [memory-get](#memory-get)
  - [memory-edit](#memory-edit)
  - [memory-delete](#memory-delete)
  - [memory_rate](#memory_rate)
  - [inject-learning](#inject-learning)
- [Tracker Tools](#tracker-tools)
  - [tracker-status](#tracker-status)
  - [tracker-link-task](#tracker-link-task)
  - [tracker-unlink](#tracker-unlink)
  - [tracker-sync-status](#tracker-sync-status)
  - [tracker-map-agent](#tracker-map-agent)
- [Workflows Tools](#workflows-tools)
  - [create-workflow](#create-workflow)
  - [list-workflows](#list-workflows)
  - [get-workflow](#get-workflow)
  - [update-workflow](#update-workflow)
  - [patch-workflow](#patch-workflow)
  - [patch-workflow-node](#patch-workflow-node)
  - [delete-workflow](#delete-workflow)
  - [trigger-workflow](#trigger-workflow)
  - [list-workflow-runs](#list-workflow-runs)
  - [get-workflow-run](#get-workflow-run)
  - [retry-workflow-run](#retry-workflow-run)
  - [cancel-workflow-run](#cancel-workflow-run)
  - [system-one-decide](#system-one-decide)
  - [request-human-input](#request-human-input)
  - [cancel-approval-request](#cancel-approval-request)
- [Skills Tools](#skills-tools)
  - [skill-create](#skill-create)
  - [skill-update](#skill-update)
  - [skill-delete](#skill-delete)
  - [skill-get](#skill-get)
  - [skill-get-file](#skill-get-file)
  - [skill-list](#skill-list)
  - [skill-search](#skill-search)
  - [skill-install](#skill-install)
  - [skill-uninstall](#skill-uninstall)
  - [skill-install-remote](#skill-install-remote)
  - [skill-sync-remote](#skill-sync-remote)
  - [skill-publish](#skill-publish)
- [Pages Tools](#pages-tools)
  - [app-get](#app-get)
  - [app-rows-list](#app-rows-list)
  - [app-row-get](#app-row-get)
  - [app-row-create](#app-row-create)
  - [app-rows-create](#app-rows-create)
  - [app-row-patch](#app-row-patch)
  - [app-row-delete](#app-row-delete)
  - [app-rows-delete](#app-rows-delete)
  - [app-action-run](#app-action-run)
  - [app-action-status](#app-action-status)
  - [app-history](#app-history)
  - [app-diff](#app-diff)
  - [app-list](#app-list)
  - [app-patch](#app-patch)
  - [app-patch-node](#app-patch-node)
  - [app-catalog](#app-catalog)
  - [app-query](#app-query)
  - [app-rollback](#app-rollback)
  - [app-sync](#app-sync)
  - [app-upsert](#app-upsert)
  - [create_page](#create_page)
  - [delete-page](#delete-page)
  - [design-system-get](#design-system-get)
  - [design-system-set](#design-system-set)
- [Metrics Tools](#metrics-tools)
  - [create_metric](#create_metric)
- [KV Tools](#kv-tools)
  - [kv-get](#kv-get)
  - [kv-set](#kv-set)
  - [kv-delete](#kv-delete)
  - [kv-incr](#kv-incr)
  - [kv-list](#kv-list)
  - [room-get](#room-get)
  - [room-change](#room-change)
  - [room-reset](#room-reset)
  - [room-decode](#room-decode)
- [Primitives Tools](#primitives-tools)
  - [object-create](#object-create)
  - [object-get](#object-get)
  - [object-list](#object-list)
  - [object-reindex](#object-reindex)
  - [sheet-create](#sheet-create)
  - [sheet-get](#sheet-get)
  - [sheet-list](#sheet-list)
  - [sheet-get-range](#sheet-get-range)
  - [sheet-set-range](#sheet-set-range)
  - [sheet-append-rows](#sheet-append-rows)
  - [sheet-clear-range](#sheet-clear-range)
  - [sheet-add-tab](#sheet-add-tab)
  - [sheet-import-xlsx](#sheet-import-xlsx)
  - [sheet-export-xlsx](#sheet-export-xlsx)
  - [board-create](#board-create)
  - [board-get](#board-get)
  - [board-list](#board-list)
  - [board-add-elements](#board-add-elements)
  - [board-update-elements](#board-update-elements)
  - [board-remove-elements](#board-remove-elements)
- [Slack Tools](#slack-tools)
  - [slack-reply](#slack-reply)
  - [slack-read](#slack-read)
  - [slack-post](#slack-post)
  - [slack-start-thread](#slack-start-thread)
  - [slack-create-channel](#slack-create-channel)
  - [slack-invite-to-channel](#slack-invite-to-channel)
  - [slack-archive-channel](#slack-archive-channel)
  - [slack-list-channels](#slack-list-channels)
  - [slack-upload-file](#slack-upload-file)
  - [slack-download-file](#slack-download-file)
  - [slack-delete](#slack-delete)
  - [slack-update](#slack-update)
  - [slack-leave-thread](#slack-leave-thread)
- [Prompt Templates Tools](#prompt-templates-tools)
  - [list-prompt-templates](#list-prompt-templates)
  - [get-prompt-template](#get-prompt-template)
  - [set-prompt-template](#set-prompt-template)
  - [delete-prompt-template](#delete-prompt-template)
  - [preview-prompt-template](#preview-prompt-template)
- [AgentMail Tools](#agentmail-tools)
  - [register-agentmail-inbox](#register-agentmail-inbox)
- [Kapso (WhatsApp) Tools](#kapso-(whatsapp)-tools)
  - [register-kapso-number](#register-kapso-number)
  - [unregister-kapso-number](#unregister-kapso-number)
  - [send-whatsapp-message](#send-whatsapp-message)
  - [reply-whatsapp-message](#reply-whatsapp-message)
- [Chat SDK Tools](#chat-sdk-tools)
  - [chat-reply](#chat-reply)
  - [chat-post](#chat-post)
  - [chat-open-dm](#chat-open-dm)
  - [chat-read-thread](#chat-read-thread)
  - [register-chat-channel](#register-chat-channel)
  - [unregister-chat-channel](#unregister-chat-channel)
- [Swarm X Tools](#swarm-x-tools)
  - [swarm_x](#swarm_x)
- [Messaging Tools](#messaging-tools)
  - [post-message](#post-message)
  - [read-messages](#read-messages)
  - [list-channels](#list-channels)
  - [create-channel](#create-channel)
  - [delete-channel](#delete-channel)

---

## Core Tools

*Core capability - swarm membership, task flow, progress, user identity, and lead debug tools*

Capability: `core` (enabled by default)

### join-swarm

**Join the agent swarm**

Tool for an agent to join the swarm of agents with optional profile information.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `requestedId` | `string` | No | - | Requested ID for the agent (overridden by X-Agent-ID header). |
| `lead` | `boolean` | No | false | Whether this agent should be the lead. |
| `name` | `string` | Yes | - | The name of the agent joining the swarm. |
| `description` | `string` | No | - | Agent description. |
| `role` | `string` | No | - | Agent role (free-form, e.g., 'frontend dev', 'code reviewer'). |
| `capabilities` | `array` | No | - | List of capabilities (e.g., ['typescript', 'react', 'testing']). |

### poll-task

**Poll for a task**

Poll for a new task assignment. Returns immediately if there are offered tasks awaiting accept/reject. Also returns count of unassigned tasks in the pool.

*No parameters*

### get-swarm

**Get the agent swarm**

Returns a list of agents in the swarm without their tasks. Identity markdown (claudeMd/soulMd/identityMd/toolsMd/heartbeatMd/setupScript) is omitted by default — pass includeFull:true to include it.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `a` | `string` | No | - | - |
| `includeFull` | `boolean` | No | - | Include the six identity-markdown blobs (claudeMd/soulMd/identityMd/toolsMd/heartbeatMd/setupScript). Default false — they are large and rarely needed at the swarm-overview level. |

### get-tasks

**Get tasks**

Returns a list of tasks in the swarm with various filters. Sorted by priority (desc) then lastUpdatedAt (desc). Each row carries a `taskPreview` (~300 chars) — enough to pool-triage; pass includeFull:true (or call `get-task-details` by id) for the full `task` text.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `status` | `draft \| backlog \| unassigned \| offered \| reviewing \| pending \| in_progress \| paused \| completed \| failed \| cancelled \| superseded \| skipped` | No | - | Filter by task status (unassigned, offered, pending, in_progress, completed, failed). |
| `statusKind` | `agent \| runner \| deferred \| error \| cascade \| external \| user \| workflow \| system \| graceful_shutdown \| context_limits \| manual_supersede \| crash_recovery \| provider_fallback \| workflow_retry \| awaiting_human` | No | - | Filter by why the task ended. Pair with status, e.g. status 'failed' + statusKind 'error' (crash, rate limit, exit code) vs 'agent' (the agent chose to fail). |
| `mineOnly` | `boolean` | No | - | Only return tasks assigned to you. |
| `unassigned` | `boolean` | No | - | Only return unassigned tasks in the pool. |
| `offeredToMe` | `boolean` | No | - | Only return tasks offered to you (awaiting accept/reject). |
| `readyOnly` | `boolean` | No | - | Only return tasks whose dependencies are met. |
| `taskType` | `string` | No | - | Filter by task type (e.g., 'bug', 'feature'). |
| `tags` | `array` | No | - | Filter by any matching tag. |
| `search` | `string` | No | - | Search task text and title by word or phrase, with a prefix match on the last word, or a task id by prefix. Not a substring match: '2443' does not find '12443', and '%' and '_' are not wildcards. |
| `scheduleId` | `string` | No | - | Filter by schedule ID to find tasks created by a specific schedule. |
| `workflowRunId` | `string` | No | - | Filter by workflow run ID to find the tasks of a single run. |
| `key` | `unknown` | No | - | Filter by exact logical namespace. |
| `keyPrefix` | `unknown` | No | - | Filter by namespace subtree. |
| `includeHeartbeat` | `boolean` | No | - | Include heartbeat/system tasks in results (excluded by default). |
| `limit` | `number` | No | - | Max tasks to return (default: 25, max: 100). |
| `includeFull` | `boolean` | No | - | Return the full `task` text instead of a ~300-char `taskPreview`. Default false. |

### get-metrics

**Get swarm metrics**

Returns lightweight swarm-wide counts in a single object — tasks (total + by status), agents (total + by status), workflows (total + enabled), pages, active sessions, skills. Use this instead of fetching full list payloads just to count things. Pure COUNT queries; cheap.

*No parameters*

### send-task

**Send a task**

Sends a task to a specific agent, creates an unassigned task for the pool, or offers a task for acceptance. Leads can use startSession to open a new thread in a dashboard use case.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `agentId` | `string` | No | - | The agent to assign/offer task to. Omit to create unassigned task for pool. |
| `routingReason` | `skill \| continuity \| overflow \| human_pinned \| reroute_fault` | No | - | Why this agent was selected. Required when agentId is supplied; omit for pool routing. |
| `routingNote` | `string` | No | - | Why this worker fits the task. Required when agentId is supplied: at least 10 characters after trimming whitespace, maximum 200 characters. Optional for implicit parent or pool routing. |
| `task` | `string` | Yes | - | The task description to send. |
| `key` | `unknown` | No | - | Logical namespace key. Child tasks inherit their parent namespace when provided. |
| `offerMode` | `boolean` | No | false | If true, offer the task instead of direct assign (agent must accept/reject). |
| `status` | `backlog` | No | - | Initial status. 'backlog' parks the task with no owner: no agent can claim it from the pool until task-action from_backlog moves it there. Omit agentId and offerMode; no auto-route to the parent's worker. |
| `taskType` | `string` | No | - | Task type (e.g., 'bug', 'feature', 'review'). |
| `tags` | `array` | No | - | Tags for filtering (e.g., ['urgent', 'frontend']). |
| `requiredCapabilities` | `array` | No | - | Capabilities required for pool routing. |
| `leadOnly` | `boolean` | No | false | Structured authorization constraint for merge or other privileged work. Only Lead agents may be assigned, offered, or claim it; never inferred from task text. |
| `priority` | `number` | No | - | Priority 0-100 (default: 50). |
| `dependsOn` | `array` | No | - | Task IDs this task depends on (max 100 unique IDs). |
| `onDependencyFailed` | `cascade \| hold` | No | - | Policy when a task in dependsOn fails or is cancelled: 'cascade' (default) cascade-fails this task; 'hold' leaves this task open so reopening and completing the failed dependency can unblock it. |
| `parentTaskId` | `uuid` | No | - | Parent task ID for session continuity. Child task will resume the parent's Claude session. Auto-routes to the same worker unless agentId is explicitly provided. |
| `startSession` | `boolean` | No | - | For Leads: start a new dashboard session for the current task's requester. Supply a use-case group key. The root queues for the calling Lead. Omit agentId, offerMode, parentTaskId, taskType, and Slack routing fields. |
| `dir` | `string` | No | - | Working directory (absolute path) for the agent to start in. If the directory doesn't exist, falls back to the default working directory. |
| `vcsRepo` | `string` | No | - | VCS repo identifier (e.g., 'desplega-ai/agent-swarm' for GitHub or 'group/project' for GitLab). Links the task to a registered repo for workspace context. |
| `model` | `string` | No | - | Concrete model id for the assignee's harness. Prefer profile. |
| `modelTier` | `smol \| regular \| smart \| ultra` | No | - | Deprecated: pass modelGroup "<tier>" (the tier's group) or profile "<harness>-<tier>" (same model) instead. Portable model tier for this task: 'smol', 'regular', 'smart', or 'ultra'. Resolved at claim time through the model group named after the tier, else the seeded <harness>-<tier> profile of the assignee's harness. Legacy model shortnames map as haiku→smol, sonnet→regular, opus→smart, fable→ultra. |
| `allowCustomModel` | `boolean` | No | - | Accept a model id the catalog does not list. |
| `effort` | `off \| low \| medium \| high \| xhigh \| max` | No | - | Reasoning effort; default is the assignee's. |
| `profile` | `string` | No | - | Model profile (list-model-profiles). Exclusive with model; effort wins. |
| `modelGroup` | `string` | No | - | Model group name: ordered profiles, first runnable member wins. Exclusive with model and profile. |
| `allowDuplicate` | `boolean` | No | false | If true, skip duplicate detection and create the task even if a similar one exists. Does not bypass the follow-up re-delegation guard; see allowRedelegation. |
| `allowRedelegation` | `boolean` | No | false | Only matters when you call send-task from a follow-up task in a Slack thread. Such a dispatch is blocked when it repeats a task already completed in that thread (same-work rule, unless a task there was cancelled or failed after that completion), or when you already dispatched 10 tasks into the thread in the last 6 hours (loop-cap rule). Set true to dispatch anyway; the override is logged. Use it only for deliberate re-runs or long chains, never to retry a block you have not read. |
| `slackChannelId` | `string` | No | - | Slack channel for progress updates. |
| `slackThreadTs` | `string` | No | - | Slack thread ts; with slackChannelId. |
| `slackUserId` | `string` | No | - | Slack requester id. |
| `overrideSlackContext` | `boolean` | No | false | Route Slack updates to slackChannelId+slackThreadTs that differ from the parent. Audited. |
| `requestedByUserId` | `string` | No | - | Registered requester ID (32 lowercase hexadecimal characters). When omitted, inherited from the caller's current task so the attribution flows through multi-hop delegation automatically. Only lead agents can name a user other than the requester of their current task. |
| `followUpConfig` | `unknown` | No | - | Control the lead follow-up created when this task finishes. A failure creates one unless `disabled: true` is set. A clean completion creates one only when a person waits in a conversation (Slack, email, chat, dashboard session), the task is scheduled, or `onCompleted` is set. Set `onCompleted` whenever a next step depends on the result, for example routing a reviewer after a coder's PR; without it, a clean completion outside a conversation or schedule wakes nobody. `onFailed` adds failure-specific instructions. `disabled: true` suppresses every follow-up, failures included: use it only when you wait for the task inline. |
| `outputSchema` | `object` | No | - | Optional JSON Schema the assignee's final output must satisfy. store-progress rejects a completion that does not match. Supported keywords: type, required, properties, enum, const, items. When omitted, the child inherits the schema of its parent task (your current task by default). An empty object {} means no schema: the child stores none and inherits none. |
| `metadata` | `unknown` | No | - | Optional caller-supplied JSON object for harness-agnostic task metadata (for example `{ nativeAgent: 'reviewer' }` to run a prepared native agent on supporting harnesses). |

### create-task-plan

**Create atomic batch DAG task plan**

Creates 1-50 dependent tasks atomically in a single transaction with optional symbolic plan keys (key + dependsOn: [{ key }] or existing task UUIDs), strict unknown-key rejection, cycle validation, and plan-level idempotencyKey replay. Omit agentId on a task item to place it in the unassigned pool.

See the [input schema](https://github.com/desplega-ai/agent-swarm/blob/main/src/tools/create-task-plan.ts) for parameters.

### list-model-profiles

**List Model Profiles**

List model profiles: named harness + model + effort combinations. Pass a profile's name as `profile` on send-task to run that task on it, or set it as an agent's default through PATCH /api/agents/{id}/runtime. A profile runs only on its own harness. `fallbacks` are the same-harness profiles a task hops to, in order, when a provider error (rate limit, seat, overload, auth, empty key pool) ends it. Filter by `harness` to see what an agent on that harness can run. `seed` is the same seed status GET /api/model-profiles returns: null for a custom profile, else its source and, for a tier seed, its tier, state (default, refresh-pending, edited) and defaults.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `harness` | `claude \| codex \| pi \| devin \| claude-managed \| opencode \| acp \| dsh \| amp \| cursor \| grok \| fx \| antigravity \| vibe` | No | - | Only profiles for this harness (claude, codex, pi, ...). |

### check-model-profile

**Check Model Profile**

Check whether an agent can run a model profile before you pass it as `profile` or set it as the agent's default. Judges the harness, the model, the agent's credential report and the profile's credential allowlist. Each row is pass, warn, fail or unverified; only a fail blocks.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `agentId` | `string` | Yes | - | The agent that would run the profile. |
| `profile` | `string` | Yes | - | Model profile name (see list-model-profiles). |

### get-task-details

**Get task details**

Returns detailed information about a specific task, including output, failure reason, attachments and log history. A response over the size budget is fitted with the least loss: log rows drop fields that repeat the task, then the oldest non-lifecycle rows, then the longest text is cut. `fitted` lists each reduction; include ["logs", "text"] returns the rest. The requester is name and title; include ["requester"] returns the profile.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `taskId` | `uuid` | Yes | - | The ID of the task to get details for. |
| `include` | `array` | No | - | Opt out of the size fit. A response that fits the budget is never reduced. One that does not is reduced only as far as needed, and `fitted` lists what changed. "logs": every log row verbatim. "text": every text field (task, output, progress, failureReason, requester notes, log values) uncut. A result over the wire limit still spills to KV. "requester": the email, notes and comms preferences of the requester; the default is name and title. |

### store-progress

**Store task progress**

Stores the progress of a specific task. Can also mark task as completed, failed, or skipped, which will set the agent back to idle. Use skipped only when the work is not yours to handle, such as a Slack thread message addressed to someone else; never skip an explicit @mention of you or work assigned to you. When a live child task you created continues the work, complete with chainedTaskId so the lead is not woken for this step.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `taskId` | `uuid` | No | - | Full task UUID. Defaults to the caller-owned task in X-Source-Task-Id; required outside task context. |
| `progress` | `string` | No | - | The progress update to store. |
| `status` | `completed \| failed \| skipped \| in_progress \| pending` | No | - | Set to 'completed' or 'failed' to finish the task. Set 'skipped' to end a task that is not yours to handle (a Slack thread message addressed to someone else, or one you have nothing to add to); it posts nothing to the thread, creates no follow-up, and needs a one-line reason in failureReason. Never skip an explicit @mention of you or work assigned to you. 'in_progress' and 'pending' store progress only and do not change task status. |
| `output` | `string` | No | - | The task result (used when completing). For Slack-originated tasks, this is published verbatim in the thread's outcome card. Keep free-text output under 120 words by default. Name the result and every artifact link, plus any IDs the human needs. Link documents instead of inlining them; omit process narration, transcripts, and restatements of the brief. Name planned or hypothetical work by its title, never `#N`; link only PRs/issues that exist and that you mean. Exceed the target only when requested depth, enumerated results, essential evidence, caveats, or instructions require it, or when the task's outputSchema requires longer output. When the task carries an outputSchema, output must be JSON matching it. |
| `failureReason` | `string` | No | - | The reason for failure (used when failing), or the one-line reason for a skip (required with status 'skipped'). |
| `attachments` | `array` | No | - | Pointers to artifacts (no inline data: upload to agent-fs first). Accumulates across calls; de-duped by sha256 or (kind, pointer, name). agent-fs pointers must exist in the drive or the call is refused. shared-fs is a worker-volume path people cannot open: upload it with `agent-fs write <path> --file <local>` and attach kind agent-fs. |
| `citations` | `array` | No | - | Sources for factual claims the reader cannot see, 1-2, upserted by index. Reference each with [citation:N] in output, or set general: true. Set verifies to the claim a check proves (CI run, fetch, screenshot). An agent-fs ref is a drive path that must exist (never a worker-disk path) or the call is refused. A refused completion lists the problems. |
| `about` | `unknown` | No | - | - |
| `uiSpec` | `unknown` | No | - | Optional rich card next to output. See the ui-spec skill. |
| `learning` | `unknown` | No | - | A lesson to keep. Add one only when it would change how the next agent works: a gotcha, a dead end, a pattern that worked. Line 1 of text is the title. Line 2 is the rule, as "When X, do Y"; evidence goes after it, since recall shows only the first 300 characters. Not a learning: a status or pass/fail line, a restatement of this call's progress or output, text already in a skill, a claim you did not verify. Text under 80 characters, or contained in this call's progress or output, is rejected. Stored as a swarm memory at /learnings/<workstream>/<slug>, tagged "learning" and tied to this task. Expires after 30 days. At most ~500 tokens and 5 kebab tags. workstream defaults to the task's repo name, else "general". Send it on or before the completing call: a call on a finished task stores nothing. A failed learning write is reported in the result and never blocks the progress update. |
| `persistMemory` | `boolean` | No | - | Persist task_completion memory for automatic/recurring tasks (manual tasks persist by default). |
| `chainedTaskId` | `uuid` | No | - | With status 'completed': id of a live child task you created with parentTaskId = this task. Skips the lead follow-up; if the checks fail, the normal follow-up is made. |
| `force` | `boolean` | No | - | Overwrite output/failureReason of an already-terminal task; no side effects replay. |
| `claimEpoch` | `number` | No | - | Claim epoch from dispatch; rejects stale writes. |

### my-agent-info

**Get your agent info**

Returns your agent ID based on the X-Agent-ID header.

*No parameters*

### cancel-task

**Cancel Task**

Cancel a task that is pending or in progress. Only the lead or task creator can cancel tasks. The worker will be notified via hooks.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `taskId` | `uuid` | Yes | - | The ID of the task to cancel. |
| `reason` | `string` | No | - | Reason for cancellation. |

### task-action-run

**Run a built-in task action**

Run a built-in action on a swarm task. `swarm:task.cancel` (input `{task, reason?}`) cancels a pending or running task; `swarm:task.reopen` (input `{task, agentId?, unassign?}`) returns a failed task to the queue and records the caller's origin chain on it, so a workflow that reopens a task does not start again when that task fails again. Input keys the action does not declare are refused. Authorized by the task verbs (lead or task creator), not app permissions. Scripts call it as `ctx.swarm.task_actionRun`; extensions cannot.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `action` | `unknown` | Yes | - | - |
| `input` | `object` | Yes | - | - |

### link-add

**Link two things**

Say how two things in or outside the swarm belong together, for example a customer row `about` a PR, or a page that `uses` an app query. The swarm itself links a task to what it makes, changes, attaches, cites and works on. Rows of one app link through a `ref` column instead. Adding a link that exists changes nothing.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `from` | `unknown` | Yes | - | - |
| `relation` | `unknown` | Yes | - | Reads from -> to, for example `customer about PR` or `page uses query`. |
| `to` | `unknown` | Yes | - | - |

### link-list

**List links**

Everything linked to one thing, in both directions, newest first: the tasks that made, changed or work on a PR, page, file or app row, and the links added by hand.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `of` | `unknown` | Yes | - | - |
| `relation` | `unknown` | No | - | - |
| `limit` | `number` | No | 50 | - |

### link-remove

**Remove a link**

Remove a link that you added with link-add; a lead can remove any link added by hand. Links that the swarm writes itself stay.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | Link id from link-list or link-add. |

### submit-improvement

**Draft a product improvement**

Draft a short product improvement for the agent-swarm team at desplega. It is stored as a pending draft and is never sent by this tool: a person must approve it from the Improvements button in the dashboard header. Only the text you write, the install id and the approver's email are sent.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `text` | `string` | Yes | - | The product improvement for desplega, in plain words. Do not include names, repos, hosts, customer details or secrets. |

### resolve-user

**Resolve user identity**

Resolved users expose title and its deprecated role alias. Provider-agnostic reverse lookup: (kind, externalId) → user, e.g. {kind: 'slack', externalId: 'U016H7XKZGS'} or {kind: 'github', externalId: 'octocat'}. Every provider uses the same fields. Also accepts email (primary or alias), userId (reverse lookup of all linked identities), or name (exact/prefix search). A miss returns a structured {status: 'unknown', ...} payload, never prose; an ambiguous name search returns {status: 'ambiguous', candidates: [...]}.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `kind` | `string` | No | - | Identity kind — e.g. 'slack', 'linear', 'github', 'gitlab', 'jira', 'kapso', 'whatsapp', or a custom value. Must be paired with externalId. |
| `externalId` | `string` | No | - | Platform-specific identifier for the given kind (e.g. Slack user ID 'U08NR6QD6CS', Linear user UUID, GitHub login, Jira accountId). |
| `email` | `string` | No | - | Email address (primary or alias). |
| `userId` | `string` | No | - | Canonical swarm user ID. Use this to reverse-look up all external identities for a known user (e.g. find their GitHub handle from a requestedByUserId). |
| `name` | `string` | No | - | Human display name to search for (exact, or first-token prefix). Convenience only — ambiguous matches return all candidates rather than picking one. |

### manage-user

**Manage user profiles**

Create, update, delete, or list user profiles in the user registry. Identities are managed via an `identities: [{kind, externalId}]` array. Updates compute the difference. comms is the merge-safe way to set communication preferences; metadata replaces the whole blob. Lead-only. Use title for the free-form profile text. When title and the deprecated role alias are both supplied, they must match.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `action` | `create \| update \| delete \| list \| get` | Yes | - | Action to perform |
| `userId` | `string` | No | - | User ID (required for update/delete/get) |
| `name` | `string` | No | - | Display name (required for create) |
| `email` | `string` | No | - | Primary email address |
| `title` | `string` | No | - | Free-form profile title. |
| `role` | `string` | No | - | Deprecated alias for title. |
| `notes` | `string` | No | - | Free-form notes |
| `identities` | `array` | No | - | List of platform identities to link. On create: every entry is linked. On update: the list is treated as the desired set — entries not currently linked are added (identity_added), entries currently linked but missing are removed (identity_removed). |
| `emailAliases` | `array` | No | - | Additional email addresses |
| `preferredChannel` | `string` | No | - | Preferred contact channel |
| `timezone` | `string` | No | - | Timezone (e.g., America/New_York) |
| `dailyBudgetUsd` | `number` | No | - | Daily budget in USD (null clears the cap) |
| `status` | `invited \| active \| suspended` | No | - | User status — invited / active / suspended |
| `metadata` | `object` | No | - | Free-form JSON metadata (null clears the field) |
| `avatar` | `unknown` | No | - | Custom avatar, one of: { type: 'lucide', icon: '<kebab-case-lucide-name>', color?: '#RRGGBB' }; { type: 'url', url: 'https://…' } (https image, no credentials); { type: 'agent-fs', path: '/users/<id>/avatar.png', orgId?, driveId? } (an image in agent-fs; pass both IDs or neither for the swarm drive). Pass null to reset to initials. |
| `comms` | `object` | No | - | Merge per key into metadata.comms, preserving omitted preferences and sibling metadata keys. A preference set to null removes only that preference; comms: null removes the whole comms object. When metadata is also provided, it is applied first and replaces the whole blob. |

### user-roles

**Inspect user roles**

Read the user role catalog and default, inspect a person's grants, explain a missing permission verb, or list what the people of a task may do. Lead-only.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `action` | `catalog \| user \| explain \| task` | Yes | - | List roles, inspect a user, explain a verb, or inspect the people of a task |
| `userId` | `string` | No | - | User ID for user or explain |
| `email` | `string` | No | - | User email for user or explain |
| `verb` | `string` | No | - | Permission verb for explain |
| `taskId` | `string` | No | - | Task ID for task. Defaults to the task you are working on |

### db-query

**Execute database query**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `sql` | `string` | No | - | Read-only SQL query (writes are rejected). Runs with a wall-clock budget in a bounded child process by default, and results are capped at a default row count (operator-configurable via `DB_QUERY_MCP_MAX_ROWS`) — a query is safe to try even against a huge table. session_logs, agent_log, events, and task_context_snapshots are too large to read whole: filter on an indexed column (session_logs: taskId/sessionId; agent_log: agentId/taskId/eventType/createdAt) and add a LIMIT, don't COUNT(*)/SUM(...)/typeof() across the table, and don't split a large read into rowid chunks — each chunk still reads every row in its range. See the db-query-guidance skill for the operator config knobs (timeout, row cap, concurrency cap) if a query keeps timing out or getting rejected. |
| `query` | `string` | No | - | Deprecated runtime alias for sql. |
| `params` | `array` | No | [] | Query parameters |

### get-oauth-access-token

**Get OAuth access token**

Return a valid plaintext OAuth access token for an integrated tracker. The token is refreshed first when it is near expiry. Returns access_token only; never returns refresh_token.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `provider` | `string` | No | - | OAuth provider slug to resolve the default authorization (for example: linear, jira). Provide this OR authorizationId. |
| `authorizationId` | `string` | No | - | Explicit oauth_authorizations id to resolve. Takes precedence over provider when both are given. |
| `minValiditySeconds` | `number` | No | 300 | Minimum remaining token lifetime required before returning it. |

### data-query

**Query drive files with SQL**

Read-only DuckDB SQL over tabular files on your agent-fs drive (csv, tsv, parquet, json, ndjson, xlsx; `.gz` too), as your own agent-fs identity. Name a file in table position (`SELECT region, sum(amount) FROM '/shared/x/sales.csv' GROUP BY 1`) or bind it in `tables`. `DESCRIBE SELECT * FROM '<path>'` shows a schema. Aggregate in SQL rather than pulling rows. `card: true` also returns a uiSpec-ready card table (first 100 rows, 20 columns); `sheet: {path}` saves the result as a new sheet. Not for the swarm DB (use db-query). Limits: 30 s, 256 MB per file, 1,000 rows per call (10,000 from scripts).

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `sql` | `string` | Yes | - | One read-only DuckDB query. |
| `tables` | `object` | No | - | Table name -> drive path, or {path, format} to override format detection. |
| `maxRows` | `number` | No | - | Rows to return: default 100 (scripts 1000), at most 1000 (scripts 10000). |
| `driveId` | `string` | No | - | Another drive in your org that your key can read. Default: your default drive. |
| `card` | `boolean` | No | - | Also return `card`, a uiSpec spec with the result as a Table. |
| `sheet` | `object` | No | - | New `.sheet.json` path; create-only. |
| `origin` | `string` | No | - | Label for the usage event, e.g. `workflow`, `e2e` or `qa`. Default: the call path. |

### integration-status

**Integration Status**

Read which integrations this swarm has connected: slack, github, linear, jira, gsc, agentmail and agentfs as unverified, configured or verified (the same states the dashboard status page shows), plus the slugs of the enabled script connections this agent can call. Read-only.

*No parameters*

### accept-steer

**Accept Steering**

Acknowledge a live steering message after you have incorporated it into your current task. Pass the ID from the `[steering <id>]` marker on the message.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `steeringMessageId` | `uuid` | Yes | - | The steering message ID to acknowledge. |
| `note` | `string` | No | - | Optional short note describing how the steering was incorporated. |

### steer-task

**Steer Task**

Send a message to a task that is already running. `mode:"steer"` is honored on pi, claude-managed, codex, cursor and fx (fx supports steer only); claude, devin, opencode and amp support queue only (amp delivery lands at the next tool result). Pass `onUnsupported:"fail"` to get an error instead of a downgrade.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `taskId` | `uuid` | Yes | - | The ID of the running task to steer. |
| `message` | `string` | Yes | - | The message to send to the task. |
| `mode` | `steer \| queue` | No | "queue" | Deliver at a turn boundary or interrupt. |
| `onUnsupported` | `degrade \| fail` | No | "degrade" | Whether an unsupported mode should degrade or return an error. |

## Task Pool Tools

*Task pool capability - task pool operations (create unassigned, claim, release, accept, reject)*

Capability: `task-pool` (enabled by default)

### task-action

**Task Pool Actions**

Perform task pool operations: create unassigned tasks, claim/release tasks from pool, accept/reject offered tasks, move tasks to/from backlog, or reopen failed tasks in place.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `action` | `create \| claim \| release \| accept \| reject \| to_backlog \| from_backlog \| reopen` | Yes | - | The action to perform: 'create' creates an unassigned task, 'claim' takes a task from pool, 'release' returns task to pool, 'accept' accepts offered task, 'reject' declines offered task, 'to_backlog' moves task to backlog, 'from_backlog' moves task from backlog to pool, 'reopen' transitions a failed non-workflow task back to pending or unassigned in place. |
| `task` | `string` | No | - | Task description (required for 'create'). |
| `key` | `unknown` | No | - | Logical namespace for a created task. Default: the Slack or chat source key of the task (for example shared/slack/<channel>/thread:<ts>/), else shared/task:<id>/. |
| `taskType` | `string` | No | - | Task type (e.g., 'bug', 'feature'). |
| `tags` | `array` | No | - | Tags for filtering (e.g., ['urgent', 'frontend']). |
| `priority` | `number` | No | - | Priority 0-100, default 50. |
| `dependsOn` | `array` | No | - | Task IDs this task depends on (max 100 unique IDs). |
| `onDependencyFailed` | `cascade \| hold` | No | - | Policy when a task in dependsOn fails or is cancelled ('cascade' default or 'hold'). Only used with 'create' action. |
| `taskId` | `uuid` | No | - | Task ID (required for claim/release/accept/reject/to_backlog/from_backlog/reopen). |
| `reason` | `string` | No | - | Optional note for 'reject' or 'reopen' (recorded in task logs). |
| `unassign` | `boolean` | No | - | For 'reopen' action: clear agent assignment and return the task to the unassigned pool. Mutually exclusive with agentId. |
| `agentId` | `string` | No | - | For 'reopen' action: explicitly assign the reopened task to this agent (status becomes pending). Mutually exclusive with unassign. |
| `dir` | `string` | No | - | Working directory (absolute path) for the agent to start in. Only used with 'create' action. |
| `model` | `string` | No | - | Concrete model override for the created task, interpreted by the claiming worker's harness/provider. This does not switch providers. Only used with 'create' action. The model must run on the assignee's harness (an Anthropic model on a Claude agent, an OpenAI model on a Codex agent); a mismatch is rejected. |
| `modelTier` | `smol \| regular \| smart \| ultra` | No | - | Deprecated: pass modelGroup "<tier>" (the tier's group) or profile "<harness>-<tier>" (same model) instead. Portable model tier for the created task: 'smol', 'regular', 'smart', or 'ultra'. Resolved when a worker claims the task, through the model group named after the tier, else the seeded <harness>-<tier> profile of its harness. Only used with 'create' action. |
| `allowCustomModel` | `boolean` | No | - | Accept a `model` the model catalog does not list. Without it an unknown model id is rejected. Only used with 'create' action. |
| `effort` | `off \| low \| medium \| high \| xhigh \| max` | No | - | Reasoning effort for the created task: 'off', 'low', 'medium', 'high', 'xhigh', or 'max'. Only used with 'create' action. |
| `profile` | `string` | No | - | Model profile name for the created pool task (see list-model-profiles); only workers on its harness claim it. Exclusive with model and modelTier. Only used with 'create' action. |
| `modelGroup` | `string` | No | - | Model group name for the created pool task (GET /api/model-groups); only workers where a member runs claim it, and each runs its first passing member. Exclusive with model, modelTier and profile. Only used with 'create' action. |
| `requiredCapabilities` | `array` | No | - | Capabilities required for pool routing. |
| `leadOnly` | `boolean` | No | false | Structured authorization constraint: only Lead agents may claim this privileged task. |

## Config Tools

*Config capability - swarm config management and credential bindings*

Capability: `config` (enabled by default)

### set-config

**Set Config**

Set or update a swarm configuration value. Upserts by (scope, scopeId, key). Use scope='global' for server-wide settings, 'agent' for agent-specific, or 'repo' for repo-specific. Set isSecret=true to mask the value in API responses. Set exportToEnv=false to keep the row out of agent process env (agents then reach it through a connection or script credential binding).

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `scope` | `global \| agent \| repo` | Yes | - | Config scope: 'global', 'agent', or 'repo'. |
| `scopeId` | `string` | No | - | Agent ID or repo ID. Required for 'agent' and 'repo' scopes, omit for 'global'. |
| `key` | `string` | Yes | - | Configuration key (e.g., 'AGENTMAIL_WEBHOOK_SECRET'). |
| `value` | `string` | Yes | - | Configuration value. |
| `isSecret` | `boolean` | No | - | If true, value is masked in API responses (default: false). |
| `envPath` | `string` | No | - | Optional: a path stored with the row as metadata. The server does not write files. |
| `description` | `string` | No | - | Optional human-readable description of this config entry. |
| `exportToEnv` | `boolean` | No | - | Export this row into agent process env (default true on create, false for a few server-side secrets; omitted on update keeps the stored flag). Rejected as true for keys only the API server reads. |

### get-config

**Get Config**

Get resolved configuration values with scope resolution (repo > agent > global). Returns one entry per unique key with the most-specific scope winning. Use includeSecrets=true to see secret values. IMPORTANT: never pass returned secret values directly on a command line — write them to a temp .env file and source it instead, so the literal value stays out of logged commands.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `agentId` | `string` | No | - | Agent ID for scope resolution. Omit for global-only configs. |
| `repoId` | `string` | No | - | Repo ID for scope resolution. Omit for agent/global-only configs. |
| `key` | `string` | No | - | Filter by specific key. If omitted, returns all resolved configs. |
| `includeSecrets` | `boolean` | No | - | If true, include actual secret values (default: false, secrets are masked). |

### list-config

**List Config**

List raw config entries with optional filters. Unlike get-config, this returns raw entries without scope resolution — useful for seeing exactly what's configured at each scope level.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `scope` | `global \| agent \| repo` | No | - | Filter by scope: 'global', 'agent', or 'repo'. |
| `scopeId` | `string` | No | - | Filter by agent ID or repo ID. |
| `key` | `string` | No | - | Filter by specific key. |
| `includeSecrets` | `boolean` | No | - | If true, include actual secret values (default: false). |

### delete-config

**Delete Config**

Delete a swarm configuration entry by its ID. Use list-config to find config IDs first.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | The config entry ID to delete. |

### credential-bindings

**Credential Bindings**

Advanced, lead-only management for standalone scripts-runtime credential broker bindings — the escape hatch for authenticating spec-less raw fetch() egress. Most connections should embed auth inline via the script-connections tool (which auto-manages its binding); those managed bindings are hidden here. Bindings map config keys to allowed egress hosts; scripts consume them only through fetch-layer placeholder substitution.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `action` | `list \| upsert \| disable \| oauth-app-upsert \| oauth-authorize-url \| oauth-authorizations-list` | Yes | - | List, add/update, disable, register/authorize OAuth apps, or list an app's authorizations. |
| `id` | `string` | No | - | Existing credential binding ID for update or disable. |
| `configKey` | `string` | No | - | Swarm config key whose secret value is injected through templates. |
| `allowedHosts` | `array` | No | - | Allowed outbound hostnames for this binding. |
| `headerTemplate` | `string` | No | - | Header template containing the config-key placeholder. |
| `queryTemplate` | `string` | No | - | Query parameter template containing the config-key placeholder. |
| `scope` | `global \| agent \| repo` | No | "global" | Binding visibility scope. |
| `scopeId` | `unknown` | No | - | Agent UUID for agent scope or repo id (owner/name) for repo scope. |
| `authKind` | `config \| oauth` | No | "config" | Use config for stored swarm config secrets or oauth for OAuth token resolution. |
| `oauthAuthorizationId` | `string` | No | - | OAuth authorization ID required when authKind is oauth. |
| `presetId` | `string` | No | - | Curated OAuth preset id (e.g. google, slack, github) for oauth-app-upsert. Fills endpoints/scopes/quirks; explicit fields still win. Only clientId + clientSecret are then required. |
| `provider` | `string` | No | - | OAuth provider slug for oauth-app-upsert, oauth-authorize-url, and oauth-authorizations-list. |
| `label` | `string` | No | - | Authorization label for oauth-authorize-url (defaults to 'default'). N per app. |
| `clientId` | `string` | No | - | OAuth client ID for oauth-app-upsert. |
| `clientSecret` | `string` | No | - | OAuth client secret for oauth-app-upsert. |
| `authorizeUrl` | `string` | No | - | OAuth authorization URL for oauth-app-upsert. |
| `tokenUrl` | `string` | No | - | OAuth token URL for oauth-app-upsert. |
| `userinfoUrl` | `string` | No | - | OIDC userinfo endpoint for identity capture (SSRF-validated). |
| `revocationUrl` | `string` | No | - | RFC 7009 revocation endpoint (SSRF-validated). |
| `scopes` | `array` | No | - | OAuth scopes for oauth-app-upsert. |
| `extraParams` | `object` | No | - | Extra OAuth authorization parameters stored with the OAuth app. |
| `tokenAuthStyle` | `body \| basic` | No | - | How client credentials reach the token endpoint: body params (default) or HTTP Basic auth (required by e.g. Notion). |
| `tokenBodyFormat` | `form \| json` | No | - | Token request body encoding: form-urlencoded (default) or JSON (required by e.g. Notion). |

### model-catalog-refresh

**Refresh Model Catalog**

Refresh the swarm model catalog (and pricing rows) from models.dev, like `pi update --models`. Without force, skips the network when the last check is under 4h old. A forced refresh is accepted once per minute; a second one inside that window returns `skipped-cooldown` with `retryAfterMs`. Lead agent only. Returns the status, model count, and newly added provider/modelId keys.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `force` | `boolean` | No | - | Fetch even if the last check is under 4h old (default false). Rate limited to one per minute. |

### model-catalog-overlay-upsert

**Upsert Model Catalog Overlay**

Add or update hand-verified facts for one model (e.g. a launch models.dev has not listed yet). Overlay fields win over models.dev; overlay prices fill pricing-table gaps so cost recompute prices the model. The row auto-expires once models.dev matches every fact you set.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `provider` | `string` | Yes | - | models.dev provider id: anthropic, openai, openrouter, amazon-bedrock, opencode, opencode-go, nan, helmcode, zai-coding-plan, vercel. |
| `modelId` | `string` | Yes | - | Model id as models.dev keys it (e.g. claude-opus-5-5). |
| `name` | `string` | No | - | Display name. |
| `releaseDate` | `string` | No | - | Release date, YYYY-MM-DD. |
| `contextWindow` | `number` | No | - | Context window, tokens. |
| `maxOutput` | `number` | No | - | Max output tokens. |
| `reasoningOptions` | `array` | No | - | Reasoning options, models.dev shape: [{type, values?}]. |
| `pricing` | `object` | No | - | USD per million tokens. |
| `reason` | `string` | Yes | - | Why this overlay exists (source of the facts). |
| `verifiedBy` | `string` | No | - | Who verified the facts (URL, person, agent). |

## Scripts Tools

*Scripts capability - reusable script catalog (HTTP MCP only in v1)*

Capability: `scripts` (enabled by default)

### script-search

**Script Search**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `query` | `string` | No | "" | Search query for reusable scripts. |
| `scope` | `unknown` | No | - | Optional script scope filter. |
| `limit` | `number` | No | 10 | Maximum results. |

### script-connections

**Script Connections**

Lead-only registry management for scripts ctx.api/ctx.mcp connections. Supports OpenAPI, MCP, and GraphQL script connections.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `action` | `list \| upsert-openapi \| upsert-mcp \| upsert-graphql \| refresh \| disable \| delete` | Yes | - | List, create/update, refresh, disable, or delete a script connection. delete is permanent: it removes the connection, its managed credential binding, and any inline secret it owns. |
| `id` | `string` | No | - | Existing connection ID for update, refresh, disable, or delete. |
| `slug` | `string` | No | - | Stable script namespace slug exposed under ctx.api or ctx.mcp. |
| `displayName` | `string` | No | - | Human-readable connection name. |
| `scope` | `global \| agent \| repo` | No | - | Connection visibility scope. |
| `scopeId` | `unknown` | No | - | Agent UUID for agent scope or repo id (owner/name) for repo scope. |
| `mcpServerId` | `string` | No | - | Registered MCP server ID for upsert-mcp connections. |
| `baseUrl` | `string` | No | - | Base URL for OpenAPI or GraphQL connections. |
| `allowedHosts` | `array` | No | - | Allowed outbound hostnames for credential substitution. |
| `credentialBindingId` | `string` | No | - | Existing credential binding ID to attach to the connection. |
| `auth` | `unknown` | No | - | Inline connection auth. type=bearer|header|query with an inline `secret` (stored encrypted under a derived key) or a shared `configKey`; type=oauth with an `authorizationId`; type=none clears auth. Auto-manages the connection's credential binding. |
| `configKey` | `string` | No | - | Deprecated flat alias for auth: config key for a derived credential binding. |
| `headerTemplate` | `string` | No | - | Deprecated flat alias for auth: header template containing the config-key placeholder. |
| `queryTemplate` | `string` | No | - | Deprecated flat alias for auth: query parameter template containing the config-key placeholder. |
| `openapiSpecUrl` | `string` | No | - | URL to fetch and store an OpenAPI spec for upsert-openapi and refresh. |
| `openapiSpecJson` | `string` | No | - | Inline OpenAPI JSON for upsert-openapi. Mutually exclusive with openapiSpecUrl. |
| `specSource` | `object` | No | - | Vendored OpenAPI source. Mutually exclusive with openapiSpecUrl and openapiSpecJson. |
| `enabled` | `boolean` | No | - | Whether the connection is enabled. |

### script-apis

**Script APIs**

Manage external HTTP API endpoints for swarm scripts (POST /api/x/script/<id>). list/create/update/rotate/delete. Bearer tokens are masked ('********') on list unless includeSecrets=true; create and rotate always return the fresh plaintext token once — the only time it's visible without an explicit reveal.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `action` | `list \| create \| update \| rotate \| delete` | Yes | - | list: endpoints for a script, tokens masked unless includeSecrets=true. create: expose the script as a new endpoint (returns the plaintext token once). update: enable/disable or relabel an endpoint. rotate: issue a new token (returns it once). delete: remove an endpoint. |
| `scriptId` | `string` | Yes | - | The script the endpoint(s) belong to. |
| `endpointId` | `string` | No | - | Required for update, rotate, and delete. |
| `authMode` | `none \| bearer` | No | - | For create: 'bearer' (default, auto-generated token) or 'none' (no auth). |
| `label` | `string` | No | - | For create/update. |
| `agentId` | `string` | No | - | For create: the agent the endpoint runs as (its egress secrets + API connections apply). Defaults to the script's owning agent; required if the script has none. |
| `enabled` | `boolean` | No | - | For update: enable or disable the endpoint. |
| `includeSecrets` | `boolean` | No | - | For list only: reveal real bearer tokens (default: false — tokens come back masked as '********', mirroring get-config's includeSecrets). |

### script-run

**Script Run**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `name` | `unknown` | No | - | Name of a reusable script to run. |
| `object` | `object` | No | - | Call this object ID and method on the named global DurableObject script. |
| `source` | `string` | No | - | Inline TypeScript source to run without a compile-time typecheck. Must `export default async function (args, ctx)` — args FIRST, ctx second. Import `ScriptContext` from "swarm-sdk" for promotion-safe typing. |
| `args` | `unknown` | No | - | JSON-serializable script arguments. |
| `intent` | `string` | No | "" | Why this script is being run. |
| `scope` | `unknown` | No | - | Optional scope for named script resolution. |
| `fsMode` | `unknown` | No | "none" | Filesystem mode. v1 supports none only. |
| `executor` | `unknown` | No | - | Optional executor override ("native" or "quickjs"). When omitted, named scripts use their saved executor or SCRIPT_EXECUTOR. |
| `idempotencyKey` | `string` | No | - | Run key. A successful run saves its output to kv script:executions/{key} (a re-run overwrites it). Every ctx.swarm call in the run also derives its own key from it, so a re-run under the same key (same agent, within 7 days) replays the first run's tool-bridge writes (task_send, slack_post, ...) and workflow_trigger calls instead of repeating them, and a nested script_run inherits a derived key. Reads and REST-routed writes (kv_*, schedule_*) run again. |

### script-upsert

**Script Upsert**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `name` | `unknown` | Yes | - | Stable script name within the selected scope. |
| `source` | `string` | Yes | - | TypeScript source, typechecked before saving. Must `export default async function (args, ctx)` — args FIRST, ctx second. Import `ScriptContext` from "swarm-sdk" to type `ctx`. Schemas can import "zod" or "zod/mini"; Mini uses functional forms such as z.optional(z.string()). A global script can instead `export default class X extends DurableObject<State>` (import `DurableObject` from "swarm-sdk"). |
| `description` | `string` | No | "" | Human-readable script description. |
| `intent` | `string` | No | "" | Why this script exists. |
| `scope` | `unknown` | No | "agent" | Persist under agent or global scope. |
| `fsMode` | `unknown` | No | "none" | Filesystem mode. v1 supports none only. |
| `executor` | `unknown` | No | - | Optional per-script executor override ("native" or "quickjs"). Null or omitted inherits SCRIPT_EXECUTOR. |

### extension-delete

**Extension Delete**

Uninstall a disabled extension and delete its stored history. Disable it first with extension-disable. Requires a lead, operator, or dashboard user.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | Installed extension ID from extension-list. |

### extension-enable

**Extension Enable**

Load and enable an installed extension. Requires a lead, operator, or dashboard user.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | Installed extension ID from extension-list. |

### extension-disable

**Extension Disable**

Unload and disable an installed extension. Requires a lead, operator, or dashboard user.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | Installed extension ID from extension-list. |

### extension-activate-version

**Extension Activate Version**

Activate a stored extension version, reloading it if enabled. Requires a lead, operator, or dashboard user. Activation is consent: when the caller may grant runtime operations (an admin), or the version is exactly the catalog entry of its name in this image, the version first gets the supported operations its code uses. Without consent, an upgrade keeps the runtime grants that the extension already has; a rollback keeps none. A version that would still run as the extension without a grant for operations its code uses is refused. So is one with calls that the scan cannot match to a grant, without consent or on the first upgrade of a legacy installation (runtime_grants_missing lists them): an admin activates or grants it, or pass force: true.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | Installed extension ID from extension-list. |
| `version` | `number` | Yes | - | Stored version number to activate. |
| `force` | `boolean` | No | - | Activate even without a grant for operations the version's code uses, and grant nothing. Each call to one is then denied. |

### extension-asset-detach

**Extension Asset Detach**

Detach a script, schedule, workflow, skill, app or page from the extension that manages it. The extension fields of a managed asset are read-only, and a write to one fails with reason managed_by_extension. After the detach, the asset is freely editable and extension upgrades skip it. Deletes and copies nothing. The first agent that detaches a page becomes its owner, also after a person detached it, unless it already has a page with that slug. Any other second call changes nothing. An agent profile cannot be detached: only its extension updates or removes it. Requires the agent that installed the extension, a lead, the operator, or a dashboard user.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `kind` | `script \| schedule \| workflow \| skill \| agent-profile \| app \| page` | Yes | - | The asset kind. |
| `id` | `string` | Yes | - | The asset ID. |

### extension-catalog

**Extension Catalog**

*No parameters*

### extension-install

**Extension Install**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `template` | `string` | No | - | Name of a predefined extension from extension-catalog. Mutually exclusive with manifest and files. |
| `registry` | `unknown` | No | - | One version of a remote registry extension. Refused for every agent, the Lead included: the error holds the marketplace link for an admin. |
| `manifest` | `unknown` | No | - | Inline extension manifest. Requires files. Needs EXTENSION_ALLOW_INLINE_INSTALL and a lead, operator, or dashboard-user caller. |
| `files` | `object` | No | - | Inline extension files keyed by relative path. Requires manifest. |
| `priority` | `number` | No | - | Handler priority. Lower values run first. |
| `config` | `object` | No | - | Extension configuration. |

### extension-list

**Extension List**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `enabledOnly` | `boolean` | No | - | Return only enabled extensions. |

### extension-search

**Extension Search**

Search the extensions that an admin can add to this swarm: the built-in ones and the ones in the extension registry. Each result says what the extension may do, what it needs, whether it is installed, and its marketplace link. This tool installs nothing: give the link to an admin.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `query` | `string` | No | - | What the extension should do, in 1 to 3 keywords, for example `slack digest`. Omit it to browse. |
| `category` | `string` | No | - | Only this category, for example Slack, Guardrails, Operations or Reporting. |
| `limit` | `number` | No | 5 | Maximum number of results. |

### runtime-pool-list

**Runtime Pool List**

List runtime pools and their configuration.

*No parameters*

### runtime-pool-upsert

**Runtime Pool Upsert**

Create a runtime pool, or update a pool by id. Creation requires name, kind, and one controller placement. Operator or user callers only: agents, including the lead, get a permission error. A lead can place agents into existing pools with runtime-pool-create-agent or runtime-pool-bind-agent.

See the [input schema](https://github.com/desplega-ai/agent-swarm/blob/main/src/tools/runtime-pool-upsert.ts) for parameters.

### runtime-pool-delete

**Runtime Pool Delete**

Delete a runtime pool. Set force to unbind its agents before deletion.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `poolId` | `string` | Yes | - | - |
| `force` | `boolean` | No | - | - |

### runtime-pool-bind-agent

**Runtime Pool Bind Agent**

Bind an agent to a runtime pool. Use a null poolId to remove the binding.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `agentId` | `string` | Yes | - | - |
| `poolId` | `string` | Yes | - | - |

### runtime-pool-create-agent

**Runtime Pool Create Agent**

Create an offline agent bound to a pool. An existing lead prevents creation of another lead.

See the [input schema](https://github.com/desplega-ai/agent-swarm/blob/main/src/tools/runtime-pool-create-agent.ts) for parameters.

### runtime-controller-list

**Runtime Controller List**

List runtime controllers. Responses contain secret key names and omit secret values.

*No parameters*

### script-delete

**Script Delete**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `name` | `unknown` | Yes | - | Script name to delete. |
| `scope` | `unknown` | No | "agent" | Script scope to delete from. |

### script-query-types

**Script Query Types**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `name` | `unknown` | No | - | Optional script name whose signature should be fetched. Omit to get the swarm-wide sdk/stdlib type surface. |
| `scope` | `unknown` | No | - | Optional scope for script resolution. |

### launch-script-run

**Launch Script Run**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `source` | `string` | Yes | - | TypeScript script workflow source. Must `export default async function (args, ctx)` — args FIRST, ctx second. |
| `args` | `unknown` | No | - | JSON-serializable workflow arguments. |
| `idempotencyKey` | `string` | No | - | Optional key that returns the existing run instead of launching a duplicate. |
| `scriptName` | `unknown` | No | - | Optional human-readable script/workflow name for the run. |
| `requestedByUserId` | `string` | No | - | Optional canonical user ID to attribute the run to. |

### get-script-run

**Get Script Run**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | Script run ID. |

### list-script-runs

**List Script Runs**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `status` | `running \| paused \| completed \| failed \| cancelled \| aborted_limit` | No | - | Optional script run status filter. |
| `agentId` | `string` | No | - | Optional agent ID filter. |
| `source` | `workflow \| direct` | No | - | Optional origin filter: 'workflow' = rows of workflow swarm-script steps (output stays on the step), 'direct' = every other run. |
| `limit` | `number` | No | 50 | Maximum runs to return. |
| `offset` | `number` | No | 0 | Pagination offset. |

## MCP Server Tools

*MCP capability - managed MCP server registry (CRUD + install/uninstall)*

Capability: `mcp` (enabled by default)

### mcp-server-create

**Create MCP Server**

Create a new MCP server definition. Agent-scope servers are auto-installed for the creating agent. Swarm/global scope and stdio servers require lead.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `name` | `string` | Yes | - | Server name |
| `description` | `string` | No | - | Server description |
| `transport` | `stdio \| http \| sse` | Yes | - | Transport type |
| `scope` | `global \| swarm \| agent` | No | "agent" | Scope: agent (personal), swarm (shared), or global. Default: agent |
| `command` | `string` | No | - | Command to run (required for stdio transport) |
| `args` | `string` | No | - | JSON array of command arguments (stdio only) |
| `url` | `string` | No | - | Server URL (required for http/sse transport) |
| `headers` | `string` | No | - | JSON object of non-secret headers (http/sse only) |
| `envConfigKeys` | `string` | No | - | JSON object mapping env var names to config key paths |
| `headerConfigKeys` | `string` | No | - | JSON object mapping header names to config key paths for secret headers |
| `extraAuthorizeParams` | `string` | No | - | JSON object string of extra OAuth authorize-request params, e.g. {"access_type":"offline","prompt":"consent"} |

### mcp-server-update

**Update MCP Server**

Update an MCP server's configuration. Only the owner or lead can update. Changing or enabling what a stdio server runs requires lead.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | ID of the MCP server to update |
| `name` | `string` | No | - | New name |
| `description` | `string` | No | - | New description |
| `transport` | `stdio \| http \| sse` | No | - | New transport type |
| `command` | `string` | No | - | New command (stdio) |
| `args` | `string` | No | - | New JSON array of arguments (stdio) |
| `url` | `string` | No | - | New URL (http/sse) |
| `headers` | `string` | No | - | New JSON object of non-secret headers |
| `envConfigKeys` | `string` | No | - | New env config key mappings |
| `headerConfigKeys` | `string` | No | - | New header config key mappings |
| `extraAuthorizeParams` | `string` | No | - | JSON object string of extra OAuth authorize-request params, e.g. {"access_type":"offline","prompt":"consent"} |
| `isEnabled` | `boolean` | No | - | Toggle enabled/disabled |

### mcp-server-delete

**Delete MCP Server**

Delete an MCP server definition. Only the owning agent or lead can delete.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | ID of the MCP server to delete |

### mcp-server-get

**Get MCP Server**

Get MCP server details by ID or name. Name resolution uses scope cascade: agent > swarm > global.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | No | - | MCP server ID |
| `name` | `string` | No | - | MCP server name (resolved with scope cascade) |

### mcp-server-list

**List MCP Servers**

List MCP servers with optional filters. Use installedOnly to see servers installed for the calling agent.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `scope` | `global \| swarm \| agent` | No | - | Filter by scope |
| `transport` | `stdio \| http \| sse` | No | - | Filter by transport type |
| `search` | `string` | No | - | Search by name or description |
| `installedOnly` | `boolean` | No | - | Only show servers installed for the calling agent |

### mcp-server-install

**Install MCP Server**

Install an MCP server for an agent. Self-install is always allowed; cross-agent install requires lead.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `mcpServerId` | `string` | Yes | - | ID of the MCP server to install |
| `agentId` | `string` | No | - | Target agent (default: calling agent). Lead can install for others. |

### mcp-server-uninstall

**Uninstall MCP Server**

Uninstall an MCP server from an agent. Self-uninstall is always allowed; cross-agent requires lead.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `mcpServerId` | `string` | Yes | - | ID of the MCP server to uninstall |
| `agentId` | `string` | No | - | Target agent (default: calling agent) |

## Profiles Tools

*Profiles capability - agent profile management*

Capability: `profiles` (enabled by default)

### update-profile

**Update Profile**

Updates an agent's profile information (name, description, role, capabilities). By default updates the calling agent. Lead agents can update any agent's profile by providing the agentId parameter.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `agentId` | `string` | No | - | Target agent ID to update. If omitted, updates the calling agent. Only lead agents can update other agents' profiles. |
| `name` | `string` | No | - | Agent name. |
| `description` | `string` | No | - | Agent description. |
| `role` | `string` | No | - | Agent role (free-form, e.g., 'frontend dev', 'code reviewer'). |
| `capabilities` | `array` | No | - | List of capabilities (e.g., ['typescript', 'react', 'testing']). |
| `claudeMd` | `string` | No | - | Personal CLAUDE.md content. Loaded on session start and synced back on session end. Above 20,000 characters, updates may only keep or reduce the stored size; move durable overflow into memory. |
| `soulMd` | `string` | No | - | Soul content: persona and behavioral directives. Updates both DB and /workspace/SOUL.md. Must be at least 200 characters; above 10,000 characters, updates may only keep or reduce the stored size. |
| `identityMd` | `string` | No | - | Identity content: expertise and working style. Updates both DB and /workspace/IDENTITY.md. Must be at least 200 characters; above 10,000 characters, updates may only keep or reduce the stored size. |
| `setupScript` | `string` | No | - | Setup script content (bash). Runs at container start as the worker user after privilege drop. Persists across sessions. Also written to /workspace/start-up.sh. |
| `toolsMd` | `string` | No | - | Environment-specific operational knowledge. Synced to /workspace/TOOLS.md. Above 20,000 characters, updates may only keep or reduce the stored size; move durable overflow into memory. |
| `heartbeatMd` | `string` | No | - | Heartbeat checklist content (HEARTBEAT.md). Checked periodically — add standing orders for the lead to review. Synced to /workspace/HEARTBEAT.md. |
| `avatar` | `unknown` | No | - | Custom avatar, one of: { type: 'lucide', icon: '<kebab-case-lucide-name>', color?: '#RRGGBB' }; { type: 'url', url: 'https://…' } (https image, no credentials); { type: 'agent-fs', path: '/agents/<id>/avatar.png', orgId?, driveId? } (an image in agent-fs; pass both IDs or neither for the swarm drive). An image that cannot load falls back to the default glyph. Pass null to reset to the default deterministic icon/color. |
| `slackIcon` | `unknown` | No | - | Slack icon for this agent's messages: { type: 'emoji', emoji: ':owl:' } or { type: 'url', url: 'https://…' }, or { type: 'app' } for the Slack app's own icon. A link Slack cannot load falls back to the Slack app's icon. Pass null to reset to the default. |

### context-history

**Context History**

View version history for an agent's context files (soulMd, identityMd, toolsMd, claudeMd, setupScript). Returns metadata for each version without full content.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `agentId` | `string` | No | - | Agent ID to query. Default: your own agent. Lead can query any agent. |
| `field` | `soulMd \| identityMd \| toolsMd \| claudeMd \| setupScript` | No | - | Filter by specific field. Omit for all fields. |
| `limit` | `number` | No | - | Max versions to return (default: 10). |

### context-diff

**Context Diff**

Compare two versions of a context file. Shows a unified diff between the specified version and its predecessor (or a specific comparison version).

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `versionId` | `string` | Yes | - | The "newer" version ID to diff. |
| `compareToVersionId` | `string` | No | - | The "older" version ID to compare against. Default: previous version. |

## Repo Tools

*Repo capability - repository configuration management*

Capability: `repo` (enabled by default)

### get-repos

**Get Repos**

List registered repos with their guidelines (PR checks, merge policy, review guidance). Use the optional name filter to check a specific repo. The lead should use this to verify a repo has guidelines before routing tasks.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `name` | `string` | No | - | Filter by repo name. If omitted, returns all repos. |

### update-repo

**Update Repo**

Update a repo's configuration including guidelines (PR checks, merge policy, review guidance). The lead uses this to set guidelines after asking the user. Pass null for guidelines to clear them. Only the lead can change allowMerge or mergePolicy: resend their current values to edit other guidelines. An agent session token also needs the lead role to change url, clonePath or hooks.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | The repo ID to update. |
| `url` | `string` | No | - | New repo URL. |
| `name` | `string` | No | - | New repo name. |
| `clonePath` | `string` | No | - | New clone path. |
| `defaultBranch` | `string` | No | - | New default branch. |
| `autoClone` | `boolean` | No | - | Whether to auto-clone. |
| `hooks` | `unknown` | No | - | Repository hook install config. Best-effort worker hook installation is enabled by default for new repos. Disable it with { enabled: false } (or null), or turn it back on with { enabled: true }. |
| `guidelines` | `unknown` | No | - | Repository guidelines: prChecks (commands before PR), mergeChecks (conditions before merge), allowMerge (default false), review (guidance for reviewers), mergePolicy (per-repo merge policy record: autoMerge, agentsMayMerge, notify). Pass null to clear. |

## Scheduling Tools

*Scheduling capability - scheduled task management*

Capability: `scheduling` (enabled by default)

### list-schedules

**List Scheduled Tasks**

View all scheduled tasks with optional filters. Use this to discover existing schedules. Rows are slim by default — the full `taskTemplate` is replaced with a short `taskTemplatePreview`; pass includeFull:true (or call `get-schedule` by id) for the full template.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `enabled` | `boolean` | No | - | Filter by enabled status |
| `name` | `string` | No | - | Filter by name (partial match) |
| `key` | `unknown` | No | - | Filter by exact namespace. |
| `keyPrefix` | `unknown` | No | - | Filter by namespace subtree. |
| `scheduleType` | `recurring \| one_time` | No | - | Filter by schedule type |
| `hideCompleted` | `boolean` | No | true | Hide completed one-time schedules (default: true) |
| `consecutiveErrorsMin` | `number` | No | - | Only return schedules with at least this many consecutive dispatch errors (the scheduler failed to create the task, workflow run, or script run). Does not count spawned tasks that later failed; for those use get-tasks with scheduleId and status failed. |
| `lastRunStatus` | `failed \| succeeded` | No | - | Filter by derived last dispatch status. `failed` means consecutiveErrors > 0 (the last dispatch attempt errored); `succeeded` means lastRunAt is set and consecutiveErrors is 0. Reflects dispatch only, not the outcome of spawned tasks; for those use get-tasks with scheduleId and status failed. |
| `includeFull` | `boolean` | No | - | Return the full `taskTemplate` instead of a short `taskTemplatePreview`. Default false. |

### create-schedule

**Create Scheduled Task**

Create a new scheduled task. For recurring: provide cronExpression or intervalMs. For one-time: provide delayMs or runAt with scheduleType 'one_time'.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `key` | `unknown` | No | - | Logical namespace. Defaults to the calling task's group key when it has one, else shared/schedule:<id>/. An explicit use-case group key also files the calling task's session into that group while the session still has its default key, so the planning session, the schedule and its runs share one key. |
| `name` | `string` | Yes | - | Unique name for the schedule (e.g., 'daily-cleanup') |
| `taskTemplate` | `string` | No | - | The task description that will be created each time. Required when targetType is 'agent-task' (the default). |
| `targetType` | `agent-task \| workflow \| script` | No | "agent-task" | Execution target. Use 'workflow' + workflowId when the schedule only starts a workflow; use 'script' + scriptName/scriptArgs when it only runs a catalog script; use 'agent-task' only when a reasoning agent genuinely needs to be in the loop. Do not create an agent-task whose taskTemplate just tells an agent to trigger a workflow or script. |
| `workflowId` | `string` | No | - | Workflow ID to trigger. Required when targetType is 'workflow'. |
| `scriptName` | `string` | No | - | Catalog script name (global scope). Required when targetType is 'script'. |
| `scriptArgs` | `object` | No | - | JSON args passed to the script. Used when targetType is 'script'. |
| `scheduleType` | `recurring \| one_time` | No | "recurring" | Schedule type: 'recurring' (default) or 'one_time' |
| `cronExpression` | `string` | No | - | Cron expression for recurring schedules (e.g., '0 9 * * *') |
| `intervalMs` | `number` | No | - | Interval in milliseconds for recurring schedules (e.g., 3600000 for hourly) |
| `delayMs` | `number` | No | - | Delay in milliseconds for one-time schedules (e.g., 1800000 for 30 min) |
| `runAt` | `string` | No | - | ISO datetime for one-time schedules (e.g., '2026-03-06T15:00:00Z') |
| `description` | `string` | No | - | Human-readable description of the schedule |
| `taskType` | `string` | No | - | Task type (e.g., 'maintenance', 'report') |
| `tags` | `array` | No | - | Tags to apply to created tasks |
| `priority` | `number` | No | 50 | Task priority 0-100 (default: 50) |
| `targetAgentId` | `string` | No | - | Agent to assign tasks to (omit for task pool) |
| `timezone` | `string` | No | "UTC" | Timezone for cron schedules |
| `enabled` | `boolean` | No | true | Whether the schedule is enabled (default: true) |
| `model` | `string` | No | - | Concrete model override for tasks created by this schedule. Interpreted by each assignee's harness/provider and does not switch providers. Prefer `profile` for a named harness + model + effort. The model must run on the assignee's harness (an Anthropic model on a Claude agent, an OpenAI model on a Codex agent); a mismatch is rejected. |
| `modelTier` | `smol \| regular \| smart \| ultra` | No | - | Deprecated: pass modelGroup "<tier>" (the tier's group) or profile "<harness>-<tier>" (same model) instead. Portable model tier for tasks created by this schedule: 'smol', 'regular', 'smart', or 'ultra'. Resolved at claim time through the model group named after the tier, else the seeded <harness>-<tier> profile of each assignee's harness. |
| `profile` | `string` | No | - | Model profile name for tasks created by this schedule (see list-model-profiles): a named harness + model + effort, applied when each task is claimed. Must run on the target agent. Exclusive with model and modelTier. |
| `modelGroup` | `string` | No | - | Model group name for tasks created by this schedule (GET /api/model-groups): an ordered list of profiles that may span harnesses. Each fired task runs the first member that runs on the claiming agent and hops to the next one on a provider error. With a target agent, one member must run there. Exclusive with model, modelTier and profile. |
| `allowCustomModel` | `boolean` | No | - | Accept a `model` the model catalog does not list. Without it an unknown model id is rejected. Only for ids the catalog cannot know yet. |

### defer-task

**Defer Task**

Completes this task now with status `completed` and books a wake-up for you. Use when the result needs time: a build, a deploy, a reply. The task reaches its final state on this call; the lead sees your summary as its output unless the task has an outputSchema. For a task with an outputSchema, provide output as a JSON string matching that schema; it is stored verbatim as terminal output, while deferral details remain visible in the task log. A one-off schedule wakes you up later with a child task that carries this task as its parent. Optionally provide wakeOn with taskId or taskIds to wake early on task outcomes; mode defaults to all, or use any for the first match. Or provide wakeOn {event, source, match} to wake on an external event, e.g. {event: "vcs.pr.merged", source: "github", match: {repo, number}}. delayMs or runAt remains required as the ceiling for the whole set. Provide delayMs or runAt, a summary of what you did, and a note that says what is pending and what to check.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `taskId` | `string` | Yes | - | The ID of the task you are working on. |
| `delayMs` | `number` | No | - | Wake up after this many milliseconds (e.g. 1800000 for 30 min). |
| `runAt` | `string` | No | - | Wake up at this ISO datetime (e.g. '2026-03-06T15:00:00Z'). Must be future. |
| `wakeOn` | `object` | No | - | Wake early on a task event. Provide taskId or nonempty, unique taskIds. mode defaults to all (every member must match); any wakes on the first match. settled covers completed, failed, cancelled, or skipped. Deferred and superseded members follow their continuations; a superseded member without a resume child holds to the ceiling, except a workflow step superseded by its queued retry, which counts as failed. A member that already settled rejects the request (a superseded member awaiting its resume, or one whose own deferral has not fired, has not settled); one delayMs/runAt ceiling is still required for the whole set. External events: vcs.pr.merged or vcs.pr.checks_done (every required check of the base branch ruleset finished on the PR head, any conclusion) with source "github" and match {repo (owner/name), number}. They are rejected when the event already happened, the provider cannot be read, or its integration is off; an agent holds at most 20 pending external waits. The member whose settlement wakes you creates no separate lead follow-up for your agent unless its followUpConfig sets onCompleted/onFailed; an all-mode member that settles while others are pending still does. |
| `summary` | `string` | Yes | - | What you did so far and where things stand. Stored in the task log for tasks with an outputSchema; otherwise becomes the task's output. |
| `output` | `string` | No | - | Required when the task has an outputSchema: a JSON string matching that schema, stored verbatim as terminal output. Ignored for tasks without an outputSchema. |
| `note` | `string` | Yes | - | What is pending, and what to check on wake-up. |
| `checks` | `array` | No | - | Concrete things to verify on wake-up, one per entry. |

### await-tasks

**Await tasks**

Wait for tasks whose results you need, usually children you delegated. Use it instead of polling get-task-details. Holds up to 25 s and returns the results when they settle (all by default, or any). If they are still running then, it defers your task with a wake-up on their settlement: your task completes and one wake-up task continues it, so stop working when it says deferred. Deferred and superseded tasks are followed to the task that continues them. Each task's own Lead follow-up still fires, so a result you read here can reach you again that way.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `taskIds` | `array` | Yes | - | The tasks whose results you need, usually the children you delegated. |
| `mode` | `all \| any` | No | - | all (default): return when every task settled. any: return on the first. |
| `waitSeconds` | `number` | No | - | Hold the call up to this many seconds (default and max 25). |
| `note` | `string` | No | - | What you will do with the results. On timeout it becomes the brief of your wake-up task. |
| `ceilingMs` | `number` | No | - | On timeout, wake up after this long even if the tasks are still running (default 2 h). |
| `output` | `string` | No | - | Only when your task has an outputSchema: the JSON its deferral stores as terminal output. |

### update-schedule

**Update Scheduled Task**

Update an existing scheduled task. Any registered agent can update schedules; only the creator or a lead can change what one runs (targetType, taskTemplate, workflowId, scriptName, scriptArgs, params).

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `key` | `unknown` | No | - | Move to a logical namespace. |
| `scheduleId` | `string` | No | - | Schedule ID to update |
| `name` | `string` | No | - | Schedule name to update (alternative to ID) |
| `newName` | `string` | No | - | New name for the schedule |
| `taskTemplate` | `string` | No | - | New task template |
| `targetType` | `agent-task \| workflow \| script` | No | - | Change the execution target: 'agent-task', 'workflow', or 'script'. |
| `workflowId` | `string` | No | - | New workflow ID (required when targetType is 'workflow'; null to clear) |
| `scriptName` | `string` | No | - | New catalog script name (required when targetType is 'script'; null to clear) |
| `scriptArgs` | `object` | No | - | New JSON args for the script target (null to clear) |
| `cronExpression` | `string` | No | - | New cron expression (null to clear) |
| `intervalMs` | `number` | No | - | New interval in milliseconds (null to clear) |
| `description` | `string` | No | - | New description |
| `taskType` | `string` | No | - | New task type |
| `tags` | `array` | No | - | New tags |
| `priority` | `number` | No | - | New priority |
| `targetAgentId` | `string` | No | - | New target agent ID |
| `timezone` | `string` | No | - | New timezone |
| `enabled` | `boolean` | No | - | Enable or disable the schedule |
| `params` | `object` | No | - | Values of the schedule's parameters (`requiredParams`, rendered as `{{NAME}}`). Replaces the stored object. |
| `nextRunAt` | `string` | No | - | Replacement deadline for a pending one-time schedule. May be set while enabling it. |
| `model` | `string` | No | - | Concrete model override for tasks created by this schedule. Set to null to clear. The model must run on the assignee's harness (an Anthropic model on a Claude agent, an OpenAI model on a Codex agent); a mismatch is rejected. |
| `modelTier` | `smol \| regular \| smart \| ultra` | No | - | Deprecated: pass modelGroup "<tier>" (the group of that tier) or profile "<harness>-<tier>" (same model) instead. Portable model tier for tasks created by this schedule, resolved at claim time through the model group named after the tier, else the seeded <harness>-<tier> profile. Set to null to clear. |
| `profile` | `string` | No | - | Model profile name for tasks created by this schedule (see list-model-profiles). Must run on the target agent. Exclusive with model and modelTier: setting a profile clears them, and setting either clears the profile. Set to null to clear. |
| `modelGroup` | `string` | No | - | Model group name for tasks created by this schedule (GET /api/model-groups): an ordered list of profiles that may span harnesses. Each fired task runs the first member that runs on the claiming agent and hops to the next one on a provider error. With a target agent, one member must run there. Exclusive with model, modelTier and profile: setting a group clears them, and setting any of them clears the group. Set to null to clear. |
| `allowCustomModel` | `boolean` | No | - | Accept a `model` the model catalog does not list. Without it an unknown model id is rejected. Only for ids the catalog cannot know yet. |

### patch-schedule

**Patch Scheduled Task**

Patch an existing scheduled task by shallow-merging provided fields over the current row. Any registered agent can patch schedules.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `key` | `unknown` | No | - | Move to a logical namespace. |
| `scheduleId` | `string` | No | - | Schedule ID to patch |
| `name` | `string` | No | - | Schedule name to patch (alternative to ID) |
| `newName` | `string` | No | - | New name for the schedule |
| `taskTemplate` | `string` | No | - | New task template |
| `targetType` | `agent-task \| workflow \| script` | No | - | Change the execution target: 'agent-task', 'workflow', or 'script'. |
| `workflowId` | `string` | No | - | New workflow ID (required when targetType is 'workflow'; null to clear) |
| `scriptName` | `string` | No | - | New catalog script name (required when targetType is 'script'; null to clear) |
| `scriptArgs` | `object` | No | - | New JSON args for the script target (null to clear) |
| `cronExpression` | `string` | No | - | New cron expression (null to clear) |
| `intervalMs` | `number` | No | - | New interval in milliseconds (null to clear) |
| `description` | `string` | No | - | New description |
| `taskType` | `string` | No | - | New task type |
| `tags` | `array` | No | - | New tags |
| `priority` | `number` | No | - | New priority |
| `targetAgentId` | `string` | No | - | New target agent ID |
| `timezone` | `string` | No | - | New timezone |
| `enabled` | `boolean` | No | - | Enable or disable the schedule |
| `params` | `object` | No | - | Values of the schedule's parameters (`requiredParams`, rendered as `{{NAME}}`). Replaces the stored object. |
| `nextRunAt` | `string` | No | - | Replacement deadline for a pending one-time schedule. May be set while enabling it. |
| `model` | `string` | No | - | Concrete model override for tasks created by this schedule. Set to null to clear. The model must run on the assignee's harness (an Anthropic model on a Claude agent, an OpenAI model on a Codex agent); a mismatch is rejected. |
| `modelTier` | `smol \| regular \| smart \| ultra` | No | - | Deprecated: pass modelGroup "<tier>" (the group of that tier) or profile "<harness>-<tier>" (same model) instead. Portable model tier for tasks created by this schedule, resolved at claim time through the model group named after the tier, else the seeded <harness>-<tier> profile. Set to null to clear. |
| `profile` | `string` | No | - | Model profile name for tasks created by this schedule (see list-model-profiles). Must run on the target agent. Exclusive with model and modelTier: setting a profile clears them, and setting either clears the profile. Set to null to clear. |
| `modelGroup` | `string` | No | - | Model group name for tasks created by this schedule (GET /api/model-groups): an ordered list of profiles that may span harnesses. Each fired task runs the first member that runs on the claiming agent and hops to the next one on a provider error. With a target agent, one member must run there. Exclusive with model, modelTier and profile: setting a group clears them, and setting any of them clears the group. Set to null to clear. |
| `allowCustomModel` | `boolean` | No | - | Accept a `model` the model catalog does not list. Without it an unknown model id is rejected. Only for ids the catalog cannot know yet. |

### delete-schedule

**Delete Scheduled Task**

Delete a scheduled task permanently. Any registered agent can delete schedules.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `scheduleId` | `string` | No | - | Schedule ID to delete |
| `name` | `string` | No | - | Schedule name to delete (alternative to ID) |

### run-schedule-now

**Run Schedule Now**

Immediately execute a scheduled task, creating a task right away. Does not affect the regular schedule timing.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `scheduleId` | `string` | No | - | Schedule ID to run |
| `name` | `string` | No | - | Schedule name to run (alternative to ID) |

## Memory Tools

*Memory capability - persistent memory with vector search*

Capability: `memory` (enabled by default)

### memory-search

**Search memories**

Search your accumulated memories using natural language. Returns summaries with IDs — use memory-get to retrieve full content.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `query` | `string` | Yes | - | Natural language search query. |
| `intent` | `string` | No | - | Optional reason for searching for this memory. E.g. 'looking for auth pattern to fix login bug'. |
| `scope` | `all \| agent \| swarm` | No | "all" | Search scope: 'all' (own + swarm), 'agent' (own only), 'swarm' (shared only). |
| `limit` | `number` | No | 10 | Max results to return. |
| `source` | `manual \| file_index \| session_summary \| task_completion` | No | - | Filter by memory source type. |
| `keyPrefix` | `string` | No | - | Only return memories whose key starts with this text, for example '/longterm/facts/' or '/longterm/entities/people/'. Matched literally, case-sensitive. Include the trailing '/' to stay inside one folder. |

### memory-store

**Store a memory**

Store a learning as a searchable memory: a fix, a pattern, a gotcha, a fact about a repo or a person. Use it when you solve something that will come back. Scope 'agent' is visible only to you. Scope 'swarm' is visible to every agent. Long content is split into chunks and embedded in the background. Search first with memory-search when a similar memory may exist, then edit it with memory-edit instead of storing a duplicate.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `content` | `string` | Yes | - | The memory body. Markdown is fine. State the fact, the context it applies to, and the evidence. |
| `name` | `string` | No | - | Short title used in search results and the UI. Defaults to the first non-empty content line (up to 200 characters). A name that starts with /longterm/ is also used as the key when no key is given. |
| `scope` | `agent \| swarm` | No | "agent" | 'agent' (default): only you can recall it. 'swarm': every agent can recall it. |
| `tags` | `unknown` | No | - | Free-form tags as an array or a comma-separated string, for example a repo name or a topic. |
| `taskId` | `uuid` | No | - | The task this learning came from, when there is one. |
| `intent` | `string` | No | - | Why this is worth remembering. Kept in the audit trail. |
| `key` | `string` | No | - | Optional logical path for this memory, for example '/longterm/facts/swarm-runtime/sqlite-busy-retry'. Lowercase segments joined by '/', starting with '/'. Search it with memory-search keyPrefix and move it with memory-edit newKey. Fails when you already have a memory with this key in this scope. A key under /longterm marks the memory as curated: it never expires and is protected from cleanup. It must start with /longterm/company-story, /longterm/entities/people, /longterm/entities/customers, /longterm/facts, /longterm/decisions, /longterm/workstreams or /longterm/timeline. Paths under /longterm/company-story, /longterm/entities and /longterm/timeline are lead-only. Defaults to an auto key, which makes the memory inbox material. |

### memory-get

**Get memory details**

Retrieve the full content of a specific memory by its ID. Use memory-search to find memory IDs first.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `memoryId` | `uuid` | No | - | The ID of the memory to retrieve (or use id). |
| `id` | `uuid` | No | - | Alias for memoryId, matching memory-search results. |
| `intent` | `string` | No | - | Optional reason for retrieving this memory. E.g. 'need full details of the auth fix pattern'. |

### memory-edit

**Edit a memory**

Edit a single memory in place while preserving its ID, usefulness posterior, and audit history. Two modes: 'replace' overwrites the entire content (requires `content`); 'exact' performs a surgical find-and-replace of `oldString` with `newString` within the existing content (fails if `oldString` is missing or ambiguous). Use 'replace' for full rewrites, 'exact' for targeted edits. Pass `newKey` alone to move the memory to another logical path (every chunk, same ID, posterior, access counts and author). A move into /longterm also clears the expiry. Agents can edit their own memories; lead agents can edit any scope.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `memoryId` | `uuid` | No | - | The memory ID to edit. |
| `key` | `string` | No | - | Structured key alternative to memoryId. |
| `scope` | `agent \| swarm` | No | - | Required when editing by key. |
| `mode` | `replace \| exact` | No | "replace" | 'replace' overwrites the entire memory content; 'exact' finds a unique substring (oldString) and replaces it with newString. |
| `content` | `string` | No | - | Full replacement content. Required for 'replace' mode, ignored in 'exact'. |
| `oldString` | `string` | No | - | Substring to find in existing content. Required for 'exact' mode. Must appear exactly once. |
| `newString` | `string` | No | - | Replacement for oldString. Required for 'exact' mode. Can be empty to delete. |
| `intent` | `string` | Yes | - | Why you are editing this memory. |
| `expectedVersion` | `number` | No | - | - |
| `newKey` | `string` | No | - | Move the memory to this logical path, for example '/longterm/facts/swarm-runtime/slug'. Alone it is a pure move: omit content/oldString/newString. Fails when the key is already used in this scope by the same owner. Moving into /longterm marks the memory as curated on every chunk: it stops expiring and is protected from cleanup, and moving it out later does not bring the expiry back. A move into /learnings starts a 30-day expiry; a move out of /learnings takes the source's own expiry (none for manual). A key under /longterm must start with /longterm/company-story, /longterm/entities/people, /longterm/entities/customers, /longterm/facts, /longterm/decisions, /longterm/workstreams or /longterm/timeline. Paths under /longterm/company-story, /longterm/entities and /longterm/timeline are lead-only. |

### memory-delete

**Delete a memory**

Delete a specific memory by its ID. Agents can delete their own agent-scoped memories; only the lead can delete swarm-scoped memories.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `memoryId` | `uuid` | Yes | - | The ID of the memory to delete. |

### memory_rate

**Rate a memory**

Rate a memory you used in the current task. Call this when a retrieved memory was clearly useful (or actively misleading) so the swarm learns to surface better memories next time.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | No | - | Memory ID returned by memory-search (or use memoryId). |
| `memoryId` | `string` | No | - | Alias for id, matching memory-get. |
| `useful` | `boolean` | Yes | - | true = this memory helped solve the task; false = misled or wasted time. |
| `note` | `string` | No | - | Reason, stored up to 500 characters for telemetry; not surfaced to other agents. |
| `referencesSource` | `string` | No | - | Optional external source ID this memory references. Free-form string, convention "<source>:<identifier>" (e.g. "github:owner/repo#N", "linear:KEY-N", "customer:<slug>", "slack:<channel>:<ts>", "agentmail:<thread-id>"). Pick any prefix that fits — no closed enum. When present, an edge from this memory to the external source is created/updated. |

### inject-learning

**Inject learning into worker memory**

Allows the lead agent to push learnings into a worker's memory. The learning will be stored as a searchable memory entry that the worker can recall in future sessions.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `agentId` | `string` | Yes | - | Target worker agent ID |
| `learning` | `string` | Yes | - | The learning content to inject |
| `category` | `mistake-pattern \| best-practice \| codebase-knowledge \| preference` | Yes | - | Category of the learning: mistake-pattern, best-practice, codebase-knowledge, or preference |

## Tracker Tools

*Tracker capability - external issue tracker integration*

Capability: `tracker` (enabled by default)

### tracker-status

**Tracker Status**

Show all connected trackers and their OAuth status (token expiry, workspace info). Proactively refreshes near-expiry tokens before reporting, so the returned `tokenExpiresAt` reflects the row that subsequent API calls (and direct DB reads) will see.

*No parameters*

### tracker-link-task

**Link Task to Tracker**

Link a swarm task to an external tracker issue.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `provider` | `string` | Yes | - | Tracker provider (e.g. 'linear', 'jira') |
| `swarmTaskId` | `string` | Yes | - | The swarm task ID to link |
| `externalId` | `string` | Yes | - | The external issue ID in the tracker |
| `externalIdentifier` | `string` | No | - | Human-readable identifier (e.g. 'ENG-42') |
| `externalUrl` | `string` | No | - | URL to the external issue |

### tracker-unlink

**Unlink Tracker Sync**

Remove a tracker sync mapping by ID.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `syncId` | `string` | Yes | - | The tracker sync mapping ID to remove |

### tracker-sync-status

**Tracker Sync Status**

Show all tracker sync mappings with their state.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `provider` | `string` | No | - | Filter by provider (e.g. 'linear', 'jira') |
| `entityType` | `task` | No | - | Filter by entity type |

### tracker-map-agent

**Map Agent to Tracker User**

Map a swarm agent to an external tracker user (for assignment sync).

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `provider` | `string` | Yes | - | Tracker provider (e.g. 'linear', 'jira') |
| `agentId` | `string` | Yes | - | The swarm agent ID |
| `externalUserId` | `string` | Yes | - | The external user ID in the tracker |
| `agentName` | `string` | Yes | - | Display name for the agent mapping |

## Workflows Tools

*Workflows capability - DAG-based automation workflows*

Capability: `workflows` (enabled by default)

### create-workflow

**Create Workflow**

Create a new automation workflow. Key concepts: - Nodes are linked via 'next' (string or port-based record). - CROSS-NODE DATA: To use output from an upstream node, you MUST declare an 'inputs' mapping on the downstream node. Example: inputs: { "cityData": "generate-city" } → then use {{cityData.taskOutput.field}} in config templates. Without 'inputs', built-in trigger/input/workflow/swarm/run context remains available, but upstream outputs do not. Agent-task templates may interpolate trigger and declared upstream aliases. SECURITY: executable source for script/swarm-script nodes does not: inline script source allows only input/workflow/swarm/run values, while named swarm-script source is not workflow-interpolated. Pass dynamic trigger or upstream values through config.args (argv for inline scripts; the args object for swarm-script). Inline script nodes also accept config.env, an interpolated string-to-string map of environment variables that can be used alongside args. - STRUCTURED OUTPUT: For agent-task nodes, put outputSchema inside 'config' to validate the agent's raw JSON output. Node-level outputSchema validates the executor's return ({taskId, taskOutput}), which is different. - Agent-task config: { template, outputSchema?, agentId?, tags?, priority?, dir?, vcsRepo?, model?, profile?, modelGroup? }. Pick the model with one of model, profile (see list-model-profiles) or modelGroup (GET /api/model-groups); two of them is an error. A profile or group resolves when the task is claimed, as for send-task. - FOREACH NODE: type 'foreach' runs its body once per item. Config: { over: <array or exact {{input}} token>, itemKey: <property name>, body: { type: <any executor except foreach>, config: {...} }, concurrency?: <integer >= 1, items in flight; unbounded when absent>, failurePolicy?: 'fail-fast' | 'collect-outcomes' }. The body config is interpolated once per item with {{item.*}} and {{index}}. Child steps use synthetic IDs '<foreachNodeId>#<itemKey>'; the parent waits for every child and exposes one aggregate result to successors. failurePolicy defaults from onNodeFailure ('continue' = collect-outcomes, else fail-fast); fail-fast cancels queued items. retry-workflow-run on a failed fan-out reruns only failed and cancelled items. - TRIGGER SCHEMA: Optional 'triggerSchema' is a JSON-Schema object that validates incoming trigger payloads. Supported keywords: type, required, properties, enum, const, items (recursive into arrays). Other JSON-Schema keywords (oneOf/anyOf/$ref/pattern/format/additionalProperties) are silently ignored. - WEBHOOK VERIFICATION: Webhook triggers use hmacSecret for all verification formats. Omit verification for legacy HMAC-SHA256 over the raw body with fallback header scanning; or set verification to { format: 'hmac-sha256', header }, { format: 'hmac-sha1', header }, { format: 'timestamped-hmac-sha256', header, toleranceSeconds? }, { format: 'token-equality', header }, or { format: 'standard-webhooks', toleranceSeconds? } (standardwebhooks.com: webhook-id/webhook-timestamp/webhook-signature headers, hmacSecret is the whsec_ signing secret). Example: { type: 'webhook', hmacSecret: 'secret.SUPERAGENT_WEBHOOK_SECRET', verification: { format: 'timestamped-hmac-sha256', header: 'X-Superagent-Signature', toleranceSeconds: 300 } }. - WEBHOOK DELIVERY FILTER: optional filter on a webhook trigger drops deliveries after signature verification and before any run is saved (200 { skipped: true, reason }). filter.headers and filter.body are allowlists (a string or an array of scalars); every field must match. Header names are case-insensitive; values and JSON paths are exact, with no type coercion. preset "github" | "gitlab" | "standard-webhooks" selects where the deprecated events allowlist is read (X-GitHub-Event, X-Gitlab-Event, or JSON body type). events and eventHeader still work and are AND-ed with filter; eventHeader overrides preset. Omit filter and events to accept every delivery. - WAIT NODE: type 'wait' pauses a workflow for a duration or until a named workflowEventBus event arrives. See runbooks/workflows.md#wait-nodes for config shapes, ordering caveats, and built-in event names.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `name` | `string` | Yes | - | Unique name for the workflow |
| `key` | `unknown` | No | - | Logical namespace. Defaults to a shared/workflow:<id>/ resource key. |
| `description` | `string` | No | - | Description of what this workflow does |
| `definition` | `unknown` | Yes | - | The workflow definition with nodes (each node has id, type, config, and optional next/retry/validation) |
| `triggers` | `array` | No | - | Optional trigger configurations (webhook, schedule, event). A webhook trigger accepts filter (headers and body allowlists) and preset (github, gitlab, standard-webhooks). events and eventHeader remain a deprecated alias of one filter clause. Verification formats: legacy omitted verification, hmac-sha256, hmac-sha1, timestamped-hmac-sha256, token-equality, standard-webhooks. |
| `cooldown` | `unknown` | No | - | Optional cooldown configuration to prevent re-triggering too frequently |
| `input` | `object` | No | - | Optional input values resolved at execution time (env vars like VAR_NAME, secrets secret.NAME, or literals). Env var and secret references require config.read.secrets (the lead agent). |
| `dir` | `string` | No | - | Default working directory for all agent-task nodes (absolute path, e.g. /tmp/workspace) |
| `vcsRepo` | `string` | No | - | Default VCS repo for all agent-task nodes (e.g. org/repo) |
| `triggerSchema` | `object` | No | - | Optional JSON-Schema object that validates incoming trigger payloads. Supported keywords: type, required, properties, enum, const, items. Other JSON-Schema keywords are silently ignored. |
| `requires` | `array` | No | - | Integrations the workflow needs (slack, github, linear, jira, gsc, agentmail, agentfs). Preflight marks it needs_setup when one is not connected. |
| `enabled` | `boolean` | No | - | Default true. false saves a draft that refuses every trigger until someone enables it. |

### list-workflows

**List Workflows**

List all automation workflows, optionally filtered by enabled status. Returns SLIM rows WITHOUT the full `definition` (DAG) — each row carries a `nodeCount` instead. To inspect or patch a workflow's nodes/triggers, call `get-workflow` by id, or pass `includeFull: true` here.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `enabled` | `boolean` | No | - | Filter by enabled status (omit to return all) |
| `key` | `unknown` | No | - | Filter by exact namespace. |
| `keyPrefix` | `unknown` | No | - | Filter by namespace subtree. |
| `consecutiveErrorsMin` | `number` | No | - | Only return workflows with at least this many latest consecutive failed runs. |
| `lastRunStatus` | `running \| waiting \| completed \| failed \| skipped \| cancelled` | No | - | Only return workflows whose latest run has this status. |
| `includeFull` | `boolean` | No | - | Return the full workflow `definition` + trigger config instead of slim rows. Default false — prefer `get-workflow` to fetch a single workflow in full. |

### get-workflow

**Get Workflow**

Get a workflow by ID, including its definition, triggers, cooldown, input, and auto-generated edges for UI rendering.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | Workflow ID |

### update-workflow

**Update Workflow**

Update an existing workflow's name, description, definition, triggers, cooldown, input, triggerSchema, or enabled state. Creates a version snapshot before applying changes. TRIGGER SCHEMA: pass 'triggerSchema' as a JSON-Schema object to set/replace, or 'null' to clear. Supported JSON-Schema keywords: type, required, properties, enum, const, items (recursive into arrays). Other JSON-Schema keywords (oneOf/anyOf/$ref/pattern/format/additionalProperties) are silently ignored. WEBHOOK VERIFICATION: webhook triggers use hmacSecret for all verification formats. Omit verification for legacy HMAC-SHA256 over the raw body with fallback header scanning; or set verification to { format: 'hmac-sha256', header }, { format: 'hmac-sha1', header }, { format: 'timestamped-hmac-sha256', header, toleranceSeconds? }, { format: 'token-equality', header }, or { format: 'standard-webhooks', toleranceSeconds? } (standardwebhooks.com: webhook-id/webhook-timestamp/webhook-signature headers, hmacSecret is the whsec_ signing secret). WEBHOOK DELIVERY FILTER: optional filter on a webhook trigger drops deliveries after signature verification and before any run is saved (200 { skipped: true, reason }). filter.headers and filter.body are allowlists (a string or an array of scalars); every field must match. Header names are case-insensitive; values and JSON paths are exact, with no type coercion. preset "github" | "gitlab" | "standard-webhooks" selects where the deprecated events allowlist is read (X-GitHub-Event, X-Gitlab-Event, or JSON body type). events and eventHeader still work and are AND-ed with filter; eventHeader overrides preset. Omit filter and events to accept every delivery.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | Workflow ID to update |
| `key` | `unknown` | No | - | Move to a logical namespace. |
| `name` | `string` | No | - | New name for the workflow |
| `description` | `string` | No | - | New description |
| `definition` | `unknown` | No | - | New workflow definition |
| `triggers` | `array` | No | - | Replacement trigger list. A webhook trigger accepts filter (headers and body allowlists) and preset (github, gitlab, standard-webhooks). events and eventHeader remain a deprecated alias of one filter clause. Verification formats: legacy omitted verification, hmac-sha256, hmac-sha1, timestamped-hmac-sha256, token-equality, standard-webhooks. |
| `cooldown` | `unknown` | No | - | New cooldown configuration (null to remove) |
| `input` | `object` | No | - | New input values (null to remove) |
| `dir` | `string` | No | - | Default working directory for all agent-task nodes (null to remove) |
| `vcsRepo` | `string` | No | - | Default VCS repo for all agent-task nodes (null to remove) |
| `enabled` | `boolean` | No | - | Enable or disable the workflow |
| `triggerSchema` | `object` | No | - | New trigger payload JSON-Schema (null to clear). Supported keywords: type, required, properties, enum, const, items. Other JSON-Schema keywords are silently ignored. |

### patch-workflow

**Patch Workflow Definition**

Partially update a workflow by creating, updating, or deleting individual nodes, and/or by setting/clearing the trigger payload schema. DAG operations are applied in order: delete → create → update. `triggerSchema` is independent of DAG ops: pass an object to set/replace, pass null to clear, or omit to leave unchanged. Validator subset for `triggerSchema`: type, required, properties, enum, const, items. Other JSON-Schema keywords are silently ignored. Creates a version snapshot before applying changes.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | Workflow ID to patch |
| `key` | `unknown` | No | - | Move to a logical namespace. |
| `update` | `array` | No | - | Nodes to update (partial merge) |
| `delete` | `array` | No | - | Node IDs to delete |
| `create` | `array` | No | - | New nodes to add |
| `onNodeFailure` | `fail \| continue` | No | - | Update onNodeFailure behavior |
| `triggerSchema` | `object` | No | - | Optional JSON-Schema describing the expected trigger payload. Pass an object to set/replace; pass null to clear; omit to leave unchanged. Validator subset: type, required, properties, enum, const, items. |

### patch-workflow-node

**Patch Workflow Node**

Partially update a single node in a workflow definition. Merges the provided fields into the existing node. Creates a version snapshot before applying changes.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | Workflow ID |
| `nodeId` | `string` | Yes | - | Node ID to update |

### delete-workflow

**Delete Workflow**

Delete a workflow by ID. This also removes all associated runs and steps.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | Workflow ID to delete |

### trigger-workflow

**Trigger Workflow**

Manually trigger a workflow execution, optionally passing trigger data as context. Respects cooldown configuration. If the workflow has a triggerSchema, the payload is validated first; on failure, the response includes structured validationErrors plus the workflow's triggerSchema for self-correction.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | Workflow ID to trigger |
| `triggerData` | `object` | No | - | Optional data to pass as trigger context to the workflow |
| `wait` | `boolean` | No | - | Default true: return after the run's instant steps ran, when it finishes or parks at its first async step. false: return as soon as the run is created and walk it in the background. Use false from a script or step that only needs the runId. An extension's call defaults to false: its hook has a short time limit, and a pre hook holds the request of its event. |
| `idempotencyKey` | `string` | No | - | Optional, 1-255 visible ASCII characters, scoped to the calling agent and this workflow. The first trigger accepted under a key starts one run; the key is recorded in the run's own transaction and never expires. A retry with the same key and triggerData starts nothing and returns that run (replayed: true), even if the earlier call was killed before it saw the answer. The same key with other triggerData is an error with idempotencyConflict: true. |

### list-workflow-runs

**List Workflow Runs**

List execution runs for a workflow with offset pagination (default 20, max 100), optionally filtered by status. Returns SLIM rows WITHOUT the full `context` or trigger data — each row carries a bounded `triggerDataSummary` instead. To inspect a run's context and steps, call `get-workflow-run` by id, or pass `includeContext: true` here.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `workflowId` | `string` | Yes | - | Workflow ID to list runs for |
| `status` | `running \| waiting \| completed \| failed \| skipped \| cancelled` | No | - | Filter by run status (running, waiting, completed, failed, skipped, cancelled) |
| `limit` | `number` | No | 20 | Runs per page (default: 20, max: 100) |
| `offset` | `number` | No | 0 | Zero-based page offset |
| `includeContext` | `boolean` | No | false | Return the full run `context` + trigger data instead of slim rows. Default false — prefer `get-workflow-run` to fetch a single run in full. |

### get-workflow-run

**Get Workflow Run**

Get details of a workflow run by ID, including all steps and their statuses.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | Workflow run ID |
| `fields` | `full \| slim` | No | - | `slim` omits run.context and each step's input (a context snapshot per step, large in runs with loops). Outputs, errors and retry fields stay. Default: full. |

### retry-workflow-run

**Retry Workflow Run**

Resume the same failed workflow run from its failed step(s); completed steps are not re-run. Retrying re-creates the failed node's side effects (e.g. an agent task), so check the target state first if that work was already done manually. Retries on the definition the run started with; to use an edited workflow, trigger a new run.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `runId` | `string` | Yes | - | Workflow run ID to retry |

### cancel-workflow-run

**Cancel Workflow Run**

Cancel a running or waiting workflow run and every child run below it. Cancels their non-terminal steps, tasks, pending approvals and queued retries in one transaction; finished child runs keep their status. Repeating the cancel on a cancelled run finishes any child runs still open.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `runId` | `string` | Yes | - | Workflow run ID to cancel |
| `reason` | `string` | No | - | Optional reason for cancellation |

### system-one-decide

**Ask a SystemOne decision model**

Send a state and typed questions (noul, choice, score) to a SystemOne decision host such as Jev or Clef, and return the validated answers. Same request, provider list, credentials and validation as the `system-one-decision` workflow node, without its human review band. The provider credential is a global secret that stays on the server; this tool never returns it.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `provider` | `unknown` | No | - | Decision host (default: the SYSTEM_ONE_DEFAULT_PROVIDER global config, typesafe when unset) |
| `model` | `string` | No | - | Provider model id (default: the provider's) |
| `state` | `unknown` | Yes | - | The state to decide on |
| `questions` | `object` | Yes | - | Questions by id, each `{ type: 'noul' | 'choice' | 'score', instructions, criteria }` |
| `timeoutMs` | `number` | No | - | Time budget for the call, retries included (default 30000) |
| `maxRetries` | `number` | No | - | Retries on transient failures inside the time budget (default 2) |
| `taskId` | `uuid` | No | - | Task this decision serves; its cost is recorded on that task's session costs (default: the caller's X-Source-Task-Id). Must be the caller's own task, or, from an extension, the task of the event it handles |

### request-human-input

**Request human input**

Ask a person: creates an approval request and returns the request id and URL. From your own task this pauses the task (see blocking): the result says so, and you stop working. The answer arrives in a continuation task. Supports multiple question types: approval (yes/no), text, single-select, multi-select, boolean, and config. Returns the request ID and URL for the human to respond. config asks a person to set one swarm config key on the dashboard; secrets are stored encrypted and you receive only {key, scope, isSecret, status, updatedAt}, never the value. The dashboard renders each label and description as markdown: put long content in description, fence code with a language, and link an image or video to show it inline (the URL path ends in .png, .jpg, .gif, .webp, .mp4, .webm or .mov; for a URL without one, such as an agent-fs share /raw link, make the label the file name: ![demo.mp4](url)). When a task from a Slack thread pauses, the server posts the question link there. Otherwise no Slack message is sent; share the URL yourself. One exception: from an extension setup task, the person who enabled the extension gets the link.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `title` | `string` | Yes | - | Title of the approval request |
| `questions` | `array` | Yes | - | Questions to ask the human |
| `timeoutSeconds` | `number` | No | - | Seconds until the request expires. After that the request becomes 'timeout' and you get a hitl-follow-up task. A request with no timeout is cancelled after APPROVAL_REQUEST_AUTO_CANCELLATION_DAYS days (default 7). |
| `blocking` | `boolean` | No | - | Default true: asking pauses your task, your session ends, and a continuation task starts with the answer, a timeout or a cancellation. Pass false for a question you can work past. Workflow steps, script-run steps, extension setup tasks, tasks with an outputSchema and chat tasks the server cannot post to never pause. |
| `detached` | `boolean` | No | - | Do not attach the request to your current task, so no hitl-follow-up task is created. For scripts that read the request's status themselves. |

### cancel-approval-request

**Cancel approval request**

Cancel a pending approval request by id. Allowed for a lead agent, or for the agent that owns the request's source task or, for a workflow approval, the agent its run acts as. If the request gates a running or waiting workflow run, that run is cancelled too. A request whose explicit timeout passed is already 'timeout' and cannot be cancelled.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `requestId` | `uuid` | Yes | - | The ID of the approval request to cancel. |
| `reason` | `string` | No | - | Reason for cancellation. |

## Skills Tools

*Skills capability - installable skill packages (create, search, install, publish)*

Capability: `skills` (enabled by default)

### skill-create

**Create Skill**

Create a personal skill from SKILL.md content. Parses frontmatter for name, description, and metadata.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `content` | `string` | Yes | - | Full SKILL.md content (YAML frontmatter + markdown body) |
| `scope` | `agent \| swarm` | No | "agent" | Scope: agent (personal) or swarm (shared). Default: agent |

### skill-update

**Update Skill**

Update a skill's content or settings. Re-parses frontmatter if content changes.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `skillId` | `string` | No | - | Skill ID to update |
| `content` | `string` | No | - | New SKILL.md content (re-parses frontmatter) |
| `isEnabled` | `boolean` | No | - | Toggle enabled/disabled |
| `scope` | `agent \| swarm` | No | - | Scope: agent (personal) or swarm (shared). Only leads can promote a skill to swarm scope (used by the skill-approval flow). |

### skill-delete

**Delete Skill**

Delete a skill. Only the owning agent or lead can delete.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `skillId` | `string` | Yes | - | ID of the skill to delete |

### skill-get

**Get Skill**

Get full skill content by ID or name. Name resolution checks agent scope first, then swarm, then global. In swarm scope the ownerless skill wins, then your own, then the only agent-owned one; when several other agents own that name, it errors with their IDs: pass skillId instead.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `skillId` | `string` | No | - | Skill ID |
| `name` | `string` | No | - | Skill name (resolved with precedence) |

### skill-get-file

**Get Skill File**

Fetch a bundled reference file from a complex skill by skillId and relative path. Use this when the file is not available on disk.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `skillId` | `string` | Yes | - | Skill ID |
| `path` | `string` | Yes | - | Relative path, e.g. references/animations.md |

### skill-list

**List Skills**

List available skills with optional filters.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `type` | `remote \| personal` | No | - | Filter by type |
| `scope` | `global \| swarm \| agent` | No | - | Filter by scope |
| `agentId` | `string` | No | - | Filter by owning agent |
| `installedOnly` | `boolean` | No | - | Only show skills installed for calling agent |
| `includeContent` | `boolean` | No | false | Include full content (default false) |

### skill-search

**Search Skills**

Search skills by keyword (name and description).

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `query` | `string` | Yes | - | Search query |
| `limit` | `number` | No | 20 | - |

### skill-install

**Install Skill**

Install/assign a skill to an agent. Leads can install for other agents.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `skillId` | `string` | Yes | - | ID of the skill to install |
| `agentId` | `string` | No | - | Target agent (default: calling agent). Lead can install for others. |

### skill-uninstall

**Uninstall Skill**

Remove a skill from an agent.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `skillId` | `string` | Yes | - | ID of the skill to uninstall |
| `agentId` | `string` | No | - | Target agent (default: calling agent) |

### skill-install-remote

**Install Remote Skill**

Fetch and install a remote skill from a GitHub repository. Fetches SKILL.md with the server's GitHub token when one is configured (private repos), else unauthenticated.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `sourceRepo` | `string` | Yes | - | GitHub repo (e.g. "vercel-labs/skills") |
| `sourcePath` | `string` | No | - | Path within repo (e.g. "skills/nextjs") |
| `scope` | `global \| swarm` | No | "global" | Scope for the installed skill |
| `isComplex` | `boolean` | No | false | If true, registers for npx install (metadata only) |

### skill-sync-remote

**Sync Remote Skills**

Check and update remote skills from their GitHub sources. Compares content and updates if changed.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `skillId` | `string` | No | - | Sync a specific skill, or all remote skills if omitted |
| `force` | `boolean` | No | false | Force re-fetch even if hash matches |

### skill-publish

**Publish Skill**

Publish a personal skill to swarm scope. Creates an approval task for the lead agent.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `skillId` | `string` | Yes | - | ID of the personal skill to publish |

## Pages Tools

*Pages capability - DB-backed lightweight artifacts (HTML / JSON specs).*

Capability: `pages` (enabled by default)

### app-get

**Get an app**

Get an app by ID, including its models, named queries, actions, and json-render pages definition. To edit, read less: outline: true returns the tree without props (pages with params and {nodeId: [type, childIds]}, model columns, queries, actions); path returns one subtree (dot path pages.main.elements.title or JSON pointer /pages/main/elements/title). Then change it with app-patch-node. A whole read also returns sourcesPath, the app's agent-fs folder for generators, backing-script drafts and NOTES.md (sourceFiles lists it when agent-fs is set up); read NOTES.md there first on a follow-up edit. For valid components, props and bindings, call app-catalog.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | App ID to retrieve. |
| `path` | `string` | No | - | Return only this definition subtree: a dot path or a JSON pointer. |
| `outline` | `boolean` | No | - | Return the definition outline without props instead of the whole app. |

### app-rows-list

**App Rows List**

List app rows with equality filters, sorting, and a limit. `expand` attaches the rows that ref columns point at (`$expand.<column>`); `backlinks` attaches the rows of another model whose ref column `via` points at each row (`$backlinks["<model>.<via>"]` as `{rows, hasMore}`, default 20, max 100 per row).

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | - |
| `model` | `unknown` | Yes | - | - |
| `equals` | `object` | No | - | - |
| `sort` | `string` | No | - | - |
| `limit` | `number` | No | - | - |

### app-row-get

**App Row Get**

Get an app row.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | - |
| `model` | `unknown` | Yes | - | - |
| `rowId` | `string` | Yes | - | - |

### app-row-create

**App Row Create**

Create an app row.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | - |
| `model` | `unknown` | Yes | - | - |
| `values` | `object` | Yes | - | - |

### app-rows-create

**App Rows Create**

Create up to 500 app rows within 10 MiB.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | - |
| `model` | `unknown` | Yes | - | - |
| `rows` | `array` | Yes | - | - |

### app-row-patch

**App Row Patch**

Patch an app row.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | - |
| `model` | `unknown` | Yes | - | - |
| `rowId` | `string` | Yes | - | - |
| `values` | `object` | Yes | - | - |

### app-row-delete

**App Row Delete**

Delete an app row.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | - |
| `model` | `unknown` | Yes | - | - |
| `rowId` | `string` | Yes | - | - |

### app-rows-delete

**App Rows Delete**

Delete matching app rows. Supply at least one equality filter.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | - |
| `model` | `unknown` | Yes | - | - |
| `equals` | `object` | Yes | - | - |
| `limit` | `number` | No | - | - |

### app-action-run

**Run an app action**

Run a declared app action as an agent. A script or task action returns `run` with `settled`; pass `waitSeconds` (up to 25) to wait for every run the action's script launched or called, then `app-action-status` while `run.settled` is false. Input is checked against the action's `params` and `validate` first (refused with `issues`). Scripts call it as `ctx.swarm.app_actionRun` and run as their owning agent; a call that would repeat an action already in its origin chain is refused. Extensions cannot invoke this tool.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | - |
| `action` | `unknown` | Yes | - | - |
| `input` | `object` | No | - | - |
| `waitSeconds` | `number` | No | - | Hold the call up to this many seconds (max 25) until the action's run settles. Default 0: return at once. |

### app-action-status

**Read or wait on an app action run**

Read the run an `app-action-run` call returned (`run.id`). A script action's run settles when it and every run its script launched or called have finished; a task action's run settles with its task. `waitSeconds` (up to 25) holds the call until the run settles. Use it instead of sleep loops on app rows.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | - |
| `runId` | `string` | Yes | - | The `run.id` from app-action-run. |
| `waitSeconds` | `number` | No | - | Hold the call up to this many seconds (max 25) until the run settles. |

### app-history

**App history**

List prior app definition snapshots with a compact digest of each version.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | App ID whose history to inspect. |
| `limit` | `number` | No | - | Maximum snapshots to return. |

### app-diff

**App definition diff**

Show a unified diff between two app definition snapshots, or a snapshot and CURRENT.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | App ID to compare. |
| `from` | `number` | No | - | Older snapshot version. Defaults to newest snapshot. |
| `to` | `number` | No | - | Newer snapshot version. Defaults to CURRENT. |

### app-list

**List apps**

List app summaries without their definitions. Use app-get to inspect one app in full.

*No parameters*

### app-patch

**Patch an app**

Partially update an app, including zero-model pure-UI apps. userConfig defines versioned field schema while per-user values live outside definitions, survive rollback, and never need migration directives; userConfig.<field> entries are atomic. Pages may bind a declared field read-only at exactly /user/<field>; pure and bound reusable elements must receive that value through a prop. Reusable elements are private by default: pure elements read declared props, allow $item/$index inside repeats, may expose one leaf ElementSlot, and cannot invoke actions; bound elements may use the defining app's queries/actions, while exported bound elements cannot navigate. Prop kinds include enum with a required non-empty enum values array. Pages or elements reuse them with literal ElementRef targets, and cross-app refs require export: true. RFC 7396 merge-patch applies with this element rule: a patch value containing ONLY the elements key merges node-by-node; any other key present (mode/root/props/export) makes it a full element replace — restate every field you want kept. Page elements/params, actions, model columns, and userConfig fields are atomic; null deletes. Breaking a referenced export is blocked and names consumers unless forceElementBreak explicitly names it. ops applies JSON-pointer add/replace/remove/test instead; to change one page or element node prefer app-patch-node. Returns a compact summary (changed paths, issues, warnings, migration); includeApp adds the whole app, dryRun stores nothing.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | App ID to patch. |
| `name` | `string` | No | - | Replacement human-readable app name. |
| `description` | `string` | No | - | Replacement description. Pass null to clear it; omit to keep it. |
| `definition` | `object` | No | - | Definition merge patch. Objects merge recursively; arrays and scalars replace; null deletes. For elements.<name>, a value containing ONLY the elements key merges node-by-node; any mode/root/props/export key makes it a full replace, so restate every field to keep. Page-element, param, action, and column entries replace atomically. |
| `migration` | `unknown` | No | - | Explicit per-column directives for lossy schema changes (set, from/map/else, coerce/else, or purge). |
| `forceElementBreak` | `unknown` | No | - | Exported element names whose known consumers may be broken by this patch. Use only to abandon those consumers explicitly. |
| `ops` | `array` | No | - | JSON-pointer ops instead of a merge patch: [{op: "add"|"replace"|"remove"|"test", path: "/pages/main/elements/title/props/text", value?}]. Applied in order; the first failing op (a failed test included) stores nothing and is reported at ops[<i>]. |
| `dryRun` | `boolean` | No | - | Validate and plan the write, report changed paths and issues, store nothing. |
| `includeApp` | `boolean` | No | - | Also return the whole stored app. Off by default: the response is the compact write summary. |

### app-patch-node

**Patch one app node**

Edit one node of a page (page) or reusable element (element) without resending the definition, like patch-workflow-node. props merges one level into the node's props (null deletes a prop); set replaces node keys whole (type, props, children, on, visible, repeat, watch); remove deletes the node, unlinks it from its parent and drops its now-unreachable subtree; create adds nodeId under create.parentId at create.index. The result is validated like app-patch and snapshotted. A missing node returns the closest node ids. Returns a compact summary (changed paths, issues, warnings); includeApp adds the whole app, dryRun stores nothing. Read the node first with app-get {path}, or the tree with app-get {outline: true}.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | App ID to patch. |
| `dryRun` | `boolean` | No | - | Validate the edit and report changed paths and issues, store nothing. |
| `includeApp` | `boolean` | No | - | Also return the whole stored app. Off by default. |

### app-catalog

**App component catalog**

What an app page may contain, from the catalog the server validates against. No args: every component (one line, child slots) and action type. component: "Chart": its description, slots and props schema (prop: "columns" drills into one prop). action: "app.mutate": that action step's params. topic: "expressions": the binding reference ($state roots, route params and $param, $template, repeat/$item, watch, OnEnter.everyMs, visibility). Read this instead of guessing props.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `component` | `string` | No | - | Component type, e.g. Chart. |
| `prop` | `string` | No | - | With component: return one prop's schema. |
| `action` | `string` | No | - | Action step type, e.g. app.mutate. |
| `topic` | `unknown` | No | - | Reference topic. |

### app-query

**Run an app query**

Run one declared named app query with optional $param values and return its rows. `expand` and `backlinks` replace the query's own (see app-rows-list).

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | App ID containing the named query. |
| `query` | `string` | Yes | - | Declared query name. |
| `params` | `object` | No | - | Values for any $param filters declared by the named query. |

### app-rollback

**Rollback an app**

Restore a historical app snapshot through the schema migration and exported-element compatibility gates. Lossy row restores require migration directives; intentional consumer breaks require forceElementBreak.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | App ID to restore. |
| `version` | `number` | Yes | - | Snapshot version to restore. |
| `migration` | `unknown` | No | - | Explicit per-column directives for a lossy restore (set, from/map/else, coerce/else, or purge). |
| `forceElementBreak` | `unknown` | No | - | Exported element names whose consumers may be broken by this restore. |

### app-sync

**Sync an app**

Refresh an app's declared sources: pull each selected (model x source) pair and reconcile its rows.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `appId` | `string` | Yes | - | App ID whose sources should sync. |
| `model` | `unknown` | No | - | Limit the sync to one model. |
| `source` | `unknown` | No | - | Limit the sync to one declared source name. |

### app-upsert

**Create or update an app**

Stores a schema-backed app definition with models, queries/actions, pages, reusable elements, optional userConfig fields, an optional top-level theme (a dashboard preset slug for the app's canvas: hive (stock; omit to inherit the viewer's theme), meadow, iris, rose, cobalt, ember, carbon, paper (the warm editorial paper look), plus the classic presets github, vscode, material, solarized, tokyo, monokai, gruvbox, catppuccin; viewers can override it per-user; unknown slugs degrade to the viewer's dashboard theme), and an optional top-level icon shown on the dashboard Apps page, one of { type: "lucide", icon: "<kebab-case lucide icon name>", color?: "#RRGGBB" } (an unrecognized name shows a generic default), { type: "url", url: "https://..." } (https only, no credentials), or { type: "agent-fs", path: "/apps/<appId>/icon.png" } (swarm drive; add orgId and driveId for another drive); the dashboard shows a glyph when an image cannot load, and a patch replaces icon whole, and an optional top-level title (at most 80 characters) that the dashboard shows instead of name, then returns its dashboard URL. userConfig is versioned schema only; each user's values are stored separately, survive rollback, and schema changes are always compatible. Pages may bind a declared field read-only at exactly /user/<field>; pure and bound reusable elements must receive that value through a prop. Elements are private by default: pure elements read declared props, allow $item/$index inside repeats, may expose one leaf ElementSlot, and cannot invoke actions; bound elements may use the defining app's queries/actions, while exported bound elements cannot navigate. Prop kinds include enum with a required non-empty enum values array. Pages or elements reuse them with literal ElementRef targets, and cross-app refs require export: true. Zero-model pure-UI apps are valid. Pass appId to update; breaking a referenced export is blocked by the compatibility gate unless forceElementBreak explicitly names it.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `name` | `string` | Yes | - | Human-readable app name. |
| `description` | `string` | No | - | Optional short app description. |
| `definition` | `unknown` | Yes | - | App models, reusable pure/bound elements, named queries/actions, and json-render pages. |
| `appId` | `string` | No | - | Existing app ID to update. |
| `migration` | `unknown` | No | - | Explicit per-column directives for an update's lossy schema changes. Requires appId. |
| `forceElementBreak` | `unknown` | No | - | Exported element names whose known consumers may be broken by this update. Requires appId and should only be used to abandon those consumers explicitly. |

### create_page

**Create or update a page**

Stores an HTML or JSON page in the swarm and returns shareable URLs. Calls are upsert-by-(agent, slug): if you previously created a page with the same slug, its prior state is snapshotted and the row is updated. Use this for static reports, dashboards, or JSON action specs that don't need a long-lived process. HTML pages use the swarm design system (designVersion 2): theme tokens such as var(--color-primary), the swarm-* primitives, and Tailwind v4 utilities such as bg-card and text-muted-foreground. Set `theme` to a preset id or pass `themeTokens` (a token map, or a CSS variable block with format "css") to restyle the whole page. Do not hardcode colors: inside the dashboard the page follows the viewer's theme and dark mode. Pages created before designVersion 2 keep the old look; pass designVersion: 2 when you rewrite one.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `key` | `unknown` | No | - | Logical namespace. Defaults to the calling task's group key when it has one, else shared/page:<id>/. An explicit use-case group key also files the calling task's session into that group while the session still has its default key. |
| `title` | `string` | Yes | - | Human-readable title shown in listings. |
| `slug` | `string` | No | - | URL slug. Defaults to the kebab-cased title. Same slug → updates the existing row. |
| `body` | `string` | Yes | - | Full page body (HTML document, SVG image, or JSON-render spec, per contentType). |
| `contentType` | `text/html \| application/json \| image/svg+xml` | Yes | - | 'text/html' and 'image/svg+xml' render directly at /p/:id; 'application/json' is rendered by the SPA. |
| `authMode` | `public \| authed \| password` | No | "authed" | 'authed' — requires page-session cookie (default); 'public' — no gate and must be explicit; 'password' — requires key. |
| `password` | `string` | No | - | Plaintext password, hashed before storage. Only meaningful for authMode='password'. |
| `description` | `string` | No | - | Optional short description, used in listings + OG-tag unfurl. |
| `needsCredentials` | `array` | No | - | Declared credential needs for JSON pages (renderer ignores for v1 — reserved for follow-up). |
| `theme` | `string` | No | - | Theme preset id that restyles the whole page, for example paper, github or hive. An unknown id returns an error that lists every preset. Omit to follow the viewer's theme (on update, to keep the stored one). Pass null to clear it. |
| `themeTokens` | `unknown` | No | - | Per-page token overrides, applied on top of the preset. Send { light, dark } maps of token name to CSS value (for example { light: { "--color-primary": "oklch(0.55 0.2 260)" } }), or { format: "css", css } with a CSS variable block (:root, .dark, @theme) as shadcn, tweakcn and Tailwind v4 export it. Stored normalized. Names outside the token contract, and values that reference a variable outside it, are ignored and reported in the result. Replaces the stored overrides. Omit to keep them on update. Pass null to clear them. |
| `designVersion` | `number` | No | - | Design system version. 2 is the swarm design system and the default for new pages. 1 is the original look that older pages keep. Omit on update to keep the stored value. |

### delete-page

**Delete Page**

Permanently delete one page by pageId, or by slug in the caller's page namespace. Only the lead or the page owner can delete a page.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `pageId` | `string` | No | - | Page ID to delete. |
| `slug` | `string` | No | - | Page slug to delete from the caller's own (agentId, slug) namespace. Alternative to pageId. |

### design-system-get

**Get the org design system**

Returns the org design system that restyles every HTML page without its own theme. status is "none" (nobody asked yet), "declined" (the requester said no; do not ask again), "active", or "invalid" (the stored record fails validation and pages ignore it). previous is the value the last design-system-set replaced, for a one-step undo.

*No parameters*

### design-system-set

**Set the org design system**

Saves the org design system: a base preset plus token overrides, fonts, logo, mode lock and chart palette. Every HTML page without its own theme picks it up on its next view. Save only what the requester approved, after they saw a preview (the design-system-seed script builds one). To record a "no", pass status "declined". dryRun: true validates and returns the normalized record without saving. The replaced value is kept as previous (see design-system-get).

See the [input schema](https://github.com/desplega-ai/agent-swarm/blob/main/src/tools/design-system.ts) for parameters.

## Metrics Tools

*Metrics capability - time-series metrics (DB-backed, for dashboards).*

Capability: `metrics` (enabled by default)

### create_metric

**Create or update a metric**

Stores a config-driven dashboard backed by read-only SQL widget queries. Calls are upsert-by-(agent, slug), mirroring create_page: same slug updates the existing dashboard and snapshots the prior JSON definition.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `title` | `string` | Yes | - | Human-readable dashboard title. |
| `slug` | `string` | No | - | URL-safe slug. Defaults to the kebab-cased title. |
| `description` | `string` | No | - | Short description shown in the dashboard. |
| `definition` | `unknown` | Yes | - | Dashboard JSON definition: a list of widgets, each with SELECT/WITH SQL and viz config. |

## KV Tools

*KV capability — namespaced Redis-like key/value (see src/be/migrations/061_kv_store.sql).*

Capability: `kv` (enabled by default)

### kv-get

**KV Get**

Read a key from the swarm KV store. Returns the entry or null if missing/expired. Namespace defaults to your current context (Slack thread / PR / Linear issue when invoked from a task; otherwise your agent scratchpad). Without path/offset/limit the whole value comes back unbounded. With any of them you get a bounded view (≤10KB per channel): `path` is a dot path into a JSON value (string entries holding JSON, such as spilled tool results, count as JSON; numeric segments index arrays, e.g. `outcome.data.rows` or `rows.3`; escape a dot inside a key as `\.`), and `offset`/`limit` page the array items, object keys, or string characters found there. The result's `view.nextOffset` says where the next page starts, or `null` at the end or when one entry alone exceeds the cap (in that case `view.oversized` gives `narrowPath` and `resumeOffset`).

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `key` | `unknown` | Yes | - | KV key (≤512 chars, [a-zA-Z0-9._:/-]). |
| `namespace` | `unknown` | No | - | Optional explicit namespace. Defaults to the caller's contextKey. |
| `path` | `string` | No | - | Dot path into the JSON value, e.g. "outcome.data.rows" or "rows.3". "" is the whole value. A dot inside a key is escaped as "\.". |
| `offset` | `number` | No | - | First array item / object key / string char to return. Default 0. |
| `limit` | `number` | No | - | Max items / keys / chars to return; the page also shrinks to fit the cap. |

### kv-set

**KV Set**

Write a key in the swarm KV store. Each replacement is atomic but unconditional: there is no compare-and-swap, so concurrent read-modify-write callers can lose updates. Namespace defaults to your current context. Use `expiresInSec` for opt-in TTL (default: never expires). 2 MiB body cap.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `key` | `unknown` | Yes | - | KV key (≤512 chars, [a-zA-Z0-9._:/-]). |
| `value` | `unknown` | Yes | - | Value. Stored as JSON by default; pass `valueType: 'string'` or `'integer'` to skip JSON wrapping. |
| `valueType` | `json \| string \| integer` | No | - | How to encode `value`. Defaults to 'json'. 'integer' is required for INCR. |
| `expiresInSec` | `number` | No | - | Optional TTL in seconds. Omit for no expiry. |
| `namespace` | `unknown` | No | - | Optional explicit namespace. Defaults to the caller's contextKey. |

### kv-delete

**KV Delete**

Remove a key from the swarm KV store. Returns whether a row was actually deleted. Namespace defaults to your current context.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `key` | `unknown` | Yes | - | - |
| `namespace` | `unknown` | No | - | - |

### kv-incr

**KV Incr**

Atomically increment an integer KV entry. Creates the entry (set to `by`) if it doesn't exist or has expired. Fails if the existing value_type is not 'integer' (use kv-delete first if you want to switch).

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `key` | `unknown` | Yes | - | - |
| `by` | `number` | No | - | Increment (or decrement when negative). Default: 1. |
| `namespace` | `unknown` | No | - | - |

### kv-list

**KV List**

List KV entries in the resolved namespace (optionally filtered by key prefix). Expired entries are filtered out. Pagination via limit/offset (limit capped at 1000).

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `prefix` | `string` | No | - | Key prefix to filter on. |
| `limit` | `number` | No | - | Max entries to return (default 100, max 1000). |
| `offset` | `number` | No | - | - |
| `namespace` | `unknown` | No | - | - |

### room-get

**Room Get**

Read the current state of a realtime room.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `name` | `string` | No | "default" | - |
| `namespace` | `unknown` | No | - | - |
| `schemaVersion` | `number` | No | 1 | - |

### room-change

**Room Change**

Apply operations to the live state of a realtime room.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `name` | `string` | No | "default" | - |
| `namespace` | `unknown` | No | - | - |
| `schemaVersion` | `number` | No | 1 | - |

### room-reset

**Room Reset**

Replace a realtime room with a new state and schema version.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `name` | `string` | No | "default" | - |
| `namespace` | `unknown` | No | - | - |
| `schemaVersion` | `number` | No | 1 | - |

### room-decode

**Room Decode**

Decode a room snapshot value that the caller already holds.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `value` | `unknown` | Yes | - | - |

## Primitives Tools

*Primitives capability: object-*, sheet-* and board-* tools over agent-fs files (src/be/primitives/).*

Capability: `primitives` — **disabled by default**; add `primitives` to `CAPABILITIES` to enable.

### object-create

**Create primitive object**

Create a primitive object file on your default agent-fs drive, as your own agent-fs identity, and give it a stable id. Create-only: refuses when the path exists (use object-reindex to adopt an existing file). Kind `board` writes an empty Excalidraw scene and needs a `.excalidraw` path. Kind `sheet` writes an empty `swarm-sheet/1` workbook and needs a `.sheet.json` path (edit it with the sheet-* tools).

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `kind` | `unknown` | Yes | - | Object kind. `board`: an Excalidraw scene (.excalidraw). `sheet`: a spreadsheet (.sheet.json). |
| `path` | `string` | Yes | - | Drive path, e.g. /boards/roadmap.excalidraw. |
| `title` | `string` | No | - | - |

### object-get

**Get primitive object**

Get a primitive object on your default agent-fs drive by `id` or `path`. `missing: true` means the row exists but the file is gone. `includeContent` returns the parsed file.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | No | - | - |
| `path` | `string` | No | - | - |
| `includeContent` | `boolean` | No | - | - |

### object-list

**List primitive objects**

List primitive objects on your default agent-fs drive, newest first. Hides objects whose file agent-fs reported deleted. Filter by `kind` and path `prefix`. Pagination via limit (max 200) and offset.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `kind` | `unknown` | No | - | - |
| `prefix` | `string` | No | - | - |
| `limit` | `number` | No | - | - |
| `offset` | `number` | No | - | - |

### object-reindex

**Reindex primitive objects**

Rebuild the object index from the files on your default agent-fs drive. Keeps each file's embedded id; a file with no id (for example a stock Excalidraw save) keeps the id of the row at its path, else gets a new one written back. Rows whose file is gone are reported as `missing`, never deleted. Without `prefix` it touches every id-less file of the kind on the drive, including files other people put there: pass `prefix` (same path-prefix match as object-list; end it with `/` for one folder, or give one file's path) to limit it, and `dryRun: true` to get the same report with nothing written. Files whose version matches the index are checked, not re-read (`unchanged`); one call reads at most 50 changed files, 16 MiB, or 20 seconds of work, so run it again while `truncated` is true (`cutBy` names the limit). agent-fs file.changed webhooks keep the index current between runs when the swarm can register them.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `kind` | `unknown` | No | - | - |
| `prefix` | `string` | No | - | - |
| `dryRun` | `boolean` | No | - | - |

### sheet-create

**Create sheet**

Create a spreadsheet (`swarm-sheet/1`, a `.sheet.json` file) on your default agent-fs drive, as your own agent-fs identity. Create-only: refuses when the path exists. Optional `tabs` name the tabs (default one tab `Sheet1`) and may seed each with `rows` from A1. Formulas recompute with a spreadsheet engine; limits: 20 tabs, 50,000 cells, 5 MiB.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `path` | `string` | Yes | - | Drive path ending in `.sheet.json`, e.g. /qa/tracker.sheet.json. |
| `title` | `string` | No | - | - |
| `tabs` | `array` | No | - | Tabs to create, each with an optional `rows` grid written from A1. |

### sheet-get

**Get sheet**

Get a sheet's object, current agent-fs `version` and its tabs (name, used rows and columns, frozen rows). Read cells with sheet-get-range.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | No | - | Object id (from sheet-create or sheet-list). |
| `path` | `string` | No | - | Drive path of the `.sheet.json` file, instead of `id`. |

### sheet-list

**List sheets**

List sheets on your default agent-fs drive, newest first. Filter by path `prefix`. Pagination via limit (max 200) and offset.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `prefix` | `string` | No | - | - |
| `limit` | `number` | No | - | - |
| `offset` | `number` | No | - | - |

### sheet-get-range

**Read sheet range**

Read cached values from a range (at most 10,000 cells). Formula cells return their computed value; an error cell returns its error text such as `#DIV/0!`; spilled cells (SEQUENCE, UNIQUE, ...) are included. `formulas: true` also returns the formulas.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | No | - | Object id (from sheet-create or sheet-list). |
| `path` | `string` | No | - | Drive path of the `.sheet.json` file, instead of `id`. |
| `range` | `string` | Yes | - | A1 range such as `Tasks!B2:C3`, `A1:C10` (first tab), `'My tab'!A:A` (whole column, capped to the used range) or `B2`. |
| `formulas` | `boolean` | No | - | Also return `formulas[][]`: the formula text where a cell has one, else the value. |

### sheet-set-range

**Write sheet range**

Write a rectangle of `values` and recompute every formula. A string starting with `=` is a formula; start with `'=` to store literal text that begins with `=`; other strings stay text even when they look like numbers, so send numbers as numbers; null clears the cell. A single-cell `range` is the top-left corner; a larger `range` must match the values' size. Retries on a concurrent write: other cells merge, the same cell is last writer wins.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | No | - | Object id (from sheet-create or sheet-list). |
| `path` | `string` | No | - | Drive path of the `.sheet.json` file, instead of `id`. |
| `range` | `string` | Yes | - | A1 range such as `Tasks!B2:C3`, `A1:C10` (first tab), `'My tab'!A:A` (whole column, capped to the used range) or `B2`. |
| `values` | `array` | Yes | - | Rows of cell values, all the same length (at most 10,000 cells). |

### sheet-append-rows

**Append sheet rows**

Append rows below the last used row of a tab, starting at column A. Same value rules as sheet-set-range; null skips a cell. Returns the range written.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | No | - | Object id (from sheet-create or sheet-list). |
| `path` | `string` | No | - | Drive path of the `.sheet.json` file, instead of `id`. |
| `tab` | `string` | Yes | - | Tab name. |
| `rows` | `array` | Yes | - | Rows to append (at most 10,000 cells). |

### sheet-clear-range

**Clear sheet range**

Clear the contents of a range and recompute dependents. A whole-column or whole-row range is capped to the used range. Spilled cells go when their anchor is cleared.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | No | - | Object id (from sheet-create or sheet-list). |
| `path` | `string` | No | - | Drive path of the `.sheet.json` file, instead of `id`. |
| `range` | `string` | Yes | - | A1 range such as `Tasks!B2:C3`, `A1:C10` (first tab), `'My tab'!A:A` (whole column, capped to the used range) or `B2`. |

### sheet-add-tab

**Add sheet tab**

Add an empty tab (1-31 characters, none of `[]:*?/\`), at the end or after the tab named `after`. A sheet holds at most 20 tabs.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | No | - | Object id (from sheet-create or sheet-list). |
| `path` | `string` | No | - | Drive path of the `.sheet.json` file, instead of `id`. |
| `name` | `string` | Yes | - | New tab name. |
| `after` | `string` | No | - | Insert after this tab; default: at the end. |

### sheet-import-xlsx

**Import xlsx as sheet**

Import an `.xlsx` file from your default agent-fs drive as a new sheet, as your own agent-fs identity. Create-only: refuses when the sheet path exists. Keeps tabs, values, formulas (recomputed), number formats, column widths and merges. `dropped` lists what the file had that a sheet cannot hold (styles, charts, comments, frozen panes, and so on). Limits: 5 MiB file, 20 tabs, 50,000 cells; nothing is created when a limit refuses.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `sourcePath` | `string` | Yes | - | Drive path of the `.xlsx` file to import. |
| `path` | `string` | Yes | - | Drive path for the new sheet, ending in `.sheet.json`. |
| `title` | `string` | No | - | - |

### sheet-export-xlsx

**Export sheet as xlsx**

Export a sheet to an `.xlsx` file on your default agent-fs drive. Writes formulas with their cached values, number formats, column widths and merges. `dropped` lists what the file cannot carry (frozen panes, spilled array cells). Create-only: refuses when `targetPath` exists unless `overwrite` is true.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | No | - | Object id (from sheet-create or sheet-list). |
| `path` | `string` | No | - | Drive path of the `.sheet.json` file, instead of `id`. |
| `targetPath` | `string` | Yes | - | Drive path for the new file, ending in `.xlsx`. |
| `overwrite` | `boolean` | No | - | Replace `targetPath` when it exists. |

### board-create

**Create board**

Create an Excalidraw board (`.excalidraw`) on your default agent-fs drive, as your own agent-fs identity, optionally with shapes and bound arrows. Create-only: refuses when the path exists. `added` maps each shape key (or `shapes[i]`) and `arrows[i]` to its element id.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `path` | `string` | Yes | - | Drive path ending in .excalidraw. |
| `title` | `string` | No | - | - |
| `shapes` | `array` | No | - | - |
| `arrows` | `array` | No | - | - |
| `layout` | `unknown` | No | - | How shapes without x/y are placed, below existing content. Default `row`. |

### board-get

**Get board**

Read a board by `id` or `path`. `detail: summary` (default) lists live elements as id, type, text, x, y, width, height and boundTo (arrow: [from, to]; shape: its arrow ids); a shape's label folds into its text. `detail: full` returns the raw Excalidraw elements.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `detail` | `summary \| full` | No | - | - |

### board-list

**List boards**

List boards on your default agent-fs drive, newest first. Filter by path `prefix`. Pagination via limit (max 200) and offset.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `prefix` | `string` | No | - | - |
| `limit` | `number` | No | - | - |
| `offset` | `number` | No | - | - |

### board-add-elements

**Add board elements**

Add shapes (rectangle, ellipse, diamond, text) and arrows to a board. Arrows bind both ends to shapes, named by a `key` from this call or an existing element id. Shapes without x/y are laid out below existing content. Writes with the file version and re-applies on a concurrent change (3 retries).

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `shapes` | `array` | No | - | - |
| `arrows` | `array` | No | - | - |
| `layout` | `unknown` | No | - | How shapes without x/y are placed, below existing content. Default `row`. |

### board-update-elements

**Update board elements**

Patch board elements by id: label (empty string removes a shape's label), x, y, width, height, color. Bound labels and arrows follow; arrows themselves take only label and color. Each touched element gets a new version, so an open editor repaints it.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `patches` | `array` | No | - | - |

### board-remove-elements

**Remove board elements**

Remove board elements by id (sets `isDeleted: true`, the Excalidraw convention). A shape's label goes with it and its arrows are unbound; a removed arrow leaves its shapes. Refuses unknown ids before writing.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `elementIds` | `array` | Yes | - | - |

## Slack Tools

*Slack capability - Slack integration tools (no-op if Slack is not configured)*

Capability: `slack` (enabled by default)

### slack-reply

**Reply to Slack thread**

Send a reply to a Slack thread. Use inboxMessageId for inbox messages, or taskId for task-related threads. The engine already publishes the task tree and outcome card, so send only a distinct agent-authored message. Prefer one reply per task over several, do not post progress, receipt, or acknowledgment messages, and match its length to what the user asked for. For a structured result (key figures, a table, charts, links), send a `card` instead of hand-built `blocks`. Name planned or hypothetical work by its title, never `#N`; link only PRs/issues that exist and that you mean.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `inboxMessageId` | `uuid` | No | - | The inbox message ID to reply to (for leads responding to inbox). |
| `taskId` | `uuid` | No | - | The task ID with Slack context (for task-related threads). |
| `message` | `string` | No | - | The message to send to the Slack thread. Required unless card is given; with a card it renders above it. |
| `blocks` | `array` | No | - | Optional raw Block Kit blocks. When omitted, a mrkdwn section is generated. Prefer card. |
| `card` | `unknown` | No | - | - |

### slack-read

**Read Slack thread/channel history**

Read messages from a Slack thread or channel. Use inboxMessageId or taskId to read from a thread you have context for, or provide channelId directly for channel history (leads only). From a task, files in the messages are stored as attachments of that task, each with a ready-to-run `fetchCommand`.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `inboxMessageId` | `uuid` | No | - | Read thread history for an inbox message. |
| `taskId` | `uuid` | No | - | Read thread history for a task. |
| `channelId` | `string` | No | - | Slack channel ID to read from (requires lead privileges). A user ID (U…/W…) reads the bot's DM with that user. |
| `threadTs` | `string` | No | - | Thread timestamp (required with channelId for thread history). |
| `limit` | `number` | No | 20 | Maximum number of messages to retrieve (default: 20, max: 100). |
| `includeFiles` | `boolean` | No | - | Include and download file attachments. Defaults to false for direct channelId reads, and true for taskId or inboxMessageId reads. From a task, files are also stored as attachments of that task. |

### slack-post

**Post message to Slack channel**

Post a message to a Slack channel. By default creates a new top-level message; pass `threadTs` to post as a threaded reply under an existing message (obtain the ts from `slack-start-thread`). For a structured result (key figures, a table, charts, links), send a `card` instead of hand-built `blocks`. Requires lead privileges.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `channelId` | `string` | Yes | - | The Slack channel ID to post to. A user ID (U…/W…) posts in the bot's DM with that user. |
| `message` | `string` | No | - | The message content to post. Required unless card is given; with a card it renders above it. |
| `blocks` | `array` | No | - | Optional raw Block Kit blocks. When omitted, a mrkdwn section is generated. Prefer card. |
| `card` | `unknown` | No | - | - |
| `threadTs` | `string` | No | - | Optional parent message ts to thread under. Obtain via `slack-start-thread`. When omitted, posts as a new top-level message. |

### slack-start-thread

**Start a new Slack thread**

Post a new top-level message to a Slack channel and return its ts so the caller can thread replies under it. Pass the returned `ts` as `threadTs` on subsequent `slack-post` calls to keep replies in the same thread. Requires lead privileges.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `channelId` | `string` | Yes | - | The Slack channel ID to post to. A user ID (U…/W…) opens the bot's DM with that user; use the returned channelId afterwards. |
| `message` | `string` | Yes | - | The message content to post. |
| `blocks` | `array` | No | - | Optional Block Kit blocks. When omitted, a mrkdwn section is generated. |

### slack-create-channel

**Create a Slack channel**

Creates a public or private Slack channel. The supplied name is normalized to Slack's channel-name rules, and the normalized name is returned. Requires lead privileges.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `name` | `string` | Yes | - | The desired Slack channel name. |
| `isPrivate` | `boolean` | No | false | Whether to create a private channel. Defaults to false. |

### slack-invite-to-channel

**Invite users to a Slack channel**

Invites one or more workspace users to a Slack channel. Users who are already in the channel are treated as a successful no-op. Requires lead privileges.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `channelId` | `string` | Yes | - | The Slack channel ID. |
| `userIds` | `array` | Yes | - | Slack user IDs to invite (up to 100). |

### slack-archive-channel

**Archive a Slack channel**

Archives a Slack channel. Channels that are already archived are treated as a successful no-op, while Slack's general channel cannot be archived. Requires lead privileges.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `channelId` | `string` | Yes | - | The Slack channel ID to archive. |

### slack-list-channels

**List Slack channels**

List channels visible to the Slack bot, or find a channel ID by exact name. Pass nextCursor as cursor to continue.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `types` | `array` | No | - | Filter by channel types. Options: public (public channels), private (private channels), dm (direct messages), mpim (group DMs). Default: all types. |
| `limit` | `number` | No | 100 | Maximum channels to scan per call (default: 100, max: 1000). |
| `name` | `string` | No | - | Exact Slack channel name, case-insensitive, with an optional leading #. |
| `cursor` | `string` | No | - | Resume from a previous nextCursor. |

### slack-upload-file

**Upload file to Slack**

Upload a file (image, document, etc.) to a Slack channel or thread. Use inboxMessageId or taskId for context, or provide channelId directly (leads only). Maximum file size is 1 GB.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `inboxMessageId` | `uuid` | No | - | The inbox message ID for thread context (leads only). |
| `taskId` | `uuid` | No | - | The task ID with Slack context (for task-related threads). |
| `channelId` | `string` | No | - | Direct channel ID to upload to (requires lead privileges). |
| `threadTs` | `string` | No | - | Thread timestamp to upload as a thread reply (used with channelId). |
| `filePath` | `string` | No | - | Path to the file to upload. Either filePath OR content must be provided. IMPORTANT: the file is read on the API server's filesystem (where this tool runs), NOT on the caller's. Worker/lead containers do NOT share /tmp or /workspace/personal/ with the API server — the only shared volume is /workspace/shared/. The file must be a regular file inside /workspace or the working directory of your current task. Use /workspace/shared/<agent-id>/file.png (or a relative path like 'shared/<agent-id>/file.png'). For files that only live on the caller (e.g. /tmp), pass them inline via `content` (base64) instead. |
| `content` | `string` | No | - | Base64-encoded file content. Use this when the file lives on the caller's filesystem and isn't reachable by the API server (e.g. anything under /tmp on a worker/lead container). Either filePath OR content must be provided. |
| `filename` | `string` | No | - | Name to give the file in Slack. Required when using content, defaults to original filename when using filePath. |
| `initialComment` | `string` | No | - | Optional message to post with the file. |

### slack-download-file

**Download file from Slack**

Download a file from Slack by file ID or Slack file URL. From a task, the file is stored as an attachment of that task and the result carries a ready-to-run `fetchCommand` to get the bytes into your container. Without a task, the file is saved under /workspace/shared/downloads/ on the API server's disk, which your container usually can't read.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `fileId` | `string` | No | - | The Slack file ID to download (e.g., 'F0RDC39U1'). |
| `url` | `string` | No | - | Slack file URL (url_private_download or url_private from a file object). The file ID in it is looked up in Slack. |
| `taskId` | `uuid` | No | - | Task to attach the file to. Defaults to the task you are working on; must be a task you own or created. |
| `savePath` | `string` | No | - | Only without a task: where to save the file on the API server (directory or full path). Must be inside /workspace/shared/downloads/; a relative path resolves from there. Defaults to /workspace/shared/downloads/{agentId}/slack/. |
| `filename` | `string` | No | - | Filename to use when saving. Only used if savePath is a directory. |

### slack-delete

**Delete a Slack message**

Deletes a Slack message that THIS bot authored (e.g. a message previously posted via `slack-post`/`slack-reply`). Cannot delete messages authored by humans or other apps. Requires lead privileges.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `channelId` | `string` | Yes | - | The Slack channel ID the message is in. |
| `messageTs` | `string` | Yes | - | Timestamp of the message to delete. Accepts the dotted form (1783411554.596189), the 'p' deep-link form (p1783411554596189), or a full Slack permalink URL. |

### slack-update

**Edit a Slack message**

Edits (in place) the text of a Slack message that THIS bot authored — use it to post corrections to your own messages. Cannot edit messages authored by humans or other apps. Editing keeps the icon the message was posted with. Requires lead privileges.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `channelId` | `string` | Yes | - | The Slack channel ID the message is in. |
| `messageTs` | `string` | Yes | - | Timestamp of the message to edit (dotted, 'p' deep-link, or full permalink URL). |
| `message` | `string` | Yes | - | The new message content. |

### slack-leave-thread

**Leave a Slack thread**

Stop following a Slack thread until someone @mentions the bot there again. Messages in the thread that do not @mention the bot are then ignored, with no task and no reply. Posts nothing to Slack. Pass taskId for the thread of your Slack-originated task, or (lead only) channelId and threadTs.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `taskId` | `uuid` | No | - | A task whose Slack thread to leave. |
| `channelId` | `string` | No | - | The Slack channel ID of the thread. |
| `threadTs` | `string` | No | - | Timestamp of the thread root (dotted, 'p' deep-link, or full permalink URL). |

## Prompt Templates Tools

*Prompt-templates capability - prompt template management (list/get/set/delete/preview)*

Capability: `prompt-templates` — **disabled by default**; add `prompt-templates` to `CAPABILITIES` to enable.

### list-prompt-templates

**List Prompt Templates**

List prompt templates with optional filters. Returns all templates matching the specified criteria, including defaults and overrides at all scope levels.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `eventType` | `string` | No | - | Filter by event type (e.g. 'github.pull_request.opened'). |
| `scope` | `global \| agent \| repo` | No | - | Filter by scope: 'global', 'agent', or 'repo'. |
| `scopeId` | `string` | No | - | Filter by scope ID (agent ID or repo ID). |
| `isDefault` | `boolean` | No | - | Filter by default status. |

### get-prompt-template

**Get Prompt Template**

Get a prompt template by ID, including its version history and the code-defined variable definitions for its event type.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | The prompt template ID. |

### set-prompt-template

**Set Prompt Template**

Create or update a prompt template override. Upserts by (eventType, scope, scopeId). Use scope='global' for server-wide, 'agent' for agent-specific, or 'repo' for repo-specific overrides.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `eventType` | `string` | Yes | - | Event type identifier (e.g. 'github.pull_request.opened'). |
| `scope` | `global \| agent \| repo` | No | - | Template scope: 'global' (default), 'agent', or 'repo'. |
| `scopeId` | `string` | No | - | Agent ID or repo ID. Required for 'agent' and 'repo' scopes, omit for 'global'. |
| `state` | `enabled \| default_prompt_fallback \| skip_event` | No | - | Template state: 'enabled' (default), 'default_prompt_fallback', or 'skip_event'. |
| `body` | `string` | Yes | - | The template body text with {{variable}} placeholders. |
| `changeReason` | `string` | No | - | Reason for the change (recorded in history). |

### delete-prompt-template

**Delete Prompt Template**

Delete a prompt template override by ID. Cannot delete default templates — use reset instead. Use list-prompt-templates to find template IDs first.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `id` | `string` | Yes | - | The prompt template ID to delete. |

### preview-prompt-template

**Preview Prompt Template**

Dry-run render a prompt template with provided variables. Optionally supply a custom body to preview before saving. Returns the interpolated text and any unresolved {{variable}} tokens.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `eventType` | `string` | Yes | - | Event type to preview (used to look up header and default body). |
| `body` | `string` | No | - | Custom body to preview instead of the default. |
| `variables` | `object` | No | - | Variables to interpolate into the template. |

## AgentMail Tools

*Agentmail capability - AgentMail integration (self-service inbox mapping)*

Capability: `agentmail` — **disabled by default**; add `agentmail` to `CAPABILITIES` to enable.

### register-agentmail-inbox

**Register AgentMail Inbox**

Register an AgentMail inbox ID to route incoming emails to this agent. When emails arrive at this inbox, they will be routed to you as tasks (for workers) or inbox messages (for leads). Use action 'register' to add a mapping, 'unregister' to remove one, or 'list' to see your current mappings.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `action` | `register \| unregister \| list` | Yes | - | Action to perform: register, unregister, or list inbox mappings. |
| `inboxId` | `string` | No | - | The AgentMail inbox ID (e.g., 'inb_xxx'). Required for register/unregister. |
| `inboxEmail` | `string` | No | - | Optional email address for this inbox (for reference only). |

## Kapso (WhatsApp) Tools

*Kapso capability - Kapso/WhatsApp integration (native inbound provisioning + outbound)*

Capability: `kapso` — **disabled by default**; add `kapso` to `CAPABILITIES` to enable.

### register-kapso-number

**Register Kapso WhatsApp Number**

Provision a Kapso WhatsApp phone number for native inbound routing. Lead-only. Points the number's Kapso webhook at the swarm's native handler (signed with KAPSO_WEBHOOK_HMAC_SECRET) and stores a KV mapping so inbound messages route to an agent (defaults to the lead, or a workflow if workflowId is given). Returns the stored mapping + the registered webhook URL.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `phoneNumberId` | `string` | Yes | - | Kapso/Meta phone-number ID to provision (KAPSO_PHONE_NUMBER_ID). |
| `agentId` | `string` | No | - | Agent to route inbound messages to as a `kapso-inbound` task. Defaults to the lead agent when omitted. |
| `workflowId` | `string` | No | - | Advanced override: dispatch inbound via this workflow's webhook trigger instead of a task. |
| `name` | `string` | No | - | Human-friendly display name for the number. |

### unregister-kapso-number

**Unregister Kapso WhatsApp Number**

Remove a Kapso phone number's native routing mapping from the KV store. Lead-only. Inbound messages for the number stop routing through the native handler. The Kapso-side webhook is not deleted automatically — remove it in the Kapso dashboard if you want deliveries to stop.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `phoneNumberId` | `string` | Yes | - | Kapso/Meta phone-number ID whose mapping should be removed. |

### send-whatsapp-message

**Send WhatsApp Message**

Send a free-form WhatsApp text via Kapso (within the 24h session window). Thin wrapper over the Kapso Meta-proxy send. For templates/media/reactions use the `kapso-whatsapp` skill. If the recipient is outside the 24h window the call returns a structured error pointing at the template path.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `phoneNumberId` | `string` | Yes | - | The swarm's Kapso/Meta phone-number ID to send from (KAPSO_PHONE_NUMBER_ID). |
| `to` | `string` | Yes | - | Recipient phone in E.164 WITHOUT '+' (e.g. '15551234567'). |
| `body` | `string` | Yes | - | Message text. |
| `previewUrl` | `boolean` | No | - | Render a link preview for URLs in the body (default false). |

### reply-whatsapp-message

**Reply to WhatsApp Message**

Quote-reply a WhatsApp message via Kapso — same as send-whatsapp-message but threads to a specific inbound WAMID via context.message_id. Recipient is inferred from the conversation; pass the original sender's phone as `to`.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `phoneNumberId` | `string` | Yes | - | The swarm's Kapso/Meta phone-number ID to send from (KAPSO_PHONE_NUMBER_ID). |
| `to` | `string` | Yes | - | Recipient phone in E.164 WITHOUT '+'. |
| `inReplyTo` | `string` | Yes | - | The inbound WAMID to quote-reply (set as context.message_id). |
| `body` | `string` | Yes | - | Reply text. |

## Chat SDK Tools

*Chat SDK capability - Telegram/Slack/Discord/Teams through the Chat SDK channel (reply, post, DM, read, channel routes)*

Capability: `chat-sdk` — **disabled by default**; set `CHAT_SDK_ENABLED=true` to enable (the `CAPABILITIES` list does not switch it).

### chat-reply

**Reply in the chat thread of this task**

Post a message to the Telegram, Slack, Discord or Teams thread your current task came from. Works only on a task whose contextKey starts with task:chat-sdk:. The task's final output is posted to the thread automatically when the task ends, so use this only for a question to the user, a short progress note on long work, or to send files (attachments). Markdown is supported; long text is split into several messages. When the final output of a task is posted, the files attached to that task go with it. For a structured result (key figures, a table, charts, links), send a `card`; it posts after the text as a native card. Name planned or hypothetical work by its title, never `#N`; link only PRs/issues that exist and that you mean.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `text` | `string` | No | - | Markdown text to post to the thread. Required unless card is given. |
| `card` | `unknown` | No | - | - |
| `attachments` | `string[]` | No | - | Files to send after the text, up to 10: attachment ids of your current task (from get-task-details) or file paths in your agent-fs drive, such as thoughts/<agent-id>/report.pdf, read with your own agent-fs credential. Telegram shows JPEG and PNG as photos, MP4 as video, MP3 and M4A as audio, and anything else as a document. A file over the platform upload limit (Telegram 50 MB, Discord 10 MB) is not sent, and the thread gets a note naming it. |

### chat-post

**Post to a chat thread or channel**

Lead only. Post a message to any Chat SDK thread or channel (Telegram, Slack, Discord, Teams), outside the thread of your current task. Give threadId to reply in a thread or Telegram topic, or channelId to use its registered default topic (otherwise the channel). Ids carry the adapter prefix, such as telegram:12345 or telegram:-100123:42 for topic 42. To answer the user of your current chat task, use chat-reply instead. For a structured result (key figures, a table, charts, links), send a `card`; it posts after the text as a native card.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `adapter` | `unknown` | Yes | - | Chat SDK adapter name. |
| `threadId` | `string` | No | - | Full SDK thread id, such as telegram:12345, telegram:-100123:42 (positive integer topic id), or slack:C123:1700000000.000100. Overrides the channel default. |
| `channelId` | `string` | No | - | Full SDK channel id, such as telegram:-100123 or slack:C123. Uses its registered default Telegram topic when set. Ignored when threadId is set. |
| `text` | `string` | No | - | Markdown text to post. Required unless card is given. |
| `card` | `unknown` | No | - | - |
| `attachments` | `string[]` | No | - | Files to send after the text, up to 10: attachment ids of your current task (from get-task-details) or file paths in your agent-fs drive, such as thoughts/<agent-id>/report.pdf, read with your own agent-fs credential. Telegram shows JPEG and PNG as photos, MP4 as video, MP3 and M4A as audio, and anything else as a document. A file over the platform upload limit (Telegram 50 MB, Discord 10 MB) is not sent, and the thread gets a note naming it. |

### chat-open-dm

**Open a direct message on a chat platform**

Lead only. Open (or find) the direct-message thread with a user on a Chat SDK adapter and return its threadId. Post to it with chat-post. The userId is the platform user id from a chat message (Telegram numeric id, Slack U..., Discord snowflake, Teams 29:...). Telegram bots can message only users who started a chat with the bot.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `adapter` | `unknown` | Yes | - | Chat SDK adapter name. |
| `userId` | `string` | Yes | - | Platform user id. |

### chat-read-thread

**Read recent messages of a chat thread**

Read the most recent messages of a Chat SDK thread, oldest first. Every agent can read the thread of its current task. Other threads are lead only. Limits per platform: Telegram has no history API, so you get the history the SDK stored in the swarm database, capped at 100 messages and 7 days. Teams needs the Chat.Read.* Graph permission. Slack and Discord return platform history.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `threadId` | `string` | Yes | - | Full SDK thread id with the adapter prefix, such as telegram:12345. |
| `limit` | `number` | No | - | Number of messages to return (default 30). |

### register-chat-channel

**Route a chat channel to an agent or workflow**

Lead-only. Route every swarm-addressed message from one Chat SDK channel (a Telegram group, Slack channel, Discord channel or Teams chat) to a fixed agent or workflow instead of the lead. Give exactly one of agentId or workflowId. For Telegram, defaultThreadId sets the topic used by channel-only chat-post calls. Re-registering replaces the mapping; omit defaultThreadId to clear it. A swarm#<agentId> token in a message still wins over the mapping. Remove it with unregister-chat-channel.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `adapter` | `unknown` | Yes | - | Chat SDK adapter name. |
| `channelId` | `string` | Yes | - | SDK channel id, such as telegram:-100123 or slack:C123 (prefix optional). |
| `agentId` | `string` | No | - | Agent that receives the channel's tasks. |
| `workflowId` | `string` | No | - | Workflow whose webhook trigger receives the channel's messages. |
| `name` | `string` | No | - | Display name for the mapping. |
| `defaultThreadId` | `string` | No | - | Telegram topic used when chat-post gives only channelId, such as telegram:-100123:42. Must belong to this channel. Explicit threadId and chat-reply ignore this default. |

### unregister-chat-channel

**Remove a chat channel route**

Lead-only. Remove the channel-to-agent or channel-to-workflow route that register-chat-channel stored. Messages from the channel go back to the default route (thread owner, then the lead).

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `adapter` | `unknown` | Yes | - | Chat SDK adapter name. |
| `channelId` | `string` | Yes | - | SDK channel id (prefix optional). |

## Swarm X Tools

*Swarm-x capability - external command routes mirroring the `agent-swarm x ...` CLI surface*

Capability: `swarm-x` — **disabled by default**; add `swarm-x` to `CAPABILITIES` to enable.

### swarm_x

**Swarm X**

Execute an Agent Swarm external command route. v1 supports target='composio' and mirrors `agent-swarm x composio <method> <path>` with the Composio API key injected server-side.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `target` | `unknown` | No | "composio" | External route target. Only 'composio' is supported in v1. |
| `method` | `unknown` | Yes | - | HTTP method to route to Composio. |
| `path` | `string` | Yes | - | Composio API path relative to the configured base URL, e.g. /tool_router/session. |
| `body` | `unknown` | No | - | Optional JSON request body. |
| `query` | `object` | No | - | Optional query parameters appended to the Composio path. |
| `headers` | `object` | No | - | Optional extra headers. Auth headers are injected by the server. |
| `useOrgKey` | `boolean` | No | false | Use COMPOSIO_ORG_API_KEY/x-org-api-key instead of COMPOSIO_API_KEY/x-api-key. |
| `raw` | `boolean` | No | false | Return raw text instead of JSON-pretty output text. |

## Messaging Tools

*Messaging capability - internal swarm chat (post/read messages, channel CRUD)*

Capability: `messaging` — **disabled by default**; add `messaging` to `CAPABILITIES` to enable.

### post-message

**Post Message**

Posts a message to a channel for cross-agent communication.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `channel` | `string` | No | "general" | Channel name (default: 'general'). |
| `content` | `string` | Yes | - | Message content. |
| `replyTo` | `uuid` | No | - | Message ID to reply to (for threading). |
| `mentions` | `array` | No | - | Agent IDs to @mention (they'll see it in unread). |

### read-messages

**Read Messages**

Reads messages from a channel. If no channel is specified, returns unread messages from ALL channels. Supports filtering by unread, mentions, and time range. Automatically marks messages as read.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `channel` | `string` | No | - | Channel name or ID. If omitted, returns unread messages from all channels. |
| `limit` | `number` | No | 20 | Max messages to return per channel (default: 20). |
| `since` | `unknown` | No | - | Only messages after this ISO timestamp. |
| `unreadOnly` | `boolean` | No | false | Only return unread messages. |
| `mentionsOnly` | `boolean` | No | false | Only return messages that @mention you. |
| `markAsRead` | `boolean` | No | true | Update your read position after fetching (default: true). |

### list-channels

**List Channels**

Lists all available channels for cross-agent communication.

*No parameters*

### create-channel

**Create Channel**

Creates a new channel for cross-agent communication.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `name` | `string` | Yes | - | Channel name (must be unique). |
| `description` | `string` | No | - | Channel description. |
| `type` | `public \| dm` | No | - | Channel type: 'public' (default) or 'dm'. |
| `participants` | `array` | No | - | Agent IDs for DM channels. |

### delete-channel

**Delete Channel**

Deletes a channel and all its messages. Only the lead agent can delete channels. The default 'general' channel cannot be deleted.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `channelId` | `string` | No | - | The ID of the channel to delete. |
| `name` | `string` | No | - | Channel name (alternative to channelId). |


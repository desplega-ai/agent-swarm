/**
 * Permission verb registry (DES-445, slice 1).
 *
 * One verb per hard authorization gate (plan Appendix A — 36 HARD sites at
 * HEAD 2026-07-07, incl. the two post-pin PR #918 slack gates, plus the
 * documented-but-unenforced scripts.ts global write/delete gap and the three
 * assertOwnsTask ownership verbs).
 *
 * Naming convention (brainstorm decision): `.own` = scoped to the caller's
 * own resources, `.any` = crosses ownership boundaries (today: lead-gated).
 * Descriptions become an API contract in increment 3 — keep them precise.
 *
 * Scope boundary: the kv `task:page:*` header guard (src/http/kv.ts) is a
 * request-shape structural check, NOT a principal permission — it has no verb
 * and stays inline at its call sites.
 */
import * as z from "zod";

export const PERMISSIONS = {
  "user.manage": {
    description: "Create, update, or deactivate user profiles.",
    namespace: "user",
  },
  "agent.profile.update.any": {
    description: "Update another agent's profile.",
    namespace: "agent",
  },
  "agent.setup-script.write": {
    description: "Write an agent's setup script, which its worker runs as bash at boot.",
    namespace: "agent",
  },
  "agent.act.any": {
    description: "Act on another agent's scope over HTTP.",
    namespace: "agent",
  },
  "agent.context.read.any": {
    description: "View or diff another agent's context history.",
    namespace: "agent",
  },
  "agent.token.manage": {
    description: "Mint, rotate, or revoke an agent-bound worker token.",
    namespace: "agent",
  },
  "agent.lifecycle.manage": {
    description:
      "Preview, soft-delete, or restore an agent, list deleted agents, and read their delete/restore audit.",
    namespace: "agent",
  },
  "user.role.manage": {
    description: "Assign or remove a person's RBAC roles.",
    namespace: "user",
  },
  "task.cancel.any": {
    description: "Cancel any task (beyond tasks the caller created).",
    namespace: "task",
  },
  "task.reopen.any": {
    description: "Reopen any failed task (beyond tasks the caller created).",
    namespace: "task",
  },
  "approval.cancel.any": {
    description: "Cancel a pending approval request.",
    namespace: "approval",
  },
  "approval.respond": {
    description:
      "Approve or reject a pending approval request as a person. Agents never hold it; the request's approvers list still applies.",
    namespace: "approval",
  },
  "improvement.submit": {
    description:
      "Draft a product improvement for desplega. An agent's draft stays pending until a person approves it.",
    namespace: "improvement",
  },
  "improvement.approve": {
    description:
      "Approve and send a drafted product improvement to desplega as a person. Agents never hold it.",
    namespace: "improvement",
  },
  "task.steer.any": {
    description: "Steer any task (beyond tasks the caller created).",
    namespace: "task",
  },
  "task.create.own": {
    description: "Create a task the caller owns.",
    namespace: "task",
  },
  "task.slack.thread.bind": {
    description:
      "Create a task bound to a Slack thread over HTTP: its agent posts progress and outcome in that thread.",
    namespace: "task",
  },
  "task.requester.assign": {
    description:
      "Attribute a new task to a user other than the requester of the caller's own current task.",
    namespace: "task",
  },
  "task.read.own": {
    description: "Read details of a task the principal requested.",
    namespace: "task",
  },
  "task.cancel.own": {
    description: "Cancel a task the principal requested.",
    namespace: "task",
  },
  "task.steer.own": {
    description: "Steer a task the principal requested.",
    namespace: "task",
  },
  "task.action.own": {
    description: "Run actions (follow-up, retry, ...) on a task the principal requested.",
    namespace: "task",
  },
  "task.fs.mutate": {
    description: "Mutate a task's filesystem artifacts and attachments.",
    namespace: "task",
  },
  "task.parent.attach": {
    description:
      "Create a task under an existing parent task. The child inherits the parent's thread context (contextKey, Slack thread, requester).",
    namespace: "task",
  },
  "task.progress.write": {
    description:
      "Write a task's progress, status, or output (its assignee, a lead, a human, or anyone while unassigned).",
    namespace: "task",
  },
  "session.share": {
    description:
      "Change who can view or edit a session the principal owns (the owner check runs in the handler).",
    namespace: "task",
  },
  "session.presence": {
    description: "Join the presence room of a session the principal can view.",
    namespace: "task",
  },
  "session.logs.write.any": {
    description:
      "Write session logs into a task the caller's agent does not hold (lead). The holder check runs in the handler.",
    namespace: "task",
  },
  "session.read.all": {
    description:
      "Opt in to read every user's tasks and sessions (the dashboard's All users scope). Read-only: writes and steering still need the principal's own access.",
    namespace: "task",
  },
  "checklist.write.own": {
    description: "Edit checklist items the caller owns.",
    namespace: "checklist",
  },
  "checklist.write.agent": {
    description: "Change a user's checklist items as an agent. Only the Lead.",
    namespace: "checklist",
  },
  "favorite.write.own": {
    description: "Set a favorite the caller owns.",
    namespace: "favorite",
  },
  "memory.learning.inject": {
    description: "Inject a learning into another agent's memory.",
    namespace: "memory",
  },
  "memory.edit.any": {
    description: "Edit a memory entry (own entries, or any scope as lead).",
    namespace: "memory",
  },
  "memory.write.consolidated": {
    description:
      "Write or move a memory key under a lead-maintained /longterm root (company-story, entities, timeline).",
    namespace: "memory",
  },
  "memory.index": {
    description: "Index memory for oneself, or for any agent as lead, operator, or user.",
    namespace: "memory",
  },
  "memory.read.any": {
    description:
      "List every agent's memories, beyond the caller's own and swarm-scoped entries (lead, operator, or user).",
    namespace: "memory",
  },
  "memory.reembed": {
    description:
      "Start a background re-embed of stored memories (lead, operator, or user), all agents' or one agent's.",
    namespace: "memory",
  },
  "memory.delete.any": {
    description:
      "Delete a memory entry: own agent-scoped entries; swarm-scoped entries as lead, operator, or user; any entry as operator or user.",
    namespace: "memory",
  },
  "channel.delete": {
    description: "Delete a Slack channel.",
    namespace: "channel",
  },
  "repo.merge-policy.write": {
    description:
      "Change a repo's merge policy (the allowMerge guideline or the mergePolicy record), which tells agents whether they may merge a PR themselves and which PRs the swarm may auto-merge.",
    namespace: "repo",
  },
  "repo.exec-config.write": {
    description:
      "Change a repo's url, clonePath or hooks, or create a repo with hooks enabled. Workers clone the url into clonePath and run the hook install there.",
    namespace: "repo",
  },
  "repo.delete": {
    description: "Delete a repo record and the guidelines and merge policy it holds.",
    namespace: "repo",
  },
  "heartbeat.trigger": {
    description: "Run the heartbeat sweep or the heartbeat checklist check on demand.",
    namespace: "heartbeat",
  },
  "budget.write": {
    description:
      "Create, change, or delete a global, agent, or user daily budget that claim admission enforces.",
    namespace: "budget",
  },
  "integration.kapso.manage": {
    description: "Register or unregister a Kapso inbound number.",
    namespace: "integration",
  },
  "integration.chat.manage": {
    description: "Register or unregister a Chat SDK channel route.",
    namespace: "integration",
  },
  "integration.chat.post": {
    description: "Post to a Chat SDK thread or channel other than the thread of the current task.",
    namespace: "integration",
  },
  "integration.chat.read": {
    description: "Read a Chat SDK thread other than the thread of the current task.",
    namespace: "integration",
  },
  "integration.chat.dm": {
    description: "Open a direct-message thread with a user on a Chat SDK adapter.",
    namespace: "integration",
  },
  "integration.slack.post": {
    description: "Post to a direct Slack channel.",
    namespace: "integration",
  },
  "integration.slack.read": {
    description: "Read a direct Slack channel.",
    namespace: "integration",
  },
  "integration.slack.thread.start": {
    description: "Start a thread in a direct Slack channel.",
    namespace: "integration",
  },
  "integration.slack.channel.create": {
    description: "Create a Slack channel.",
    namespace: "integration",
  },
  "integration.slack.channel.invite": {
    description: "Invite users to a Slack channel.",
    namespace: "integration",
  },
  "integration.slack.channel.archive": {
    description: "Archive a Slack channel.",
    namespace: "integration",
  },
  "integration.slack.upload": {
    description: "Upload a file to a direct Slack channel.",
    namespace: "integration",
  },
  "integration.slack.delete": {
    description: "Delete a Slack message.",
    namespace: "integration",
  },
  "integration.slack.update": {
    description: "Update (edit) a Slack message.",
    namespace: "integration",
  },
  "credential-binding.manage": {
    description: "Manage script credential bindings.",
    namespace: "credential-binding",
  },
  "script-connection.manage": {
    description: "Manage script connections.",
    namespace: "script-connection",
  },
  "script-connection.invoke": {
    description: "Invoke a script MCP connection through the server-side proxy.",
    namespace: "script-connection",
  },
  "oauth-app.manage": {
    description: "Register, update, delete, disconnect, or discover OAuth apps.",
    namespace: "oauth-app",
  },
  "oauth-authorization.manage": {
    description: "Start, refresh, or revoke labeled OAuth authorizations on an OAuth app.",
    namespace: "oauth-authorization",
  },
  "config.write.any": {
    description: "Write any swarm-config key.",
    namespace: "config",
  },
  "config.delete.any": {
    description: "Delete any swarm-config entry.",
    namespace: "config",
  },
  "models.catalog.write": {
    description:
      "Force a model-catalog refresh from models.dev or write/delete model-catalog overlay rows.",
    namespace: "models",
  },
  "models.harness-support.write": {
    description:
      "Record whether a pinned harness CLI version accepts a model (a worker reports its own probe results; the operator may correct any row).",
    namespace: "models",
  },
  "models.profiles.write": {
    description:
      "Create, update, or delete model profiles (named harness + model + effort). Operator (shared API key) only.",
    namespace: "models",
  },
  "models.groups.write": {
    description:
      "Create, update, reorder, or delete model groups (named, ordered lists of model profiles). Lead, operator, or admin user.",
    namespace: "models",
  },
  "config.read.secrets": {
    description: "Read unmasked secret config values.",
    namespace: "config",
  },
  "skill.create.swarm": {
    description: "Create a swarm-scoped skill.",
    namespace: "skill",
  },
  "skill.install.any": {
    description: "Install a skill for another agent.",
    namespace: "skill",
  },
  "skill.install.global": {
    description: "Install a remote/global skill.",
    namespace: "skill",
  },
  "skill.uninstall.any": {
    description: "Uninstall a skill for another agent.",
    namespace: "skill",
  },
  "skill.update.any": {
    description: "Update a skill the caller does not own.",
    namespace: "skill",
  },
  "skill.promote.swarm": {
    description: "Promote a skill to swarm scope (skill-approval path).",
    namespace: "skill",
  },
  "skill.delete.any": {
    description: "Delete a skill the caller does not own.",
    namespace: "skill",
  },
  "mcp-server.create.swarm": {
    description: "Create a swarm- or global-scoped MCP server.",
    namespace: "mcp-server",
  },
  "mcp-server.install.any": {
    description: "Install an MCP server for another agent.",
    namespace: "mcp-server",
  },
  "mcp-server.uninstall.any": {
    description: "Uninstall an MCP server for another agent.",
    namespace: "mcp-server",
  },
  "mcp-server.delete.any": {
    description: "Delete an MCP server the caller does not own.",
    namespace: "mcp-server",
  },
  "mcp-server.update.any": {
    description: "Update an MCP server the caller does not own.",
    namespace: "mcp-server",
  },
  "mcp-server.stdio.write": {
    description:
      "Create an agent-scope stdio MCP server, or change or enable what a stdio server runs. A stdio server runs a command on the worker.",
    namespace: "mcp-server",
  },
  "mcp-server.read.secrets": {
    description: "Read resolved MCP server secret env/header values.",
    namespace: "mcp-server",
  },
  "mcp-oauth.authorize.any": {
    description: "Start an MCP-server OAuth authorize flow for a caller-supplied user scope.",
    namespace: "mcp-oauth",
  },
  "mcp-oauth.manage": {
    description:
      "Refresh or revoke an MCP server's OAuth token, or register its OAuth client by hand.",
    namespace: "mcp-oauth",
  },
  "kv.write.any": {
    description:
      "Write another agent's task:agent: KV namespace, or a lead-only family (usecase:*).",
    namespace: "kv",
  },
  "comb.presence": {
    description: "Use dashboard presence rooms for Comb drives.",
    namespace: "comb",
  },
  "fs.join.own": {
    description: "Join the swarm's shared agent-fs drive with your own account email.",
    namespace: "fs",
  },
  "page.delete.any": {
    description: "Delete a page the caller does not own.",
    namespace: "page",
  },
  "design-system.write": {
    description: "Set or decline the org design system that restyles every page.",
    namespace: "page",
  },
  "page.launch": {
    description: "Open a public or authed page: mint its page-session cookie.",
    namespace: "page",
  },
  "prompt-template.write": {
    description:
      "Create, change, reset or delete a prompt template override: any as lead, operator, or user; an agent-scope override only for the caller's own agent.",
    namespace: "prompt-template",
  },
  "objects.read": {
    description:
      "Read a board or sheet on the swarm's shared agent-fs drive through the object routes.",
    namespace: "objects",
  },
  "objects.write": {
    description:
      "Save a board or edit sheet cells on the swarm's shared agent-fs drive through the object routes.",
    namespace: "objects",
  },
  "app.manage": {
    description: "Create, update, delete, or roll back apps, and inspect app version history.",
    namespace: "app",
  },
  "app.read": {
    description:
      "View an app: definition, rows, queries and live updates. No writes, sync or actions.",
    namespace: "app",
  },
  "app.use": {
    description: "View an app and act through it: queries, rows, and actions.",
    namespace: "app",
  },
  "script.global.write": {
    description: "Create or update a global-scope script.",
    namespace: "script",
  },
  "script.global.delete": {
    description: "Delete a global-scope script.",
    namespace: "script",
  },
  "script.search": {
    description: "Search reusable scripts visible to the caller.",
    namespace: "script",
  },
  "script.run": {
    description: "Run a global or inline script as yourself from the user MCP.",
    namespace: "script",
  },
  "script.run.durable": {
    description:
      "Launch a durable script run over HTTP. A user caller names a global script listed in SCRIPT_RUN_USER_ALLOWLIST, which runs as its owning agent.",
    namespace: "script",
  },
  "script.run.cancel": {
    description: "Cancel a durable script run (a user caller: only runs it launched).",
    namespace: "script",
  },
  "workflow.write.any": {
    description: "Create, change, or delete workflow definitions.",
    namespace: "workflow",
  },
  "workflow.trigger": {
    description: "Trigger a workflow run over HTTP.",
    namespace: "workflow",
  },
  "workflow.run.event": {
    description: "Send an event to waiting workflow runs (run-scoped or global).",
    namespace: "workflow",
  },
  "script.api.read.secrets": {
    description: "Reveal an external script API endpoint bearer token.",
    namespace: "script",
  },
  "script.api.create": {
    description: "Expose a script as an external HTTP API endpoint.",
    namespace: "script",
  },
  "script.api.update": {
    description: "Update an external script API endpoint.",
    namespace: "script",
  },
  "script.api.rotate": {
    description: "Rotate an external script API endpoint bearer token.",
    namespace: "script",
  },
  "script.api.delete": {
    description: "Delete an external script API endpoint.",
    namespace: "script",
  },
  "link.remove.any": {
    description: "Remove a link that another agent added by hand.",
    namespace: "link",
  },
  "schedule.deferral.update.any": {
    description: "Change a defer-task schedule the caller did not create.",
    namespace: "schedule",
  },
  "schedule.target.update.any": {
    description:
      "Change what a schedule the caller did not create runs (its target, task template, workflow, script, script args or params).",
    namespace: "schedule",
  },
  "schedule.write.any": {
    description: "Create, change, or delete schedules.",
    namespace: "schedule",
  },
  "schedule.run.any": {
    description: "Run a schedule the caller did not create now, as its creator.",
    namespace: "schedule",
  },
  "runtime_pool.write": {
    description: "Create, update, or delete runtime pools (image, provider kind, placement).",
    namespace: "runtime_pool",
  },
  "runtime_pool.bind": {
    description: "Bind an agent to an existing runtime pool, or create an agent in one.",
    namespace: "runtime_pool",
  },
  "agent_profile.read": {
    description:
      "List and preview installed agent profiles, and select one to create a worker from (creating the worker also needs runtime_pool.bind). A role with runtime_pool.bind and this verb can create a worker that carries the instruction text of a profile that an administrator installed. It cannot choose or change that text.",
    namespace: "agent_profile",
  },
  "runtime_controller.write": {
    description: "Create, update, or delete runtime controllers.",
    namespace: "runtime_controller",
  },
  "extension.write": {
    description: "Install, update, or uninstall a swarm extension.",
    namespace: "extension",
  },
  "extension.activate": {
    description: "Enable, disable, or activate a version of a swarm extension.",
    namespace: "extension",
  },
  "extension.asset.detach": {
    description:
      "Detach an asset from the swarm extension that manages it: the asset becomes editable, and extension upgrades skip it.",
    namespace: "extension",
  },
  "extension.install.inline": {
    description:
      "Install a swarm extension from an inline manifest and files instead of the catalog.",
    namespace: "extension",
  },
  "extension.grant": {
    description:
      "Grant or revoke the runtime operations of the active version of a swarm extension.",
    namespace: "extension",
  },
  "extension.runtime": {
    description:
      "Run one runtime operation as an installed extension. Only an extension principal with an administrator grant for the operation passes. No user, agent or operator key passes.",
    namespace: "extension",
  },
} as const satisfies Record<string, { description: string; namespace: string }>;

export type PermissionVerb = keyof typeof PERMISSIONS;

export const PERMISSION_VERBS = Object.keys(PERMISSIONS) as [PermissionVerb, ...PermissionVerb[]];

export const PermissionVerbSchema = z.enum(PERMISSION_VERBS);

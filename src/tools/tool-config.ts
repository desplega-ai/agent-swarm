/**
 * Core tools cover session startup and recurring fleet-wide operations.
 * Pi exposes registered core tools directly. Claude Code preloads them
 * when TASK_TOOL_PRELOAD_ENABLED is on.
 */
export const CORE_TOOLS = new Set([
  // Session bootstrap
  "join-swarm", // first tool called on startup
  "my-agent-info", // identity check
  "poll-task", // task discovery

  // Task lifecycle (used every session)
  "get-task-details", // inspect assigned task
  "store-progress", // update/complete/fail tasks
  "task-action", // claim/release/accept/reject
  "send-task", // delegate subtasks
  "get-tasks", // list/filter tasks
  "defer-task", // complete now, wake up later to continue
  "await-tasks", // wait for delegated results, defer on timeout

  // Memory (used at session start)
  "memory-search", // recall relevant context
  "memory-get", // retrieve full memory content
  "memory-store", // store a learning (used every session)
  "memory-delete", // delete own memories
  "memory_rate", // rate a memory used in this task (worker→server)

  // Swarm awareness
  "get-swarm", // check who's online

  // Recurring operations (14-day fleet task prevalence)
  "script-run", // run inline or reusable scripts
  "db-query", // inspect swarm state
  "data-query", // SQL over drive files (kept in context so agents reach for it)
  "kv-get", // retrieve durable task data
  "script-query-types", // inspect the live script SDK
  "get-repos", // locate repositories
  "accept-steer", // acknowledge task steering
  "memory-edit", // update existing learnings
  "script-search", // find reusable scripts
  "steer-task", // redirect active work
  "kv-list", // discover durable task data
  "get-config", // inspect configuration
]);

/**
 * Core tools that Claude Code sessions do not preload. Each schema rides in
 * every API call when preloaded, and production sessions call these rarely
 * (2.4% of sessions or less, 2026-11-29 to 2026-12-10). Agents load them
 * through Tool Search when needed. Pi still exposes all of CORE_TOOLS.
 */
const PRELOAD_EXCLUDED_CORE_TOOLS = new Set([
  "join-swarm",
  "my-agent-info",
  "poll-task",
  "task-action",
  "memory-store",
  "memory-delete",
  "memory-edit",
  "get-swarm",
  "data-query",
  "script-query-types",
  "get-repos",
  "accept-steer",
  "script-search",
  "kv-list",
  "get-config",
]);

/** Core tools that Claude Code preloads when TASK_TOOL_PRELOAD_ENABLED is on. */
export const PRELOADED_CORE_TOOLS = new Set(
  [...CORE_TOOLS].filter((name) => !PRELOAD_EXCLUDED_CORE_TOOLS.has(name)),
);

/** Tools that can be discovered via Tool Search on demand */
export const DEFERRED_TOOLS = new Set([
  // Scheduling (6)
  "list-schedules",
  "create-schedule",
  "update-schedule",
  "patch-schedule",
  "delete-schedule",
  "run-schedule-now",

  // Workflows (11)
  "create-workflow",
  "list-workflows",
  "get-workflow",
  "update-workflow",
  "patch-workflow",
  "patch-workflow-node",
  "delete-workflow",
  "trigger-workflow",
  "list-workflow-runs",
  "get-workflow-run",
  "retry-workflow-run",
  "cancel-workflow-run",

  // Config (7)
  "set-config",
  "list-config",
  "delete-config",
  "credential-bindings",
  "script-connections",
  "model-catalog-refresh",
  "model-catalog-overlay-upsert",

  // Model profiles (2)
  "list-model-profiles",
  "check-model-profile",

  // Repos (1)
  "update-repo",

  // Profiles (3)
  "update-profile",
  "agent-profile-update",
  "agent-profile-delete",
  "context-history",
  "context-diff",

  // Swarm messaging (2). Deprecated: the prompt no longer names these tools.
  "read-messages",
  "post-message",

  // Slack (13): task-context gated; keep out of CORE_TOOLS
  "slack-reply",
  "slack-read",
  "slack-upload-file",
  "slack-download-file",
  "slack-list-channels",
  "slack-post",
  "slack-start-thread",
  "slack-create-channel",
  "slack-invite-to-channel",
  "slack-archive-channel",
  "slack-delete",
  "slack-update",
  "slack-leave-thread",

  // Channel management (2)
  "create-channel",
  "delete-channel",
  "list-channels",

  // AgentMail (1)
  "register-agentmail-inbox",

  // Kapso/WhatsApp (4)
  "register-kapso-number",
  "unregister-kapso-number",
  "send-whatsapp-message",
  "reply-whatsapp-message",

  // Chat SDK (6)
  "chat-reply",
  "chat-post",
  "chat-open-dm",
  "chat-read-thread",
  "register-chat-channel",
  "unregister-chat-channel",

  // Tracker (7)
  "tracker-status",
  "get-oauth-access-token",
  "tracker-link-task",
  "tracker-unlink",
  "tracker-sync-status",
  "tracker-map-agent",

  // Prompt Templates (5)
  "list-prompt-templates",
  "get-prompt-template",
  "set-prompt-template",
  "delete-prompt-template",
  "preview-prompt-template",

  // Metrics (1)
  "create_metric",

  // Approval Requests (2)
  "request-human-input",
  "cancel-approval-request",

  // Improvements (1)
  "submit-improvement",

  // Decisions (1)
  "system-one-decide",

  // Skills (12)
  "skill-create",
  "skill-update",
  "skill-delete",
  "skill-get",
  "skill-get-file",
  "skill-list",
  "skill-search",
  "skill-install",
  "skill-uninstall",
  "skill-install-remote",
  "skill-sync-remote",
  "skill-publish",

  // MCP Servers (7)
  "mcp-server-create",
  "mcp-server-delete",
  "mcp-server-get",
  "mcp-server-install",
  "mcp-server-list",
  "mcp-server-uninstall",
  "mcp-server-update",

  // User Identity (3)
  "resolve-user",
  "manage-user",
  "user-roles",

  // Pages and apps (11)
  "app-catalog",
  "app-get",
  "app-list",
  "app-patch",
  "app-patch-node",
  "app-query",
  "app-rows-list",
  "app-row-get",
  "app-row-create",
  "app-rows-create",
  "app-row-patch",
  "app-row-delete",
  "app-rows-delete",
  "app-action-run",
  "app-action-status",
  "app-sync",
  "app-upsert",
  "app-history",
  "app-diff",
  "app-rollback",
  "create_page",
  "delete-page",

  // KV store (3)
  "kv-set",
  "kv-delete",
  "kv-incr",

  // Realtime rooms (4)
  "room-get",
  "room-change",
  "room-reset",
  "room-decode",

  // Primitive objects (4)
  "object-create",
  "object-get",
  "object-list",
  "object-reindex",

  // Sheets (10)
  "sheet-create",
  "sheet-get",
  "sheet-list",
  "sheet-get-range",
  "sheet-set-range",
  "sheet-append-rows",
  "sheet-clear-range",
  "sheet-add-tab",
  "sheet-import-xlsx",
  "sheet-export-xlsx",
  // Boards (6)
  "board-create",
  "board-get",
  "board-list",
  "board-add-elements",
  "board-update-elements",
  "board-remove-elements",

  // Reusable scripts and extensions
  "asset-fork",
  "script-upsert",
  "script-delete",
  "script-apis",
  "launch-script-run",
  "get-script-run",
  "list-script-runs",
  "extension-delete",
  "extension-enable",
  "extension-disable",
  "extension-activate-version",
  "extension-catalog",
  "extension-install",
  "extension-list",
  "extension-replaced-assets",
  "extension-restore-asset",
  "runtime-pool-list",
  "runtime-pool-upsert",
  "runtime-pool-delete",
  "runtime-pool-bind-agent",
  "runtime-pool-create-agent",
  "runtime-controller-list",

  // External command routes (1)
  "swarm_x",

  // Other (4)
  "create-task-plan",
  "cancel-task",
  "inject-learning",
  "get-metrics",
]);

/** All known tool names = CORE_TOOLS ∪ DEFERRED_TOOLS */
export const ALL_TOOLS = new Set([...CORE_TOOLS, ...DEFERRED_TOOLS]);

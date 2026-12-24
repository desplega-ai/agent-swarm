/**
 * The MCP tool behind each `ctx.swarm` method. It lives in this package because the runtime scan
 * (`runtime-scan.ts`) needs it. The rules around it stay in `src/scripts-runtime/sdk-allowlist.ts`.
 */
export const SDK_TOOL_NAME_MAP = {
  // ── memory ──
  memory_search: "memory-search",
  memory_get: "memory-get",
  memory_edit: "memory-edit",
  memory_store: "memory-store",
  memory_rate: "memory_rate",
  memory_delete: "memory-delete", // destructive
  inject_learning: "inject-learning",

  // ── tasks ──
  task_list: "get-tasks",
  task_get: "get-task-details",
  task_storeProgress: "store-progress",
  task_defer: "defer-task",
  task_poll: "poll-task",
  task_send: "send-task",
  task_createPlan: "create-task-plan",
  task_cancel: "cancel-task", // destructive
  task_steer: "steer-task", // destructive
  task_action: "task-action",
  task_actionRun: "task-action-run", // destructive

  // ── links ──
  link_add: "link-add",
  link_list: "link-list",
  link_remove: "link-remove", // destructive

  // ── kv ──
  kv_get: "kv-get",
  kv_getOrNull: "kv-get",
  kv_set: "kv-set",
  kv_delete: "kv-delete",
  kv_del: "kv-delete",
  kv_incr: "kv-incr",
  kv_list: "kv-list",

  // ── realtime rooms ──
  room_get: "room-get",
  room_change: "room-change",
  room_reset: "room-reset",
  room_decode: "room-decode",

  // ── primitive objects (also ctx.objects, see SDK_NAMESPACES) ──
  objects_create: "object-create",
  objects_get: "object-get",
  objects_list: "object-list",
  objects_reindex: "object-reindex",

  // ── sheets (also ctx.sheets, see SDK_NAMESPACES) ──
  sheets_create: "sheet-create",
  sheets_get: "sheet-get",
  sheets_list: "sheet-list",
  sheets_getRange: "sheet-get-range",
  sheets_setRange: "sheet-set-range",
  sheets_appendRows: "sheet-append-rows",
  sheets_clearRange: "sheet-clear-range",
  sheets_addTab: "sheet-add-tab",
  sheets_importXlsx: "sheet-import-xlsx",
  sheets_exportXlsx: "sheet-export-xlsx",
  // ── data (also ctx.data, see SDK_NAMESPACES) ──
  data_query: "data-query",
  // ── boards (also ctx.boards, see SDK_NAMESPACES) ──
  boards_create: "board-create",
  boards_get: "board-get",
  boards_list: "board-list",
  boards_addElements: "board-add-elements",
  boards_updateElements: "board-update-elements",
  boards_removeElements: "board-remove-elements",

  // ── repos ──
  repo_list: "get-repos",
  repo_update: "update-repo",

  // ── schedules ──
  schedule_list: "list-schedules",
  schedule_create: "create-schedule",
  schedule_update: "update-schedule",
  schedule_patch: "patch-schedule",
  schedule_delete: "delete-schedule", // destructive
  schedule_runNow: "run-schedule-now",

  // ── scripts ──
  script_search: "script-search",
  script_run: "script-run",
  script_upsert: "script-upsert",
  script_delete: "script-delete", // destructive
  script_queryTypes: "script-query-types",
  script_launchRun: "launch-script-run",
  script_getRun: "get-script-run",
  script_listRuns: "list-script-runs",

  // ── extensions ──
  extension_delete: "extension-delete",
  extension_enable: "extension-enable",
  extension_disable: "extension-disable",
  extension_activate_version: "extension-activate-version",
  extension_asset_detach: "extension-asset-detach",
  extension_catalog: "extension-catalog",
  extension_install: "extension-install",
  extension_list: "extension-list",
  extension_search: "extension-search",
  runtime_pool_list: "runtime-pool-list",
  runtime_pool_upsert: "runtime-pool-upsert",
  runtime_pool_delete: "runtime-pool-delete",
  runtime_pool_bind_agent: "runtime-pool-bind-agent",
  runtime_pool_create_agent: "runtime-pool-create-agent",
  runtime_controller_list: "runtime-controller-list",

  // ── swarm / agent ──
  swarm_get: "get-swarm",
  agent_info: "my-agent-info",
  agent_join: "join-swarm",
  metrics_get: "get-metrics",
  user_resolve: "resolve-user",
  user_manage: "manage-user",
  db_query: "db-query",

  // ── config ──
  config_get: "get-config",
  config_list: "list-config",
  config_set: "set-config",
  config_delete: "delete-config", // destructive

  // ── model catalog ──
  modelCatalog_refresh: "model-catalog-refresh", // external: fetches models.dev
  modelCatalog_overlayUpsert: "model-catalog-overlay-upsert",
  modelProfile_list: "list-model-profiles",
  modelProfile_check: "check-model-profile",

  // ── slack ──
  slack_read: "slack-read",
  slack_listChannels: "slack-list-channels",
  slack_post: "slack-post", // external: sends to Slack
  slack_reply: "slack-reply", // external: sends to Slack
  slack_startThread: "slack-start-thread", // external: sends to Slack
  slack_createChannel: "slack-create-channel", // external: mutates Slack
  slack_inviteToChannel: "slack-invite-to-channel", // external: mutates Slack
  slack_archiveChannel: "slack-archive-channel", // external: mutates Slack
  slack_uploadFile: "slack-upload-file", // external: sends to Slack
  slack_downloadFile: "slack-download-file",
  slack_delete: "slack-delete", // external: mutates Slack, destructive
  slack_update: "slack-update", // external: mutates Slack
  slack_leaveThread: "slack-leave-thread",

  // ── chat sdk ──
  chat_reply: "chat-reply", // external: sends to the task's chat thread
  chat_post: "chat-post", // external: sends to a chat platform
  chat_openDm: "chat-open-dm", // external: opens a platform DM
  chat_readThread: "chat-read-thread",
  chat_registerChannel: "register-chat-channel",
  chat_unregisterChannel: "unregister-chat-channel", // destructive

  // ── messaging (internal) ──
  message_read: "read-messages",
  message_post: "post-message",

  // ── profiles ──
  profile_update: "update-profile",

  // ── context / profiles ──
  context_history: "context-history",
  context_diff: "context-diff",

  // ── workflows ──
  workflow_list: "list-workflows",
  workflow_get: "get-workflow",
  workflow_create: "create-workflow",
  workflow_update: "update-workflow",
  workflow_patch: "patch-workflow",
  workflow_patchNode: "patch-workflow-node",
  workflow_delete: "delete-workflow", // destructive
  workflow_trigger: "trigger-workflow",
  workflow_listRuns: "list-workflow-runs",
  workflow_getRun: "get-workflow-run",
  workflow_retryRun: "retry-workflow-run",
  workflow_cancelRun: "cancel-workflow-run", // destructive

  // ── prompt templates ──
  prompt_list: "list-prompt-templates",
  prompt_get: "get-prompt-template",
  prompt_set: "set-prompt-template",
  prompt_delete: "delete-prompt-template", // destructive
  prompt_preview: "preview-prompt-template",

  // ── integrations ──
  integration_status: "integration-status",

  // ── tracker ──
  tracker_status: "tracker-status",
  tracker_syncStatus: "tracker-sync-status",
  tracker_linkTask: "tracker-link-task",
  tracker_unlink: "tracker-unlink", // destructive
  tracker_mapAgent: "tracker-map-agent",

  // ── skills ──
  skill_list: "skill-list",
  skill_get: "skill-get",
  skill_getFile: "skill-get-file",
  skill_search: "skill-search",
  skill_create: "skill-create",
  skill_update: "skill-update",
  skill_delete: "skill-delete", // destructive
  skill_install: "skill-install",
  skill_uninstall: "skill-uninstall", // destructive
  skill_publish: "skill-publish",

  // ── mcp servers ──
  mcpServer_list: "mcp-server-list",
  mcpServer_get: "mcp-server-get",
  mcpServer_create: "mcp-server-create",
  mcpServer_update: "mcp-server-update",
  mcpServer_delete: "mcp-server-delete", // destructive
  mcpServer_install: "mcp-server-install",
  mcpServer_uninstall: "mcp-server-uninstall", // destructive

  // ── pages & metrics ──
  app_catalog: "app-catalog",
  app_get: "app-get",
  app_history: "app-history",
  app_diff: "app-diff",
  app_list: "app-list",
  app_patch: "app-patch",
  app_patchNode: "app-patch-node",
  app_query: "app-query",
  app_rows_list: "app-rows-list",
  app_row_get: "app-row-get",
  app_row_create: "app-row-create",
  app_rows_create: "app-rows-create",
  app_row_patch: "app-row-patch",
  app_row_delete: "app-row-delete",
  app_rows_delete: "app-rows-delete",
  app_rollback: "app-rollback",
  app_sync: "app-sync",
  app_actionRun: "app-action-run",
  app_upsert: "app-upsert",
  page_create: "create_page",
  page_delete: "delete-page", // destructive
  designSystem_get: "design-system-get",
  designSystem_set: "design-system-set",
  metric_create: "create_metric",

  // ── human input ──
  request_humanInput: "request-human-input",
  approval_cancel: "cancel-approval-request", // destructive

  // ── decisions ──
  systemOne_decide: "system-one-decide",
} as const;

/** `{ ns: methods }`: `ctx.<ns>.<m>(args)` calls SDK method `<ns>_<m>` and returns its unwrapped result. */
export type SdkNamespaceRegistry = Readonly<Record<string, readonly string[]>>;

/**
 * Tool groups exposed as top-level `ctx.<ns>` namespaces in native and QuickJS
 * scripts and in script workflows. A new entry also needs its `<ns>_<m>`
 * methods in SDK_TOOL_NAME_MAP and a typed key on `ScriptContext` in
 * `src/be/scripts/typecheck.ts`.
 */
export const SDK_NAMESPACES: SdkNamespaceRegistry = Object.freeze({
  objects: ["create", "get", "list", "reindex"],
  sheets: [
    "create",
    "get",
    "list",
    "getRange",
    "setRange",
    "appendRows",
    "clearRange",
    "addTab",
    "importXlsx",
    "exportXlsx",
  ],
  boards: ["create", "get", "list", "addElements", "updateElements", "removeElements"],
  data: ["query"],
});

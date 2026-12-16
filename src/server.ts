import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import pkg from "../package.json";
import { ensureModelProfilesSeeded, ensurePricingSeeded, ensureRbacSeeded } from "./be/boot-seeds";
import { initDb, isPostgresEngine, startPostgres } from "./be/db";
import { startPricingRefreshLoop } from "./be/pricing-refresh";
import { isSteeringEnabled } from "./be/steering";
import { registerGithubTaskReactions } from "./github/task-reactions";
import { loadGlobalConfigsIntoEnv } from "./http/core";
import { isChatSdkEnabled } from "./integrations/chat-sdk/config";
import { MCP_MAX_TOOL_INPUT_ELEMENTS } from "./mcp-limits";
import { resolveTemplate } from "./prompts/resolver";
import { isRbacEnabled } from "./rbac";
import { getSlackConfiguration } from "./slack/config";
import { isSlackLeaveThreadDisabled } from "./slack/left-threads";
import { registerAcceptSteerTool } from "./tools/accept-steer";
import { registerAgentProfileTools } from "./tools/agent-profiles";
import { registerAppActionRunTool } from "./tools/app-action-run";
import { registerAppActionStatusTool } from "./tools/app-action-status";
import { registerAppCatalogTool } from "./tools/app-catalog";
import { registerAppDiffTool } from "./tools/app-diff";
import { registerAppGetTool } from "./tools/app-get";
import { registerAppHistoryTool } from "./tools/app-history";
import { registerAppListTool } from "./tools/app-list";
import { registerAppPatchTool } from "./tools/app-patch";
import { registerAppPatchNodeTool } from "./tools/app-patch-node";
import { registerAppQueryTool } from "./tools/app-query";
import { registerAppRollbackTool } from "./tools/app-rollback";
import { registerAppRowTools } from "./tools/app-rows";
import { registerAppSyncTool } from "./tools/app-sync";
import { registerAppUpsertTool } from "./tools/app-upsert";
import { registerAssetForkTool } from "./tools/asset-fork";
import { registerAwaitTasksTool } from "./tools/await-tasks";
import {
  registerBoardAddElementsTool,
  registerBoardCreateTool,
  registerBoardGetTool,
  registerBoardListTool,
  registerBoardRemoveElementsTool,
  registerBoardUpdateElementsTool,
} from "./tools/boards";
import { registerCancelApprovalRequestTool } from "./tools/cancel-approval-request";
import { registerCancelTaskTool } from "./tools/cancel-task";
import { registerChatOpenDmTool } from "./tools/chat-open-dm";
import { registerChatPostTool } from "./tools/chat-post";
import { registerChatReadThreadTool } from "./tools/chat-read-thread";
import { registerChatReplyTool } from "./tools/chat-reply";
import { registerContextDiffTool } from "./tools/context-diff";
import { registerContextHistoryTool } from "./tools/context-history";
import { registerCreateChannelTool } from "./tools/create-channel";
import { registerCreateMetricTool } from "./tools/create-metric";
import { registerCreatePageTool } from "./tools/create-page";
import { registerCreateTaskPlanTool } from "./tools/create-task-plan";
import { registerCredentialBindingsTool } from "./tools/credential-bindings";
import { registerDataQueryTool } from "./tools/data";
import { registerDbQueryTool } from "./tools/db-query";
import { registerDeferTaskTool } from "./tools/defer-task";
import { registerDeleteChannelTool } from "./tools/delete-channel";
import { registerDeletePageTool } from "./tools/delete-page";
import { registerDesignSystemTools } from "./tools/design-system";
import { registerExtensionActivateVersionTool } from "./tools/extension-activate-version";
import { registerExtensionCatalogTool } from "./tools/extension-catalog";
import { registerExtensionDeleteTool } from "./tools/extension-delete";
import { registerExtensionDisableTool } from "./tools/extension-disable";
import { registerExtensionEnableTool } from "./tools/extension-enable";
import { registerExtensionInstallTool } from "./tools/extension-install";
import { registerExtensionListTool } from "./tools/extension-list";
import { registerExtensionReplacedAssetsTool } from "./tools/extension-replaced-assets";
import { registerExtensionRestoreAssetTool } from "./tools/extension-restore-asset";
import { registerGetMetricsTool } from "./tools/get-metrics";
import { registerGetSwarmTool } from "./tools/get-swarm";
import { registerGetTaskDetailsTool } from "./tools/get-task-details";
import { registerGetTasksTool } from "./tools/get-tasks";
import { registerInjectLearningTool } from "./tools/inject-learning";
import { registerIntegrationStatusTool } from "./tools/integration-status";
import { registerJoinSwarmTool } from "./tools/join-swarm";
// KV capability
import {
  registerKvDeleteTool,
  registerKvGetTool,
  registerKvIncrTool,
  registerKvListTool,
  registerKvSetTool,
} from "./tools/kv";
// Messaging capability
import { registerListChannelsTool } from "./tools/list-channels";
import { registerManageUserTool } from "./tools/manage-user";
// MCP Servers capability
import {
  registerMcpServerCreateTool,
  registerMcpServerDeleteTool,
  registerMcpServerGetTool,
  registerMcpServerInstallTool,
  registerMcpServerListTool,
  registerMcpServerUninstallTool,
  registerMcpServerUpdateTool,
} from "./tools/mcp-servers";
// Memory capability
import { registerMemoryDeleteTool } from "./tools/memory-delete";
import { registerMemoryEditTool } from "./tools/memory-edit";
import { registerMemoryGetTool } from "./tools/memory-get";
import { registerMemoryRateTool } from "./tools/memory-rate";
import { registerMemorySearchTool } from "./tools/memory-search";
import { registerMemoryStoreTool } from "./tools/memory-store";
import {
  registerModelCatalogOverlayUpsertTool,
  registerModelCatalogRefreshTool,
} from "./tools/model-catalog";
import { registerCheckModelProfileTool } from "./tools/model-profiles/check-model-profile";
import { registerListModelProfilesTool } from "./tools/model-profiles/list-model-profiles";
import { registerMyAgentInfoTool } from "./tools/my-agent-info";
import { registerGetOauthAccessTokenTool } from "./tools/oauth-access-token";
import {
  registerObjectCreateTool,
  registerObjectGetTool,
  registerObjectListTool,
  registerObjectReindexTool,
} from "./tools/objects";
import { registerPollTaskTool } from "./tools/poll-task";
import { registerPostMessageTool } from "./tools/post-message";
// Prompt template tools
import {
  registerDeletePromptTemplateTool,
  registerGetPromptTemplateTool,
  registerListPromptTemplatesTool,
  registerPreviewPromptTemplateTool,
  registerSetPromptTemplateTool,
} from "./tools/prompt-templates";
import { registerReadMessagesTool } from "./tools/read-messages";
import { registerRegisterAgentmailInboxTool } from "./tools/register-agentmail-inbox";
import {
  registerRegisterChatChannelTool,
  registerUnregisterChatChannelTool,
} from "./tools/register-chat-channel";
import {
  registerRegisterKapsoNumberTool,
  registerUnregisterKapsoNumberTool,
} from "./tools/register-kapso-number";
// Services capability
// Repo management tools
import { registerGetReposTool, registerUpdateRepoTool } from "./tools/repos";
import { registerRequestHumanInputTool } from "./tools/request-human-input";
import { registerResolveUserTool } from "./tools/resolve-user";
import {
  registerRoomChangeTool,
  registerRoomDecodeTool,
  registerRoomGetTool,
  registerRoomResetTool,
} from "./tools/rooms";
import { registerRuntimeControllerListTool } from "./tools/runtime-controller-list";
import { registerRuntimePoolBindAgentTool } from "./tools/runtime-pool-bind-agent";
import { registerRuntimePoolCreateAgentTool } from "./tools/runtime-pool-create-agent";
import { registerRuntimePoolDeleteTool } from "./tools/runtime-pool-delete";
import { registerRuntimePoolListTool } from "./tools/runtime-pool-list";
import { registerRuntimePoolUpsertTool } from "./tools/runtime-pool-upsert";
// Scheduling capability
import {
  registerCreateScheduleTool,
  registerDeleteScheduleTool,
  registerListSchedulesTool,
  registerPatchScheduleTool,
  registerRunScheduleNowTool,
  registerUpdateScheduleTool,
} from "./tools/schedules";
import { registerScriptApisTool } from "./tools/script-apis";
import { registerScriptConnectionsTool } from "./tools/script-connections";
import { registerScriptDeleteTool } from "./tools/script-delete";
import { registerScriptQueryTypesTool } from "./tools/script-query-types";
import { registerScriptRunTool } from "./tools/script-run";
import { registerScriptRunsTools } from "./tools/script-runs";
import { registerScriptSearchTool } from "./tools/script-search";
import { registerScriptUpsertTool } from "./tools/script-upsert";
import { registerSendTaskTool } from "./tools/send-task";
import {
  registerSheetAddTabTool,
  registerSheetAppendRowsTool,
  registerSheetClearRangeTool,
  registerSheetCreateTool,
  registerSheetExportXlsxTool,
  registerSheetGetRangeTool,
  registerSheetGetTool,
  registerSheetImportXlsxTool,
  registerSheetListTool,
  registerSheetSetRangeTool,
} from "./tools/sheets";
// Skills capability
import {
  registerSkillCreateTool,
  registerSkillDeleteTool,
  registerSkillGetFileTool,
  registerSkillGetTool,
  registerSkillInstallRemoteTool,
  registerSkillInstallTool,
  registerSkillListTool,
  registerSkillPublishTool,
  registerSkillSearchTool,
  registerSkillSyncRemoteTool,
  registerSkillUninstallTool,
  registerSkillUpdateTool,
} from "./tools/skills";
import { registerSlackArchiveChannelTool } from "./tools/slack-archive-channel";
import { registerSlackCreateChannelTool } from "./tools/slack-create-channel";
import { registerSlackDeleteTool } from "./tools/slack-delete";
import { registerSlackDownloadFileTool } from "./tools/slack-download-file";
import { registerSlackInviteToChannelTool } from "./tools/slack-invite-to-channel";
import { registerSlackLeaveThreadTool } from "./tools/slack-leave-thread";
import { registerSlackListChannelsTool } from "./tools/slack-list-channels";
import { registerSlackPostTool } from "./tools/slack-post";
import { registerSlackReadTool } from "./tools/slack-read";
import { registerSlackReplyTool } from "./tools/slack-reply";
import { registerSlackStartThreadTool } from "./tools/slack-start-thread";
import { registerSlackUpdateTool } from "./tools/slack-update";
import { registerSlackUploadFileTool } from "./tools/slack-upload-file";
import { registerSteerTaskTool } from "./tools/steer-task";
import { registerStoreProgressTool } from "./tools/store-progress";
import { registerSubmitImprovementTool } from "./tools/submit-improvement";
// Swarm config tools
import {
  registerDeleteConfigTool,
  registerGetConfigTool,
  registerListConfigTool,
  registerSetConfigTool,
} from "./tools/swarm-config";
import { registerSwarmXTool } from "./tools/swarm-x";
// Task pool capability
import { registerSystemOneDecideTool } from "./tools/system-one-decide";
import { registerTaskActionTool } from "./tools/task-action";
import { CORE_TOOLS, PRELOADED_CORE_TOOLS } from "./tools/tool-config";
// Tracker capability
import {
  registerTrackerLinkTaskTool,
  registerTrackerMapAgentTool,
  registerTrackerStatusTool,
  registerTrackerSyncStatusTool,
  registerTrackerUnlinkTool,
} from "./tools/tracker";
// Profiles capability
import { registerUpdateProfileTool } from "./tools/update-profile";
import { registerUserRolesTool } from "./tools/user-roles";
import { setPreloadedTools } from "./tools/utils";
import {
  registerReplyWhatsappMessageTool,
  registerSendWhatsappMessageTool,
} from "./tools/whatsapp-message";
// Workflows capability
import {
  registerCancelWorkflowRunTool,
  registerCreateWorkflowTool,
  registerDeleteWorkflowTool,
  registerGetWorkflowRunTool,
  registerGetWorkflowTool,
  registerListWorkflowRunsTool,
  registerListWorkflowsTool,
  registerPatchWorkflowNodeTool,
  registerPatchWorkflowTool,
  registerRetryWorkflowRunTool,
  registerTriggerWorkflowTool,
  registerUpdateWorkflowTool,
} from "./tools/workflows";
import { parseEnabledTools } from "./utils/enabled-tools";
import { resolveScriptsOnlyMode } from "./utils/scripts-only-mode";

// Every known capability, including the ones disabled by default. Exported for
// surfaces that must see the full tool registry regardless of deployment
// defaults (tests, drift checks).
export const ALL_CAPABILITIES = [
  "core",
  "task-pool",
  "scripts",
  "config",
  "prompt-templates",
  "mcp",
  "profiles",
  "scheduling",
  "memory",
  "workflows",
  "pages",
  "metrics",
  "kv",
  "slack",
  "tracker",
  "skills",
  "messaging",
  "repo",
  "agentmail",
  "kapso",
  "chat-sdk",
  "swarm-x",
  "primitives",
] as const;

type CAPABILITIES_T = (typeof ALL_CAPABILITIES)[number];

// Capability-based feature flags
const DEFAULT_CAPABILITIES: string = [
  "core",
  "task-pool",
  "scripts",
  "config",
  "mcp",
  "profiles",
  "scheduling",
  "memory",
  "workflows",
  "pages",
  "metrics",
  "kv",
  "slack",
  "tracker",
  "skills",
  "repo",
  //
  // Disabled by default
  //
  // "prompt-templates",
  // "messaging",
  // "swarm-x",
  // "agentmail",
  // "kapso",
  // "chat-sdk", (added by getEnabledCapabilities when CHAT_SDK_ENABLED is true)
  // "primitives", (scripts still reach object-* through the full-surface bridge)
].join(",");

// Note: unknown names are kept (they never match hasCapability); workers
// reuse this env var for free-form skill tags, so dropping them here would
// break agent capability declarations. Empty entries (trailing commas) are
// filtered so they can't leak into enabledCapabilities payloads.
const getCapabilities = (): Set<CAPABILITIES_T> =>
  new Set(
    (process.env.CAPABILITIES || DEFAULT_CAPABILITIES)
      .split(",")
      .map((s) => s.trim() as CAPABILITIES_T)
      .filter((s) => s.length > 0),
  );

export function hasCapability(cap: CAPABILITIES_T): boolean {
  return getCapabilities().has(cap);
}

const KNOWN_CAPABILITIES: ReadonlySet<string> = new Set(ALL_CAPABILITIES);

export function getEnabledCapabilities(): CAPABILITIES_T[] {
  // Only known flags: the register response validates against ALL_CAPABILITIES,
  // so a retired name still listed in CAPABILITIES (e.g. `services`) would
  // otherwise turn every agent registration into a 500.
  const capabilities: CAPABILITIES_T[] = Array.from(getCapabilities()).filter(
    (capability) => KNOWN_CAPABILITIES.has(capability) && capability !== "chat-sdk",
  );
  // The Chat SDK channel follows CHAT_SDK_ENABLED, not the CAPABILITIES list.
  if (isChatSdkEnabled()) capabilities.push("chat-sdk");
  // Do not advertise usable Slack tools to workers when the transport is
  // invalid, or when the built-in Slack app is off (SLACK_DISABLE, required by
  // the Chat SDK Slack adapter).
  const slack = getSlackConfiguration();
  return slack.mode !== null && !slack.disabled
    ? capabilities
    : capabilities.filter((capability) => capability !== "slack");
}

/**
 * Experimental "code-mode" surface: when SCRIPTS_ONLY_MCP=true, the externally
 * exposed MCP server registers ONLY the reusable-script tools. Agents perform
 * every other swarm operation (task lifecycle, messaging, memory, kv, …) from
 * inside scripts via the SDK bridge (src/http/mcp-bridge.ts), which builds its
 * own full-surface server instance and is NOT affected by this flag.
 */
export function isScriptsOnlyMcp(): boolean {
  return resolveScriptsOnlyMode({ env: process.env.SCRIPTS_ONLY_MCP });
}

const loggedToolAllowlistWarnings = new Set<string>();

function warnToolAllowlistOnce(message: string): void {
  if (loggedToolAllowlistWarnings.has(message)) return;
  loggedToolAllowlistWarnings.add(message);
  console.warn(message);
}

/**
 * SWARM_ENABLED_TOOLS: an optional explicit allowlist for the externally
 * exposed MCP surface. Returns undefined (capability-driven surface) when the
 * value is unset, blank, or invalid. Never logs the raw value.
 */
function resolveToolAllowlist(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  try {
    const tools = parseEnabledTools(value);
    if (!tools) {
      warnToolAllowlistOnce("[MCP] SWARM_ENABLED_TOOLS is set but lists no tools; ignoring it");
    }
    return tools;
  } catch {
    warnToolAllowlistOnce("[MCP] Invalid SWARM_ENABLED_TOOLS; ignoring it");
    return undefined;
  }
}

/** Drop every registered tool the allowlist does not name; warn on unknown names. */
function applyToolAllowlist(server: McpServer, allowlist: readonly string[]): void {
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- the MCP SDK keeps its tool registry private.
  const tools = (server as unknown as { _registeredTools: Record<string, { remove(): void }> })
    ._registeredTools;
  const allowed = new Set(allowlist);
  for (const [name, tool] of Object.entries(tools)) {
    if (!allowed.has(name)) tool.remove();
  }
  const unknown = allowlist.filter((name) => !Object.hasOwn(tools, name));
  if (unknown.length > 0) {
    warnToolAllowlistOnce(
      `[MCP] SWARM_ENABLED_TOOLS names unknown tools, ignoring them: ${unknown.join(", ")}`,
    );
  }
}

function removeTools(server: McpServer, names: readonly string[]): void {
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- the MCP SDK keeps its tool registry private.
  const tools = (server as unknown as { _registeredTools: Record<string, { remove(): void }> })
    ._registeredTools;
  for (const name of names) tools[name]?.remove();
}

export async function createServer(
  opts: {
    scriptsOnly?: boolean;
    fullSurface?: boolean;
    preloadCoreTools?: boolean;
    preloadedTools?: readonly string[];
    /** Raw SWARM_ENABLED_TOOLS value for this session; defaults to the env. */
    enabledTools?: string;
    /** Tool names removed from this session after registration (task-context filters). */
    excludedTools?: readonly string[];
  } = {},
) {
  // Initialize database with WAL mode
  // Uses DATABASE_PATH env var for Docker volume compatibility (WAL needs .sqlite, .sqlite-wal, .sqlite-shm on same filesystem)
  // DATABASE_URL with a postgres:// scheme selects the Postgres engine instead (async start).
  // Before the config load below: it is the first database read.
  if (isPostgresEngine()) await startPostgres();
  else initDb(process.env.DATABASE_PATH);

  // Reload env
  await loadGlobalConfigsIntoEnv(true);

  // The tool allowlist replaces CAPABILITIES and SCRIPTS_ONLY_MCP when set.
  // Full-surface consumers (the scripts SDK bridge) ignore it.
  const toolAllowlist =
    opts.fullSurface === true
      ? undefined
      : resolveToolAllowlist(opts.enabledTools ?? process.env.SWARM_ENABLED_TOOLS);

  // Capability flags shape the externally exposed MCP tool list only. Internal
  // full-surface consumers (the scripts SDK bridge, drift-check tests) pass
  // fullSurface to register every tool group regardless of CAPABILITIES.
  // An allowlist also registers every group, then prunes to the listed names.
  // This shadows the module-level hasCapability for the registrations below.
  // `chat-sdk` follows CHAT_SDK_ENABLED (as in getEnabledCapabilities), not
  // the CAPABILITIES list.
  const hasCapability = (cap: CAPABILITIES_T): boolean =>
    opts.fullSurface === true ||
    toolAllowlist !== undefined ||
    (cap === "chat-sdk" ? isChatSdkEnabled() : getCapabilities().has(cap));

  // Phase 2: project the vendored models.dev snapshot into the pricing table.
  // Idempotent (INSERT OR IGNORE keyed on PK with effective_from=0). This runs
  // once per database handle, not once per MCP session: the seed is an
  // 8.6 MB parse plus a write transaction, and createServer() runs
  // on every `POST /mcp` session init. The HTTP boot path seeds first, so
  // sessions normally skip it; standalone callers (stdio, tests) seed here.
  // See src/be/seed-pricing.ts for the projection logic and the
  // manual-override constants for runtime-fee / ACU pricing.
  await ensurePricingSeeded();
  startPricingRefreshLoop();
  try {
    await ensureModelProfilesSeeded();
  } catch (err) {
    console.error("[server] Failed to seed model profiles:", err);
  }

  try {
    await ensureRbacSeeded();
  } catch (err) {
    console.error("[startup] Failed to sync RBAC seed rows:", err);
    // RBAC flag-on must fail closed; flag-off deployments should not be bricked
    // by role-catalog drift for a disabled security feature.
    if (isRbacEnabled()) throw err;
  }

  // Subscribe API-side integrations to task-lifecycle events. Idempotent.
  // (Inverts the old be/db → github/task-reactions import; see cycle-break #4.)
  registerGithubTaskReactions();

  const server = new McpServer(
    {
      name: pkg.name,
      version: pkg.version,
      description: pkg.description,
    },
    {
      ...(opts.preloadedTools?.length
        ? { instructions: (await resolveTemplate("system.agent.tool_preload", {})).text }
        : {}),
      capabilities: {
        logging: {},
      },
      maxToolInputElements: MCP_MAX_TOOL_INPUT_ELEMENTS,
    },
  );

  const scriptsOnly = toolAllowlist === undefined && (opts.scriptsOnly ?? isScriptsOnlyMcp());
  const taskTools = opts.preloadedTools ?? [];
  // The scripts-only surface is a handful of tools, so it keeps the full core preload.
  const coreTools = scriptsOnly ? CORE_TOOLS : PRELOADED_CORE_TOOLS;
  setPreloadedTools(server, opts.preloadCoreTools ? [...coreTools, ...taskTools] : taskTools);

  // Scripts-only surface (experimental code-mode): register just the script
  // catalog tools and stop. script-connections / script-apis stay out — they
  // are lead-only security admin and excluded from the scripts SDK too.
  if (scriptsOnly) {
    registerAssetForkTool(server);
    registerAgentProfileTools(server);
    registerScriptSearchTool(server);
    registerScriptRunTool(server);
    registerScriptUpsertTool(server);
    registerExtensionDeleteTool(server);
    registerExtensionEnableTool(server);
    registerExtensionDisableTool(server);
    registerExtensionActivateVersionTool(server);
    registerExtensionCatalogTool(server);
    registerExtensionInstallTool(server);
    registerExtensionListTool(server);
    registerExtensionReplacedAssetsTool(server);
    registerExtensionRestoreAssetTool(server);
    registerScriptDeleteTool(server);
    registerScriptQueryTypesTool(server);
    registerScriptRunsTools(server);

    return server;
  }

  // Start of default-enabled capabilities

  // Core capability - swarm membership, task flow, progress, user identity, and lead debug tools
  if (hasCapability("core")) {
    registerAssetForkTool(server);
    registerJoinSwarmTool(server);
    registerPollTaskTool(server);
    registerGetSwarmTool(server);
    registerGetTasksTool(server);
    registerGetMetricsTool(server);
    registerSendTaskTool(server);
    registerCreateTaskPlanTool(server);
    registerListModelProfilesTool(server);
    registerCheckModelProfileTool(server);
    registerGetTaskDetailsTool(server);
    registerStoreProgressTool(server);
    registerMyAgentInfoTool(server);
    registerCancelTaskTool(server);
    registerSubmitImprovementTool(server);

    // User identity tools
    registerResolveUserTool(server);
    registerManageUserTool(server); // self-guards with lead check
    registerUserRolesTool(server); // self-guards with lead check

    // Debug tools. Neither has a lead check: both are open to every
    // authenticated agent. db-query refuses credential tables and its results
    // are scrubbed; get-oauth-access-token returns tokens by design.
    registerDbQueryTool(server);
    registerGetOauthAccessTokenTool(server);

    // SQL over the agent's own agent-fs drive files; refuses at call time without an agent-fs key.
    registerDataQueryTool(server);

    // Read-only integration states (the GET /status truth) plus script connection slugs.
    registerIntegrationStatusTool(server);

    // Steering acknowledgement must ship with core: steering delivery works on
    // directly-assigned tasks (no task-pool capability required), and without
    // accept-steer every delivered message would be stuck at `delivered`.
    if (isSteeringEnabled()) {
      registerAcceptSteerTool(server);
      registerSteerTaskTool(server);
    }
  }

  // Task pool capability - task pool operations (create unassigned, claim, release, accept, reject)
  if (hasCapability("task-pool")) {
    registerTaskActionTool(server);
  }

  // Config capability - swarm config management and credential bindings
  if (hasCapability("config")) {
    registerSetConfigTool(server);
    registerGetConfigTool(server);
    registerListConfigTool(server);
    registerDeleteConfigTool(server);
    registerCredentialBindingsTool(server);
    registerModelCatalogRefreshTool(server);
    registerModelCatalogOverlayUpsertTool(server);
  }

  // Scripts capability - reusable script catalog (HTTP MCP only in v1)
  if (hasCapability("scripts")) {
    registerScriptSearchTool(server);
    registerScriptConnectionsTool(server);
    registerScriptApisTool(server);
    registerScriptRunTool(server);
    registerScriptUpsertTool(server);
    registerExtensionDeleteTool(server);
    registerExtensionEnableTool(server);
    registerExtensionDisableTool(server);
    registerExtensionActivateVersionTool(server);
    registerExtensionCatalogTool(server);
    registerExtensionInstallTool(server);
    registerExtensionListTool(server);
    registerExtensionReplacedAssetsTool(server);
    registerExtensionRestoreAssetTool(server);
    registerRuntimePoolListTool(server);
    registerRuntimePoolUpsertTool(server);
    registerRuntimePoolDeleteTool(server);
    registerRuntimePoolBindAgentTool(server);
    registerRuntimePoolCreateAgentTool(server);
    registerRuntimeControllerListTool(server);
    registerScriptDeleteTool(server);
    registerScriptQueryTypesTool(server);
    registerScriptRunsTools(server);
  }

  // MCP capability - managed MCP server registry (CRUD + install/uninstall)
  if (hasCapability("mcp")) {
    registerMcpServerCreateTool(server);
    registerMcpServerUpdateTool(server);
    registerMcpServerDeleteTool(server);
    registerMcpServerGetTool(server);
    registerMcpServerListTool(server);
    registerMcpServerInstallTool(server);
    registerMcpServerUninstallTool(server);
  }

  // Profiles capability - agent profile management
  if (hasCapability("profiles")) {
    registerAgentProfileTools(server);
    registerUpdateProfileTool(server);
    registerContextHistoryTool(server);
    registerContextDiffTool(server);
  }

  // Repo capability - repository configuration management
  if (hasCapability("repo")) {
    registerGetReposTool(server);
    registerUpdateRepoTool(server);
  }

  // Scheduling capability - scheduled task management
  if (hasCapability("scheduling")) {
    registerListSchedulesTool(server);
    registerCreateScheduleTool(server);
    registerDeferTaskTool(server);
    registerAwaitTasksTool(server);
    registerUpdateScheduleTool(server);
    registerPatchScheduleTool(server);
    registerDeleteScheduleTool(server);
    registerRunScheduleNowTool(server);
  }

  // Memory capability - persistent memory with vector search
  if (hasCapability("memory")) {
    registerMemorySearchTool(server);
    registerMemoryStoreTool(server);
    registerMemoryGetTool(server);
    registerMemoryEditTool(server);
    registerMemoryDeleteTool(server);
    registerMemoryRateTool(server);
    registerInjectLearningTool(server);
  }

  // Tracker capability - external issue tracker integration
  if (hasCapability("tracker")) {
    registerTrackerStatusTool(server);
    registerTrackerLinkTaskTool(server);
    registerTrackerUnlinkTool(server);
    registerTrackerSyncStatusTool(server);
    registerTrackerMapAgentTool(server);
  }

  // Workflows capability - DAG-based automation workflows
  if (hasCapability("workflows")) {
    registerCreateWorkflowTool(server);
    registerListWorkflowsTool(server);
    registerGetWorkflowTool(server);
    registerUpdateWorkflowTool(server);
    registerPatchWorkflowTool(server);
    registerPatchWorkflowNodeTool(server);
    registerDeleteWorkflowTool(server);
    registerTriggerWorkflowTool(server);
    registerListWorkflowRunsTool(server);
    registerGetWorkflowRunTool(server);
    registerRetryWorkflowRunTool(server);
    registerCancelWorkflowRunTool(server);
    registerSystemOneDecideTool(server);
    registerRequestHumanInputTool(server);
    registerCancelApprovalRequestTool(server);
  }

  // Skills capability - installable skill packages (create, search, install, publish)
  if (hasCapability("skills")) {
    registerSkillCreateTool(server);
    registerSkillUpdateTool(server);
    registerSkillDeleteTool(server);
    registerSkillGetTool(server);
    registerSkillGetFileTool(server);
    registerSkillListTool(server);
    registerSkillSearchTool(server);
    registerSkillInstallTool(server);
    registerSkillUninstallTool(server);
    registerSkillInstallRemoteTool(server);
    registerSkillSyncRemoteTool(server);
    registerSkillPublishTool(server);
  }

  // Pages capability - DB-backed lightweight artifacts (HTML / JSON specs).
  if (hasCapability("pages")) {
    registerAppGetTool(server);
    registerAppRowTools(server);
    registerAppActionRunTool(server);
    registerAppActionStatusTool(server);
    registerAppHistoryTool(server);
    registerAppDiffTool(server);
    registerAppListTool(server);
    registerAppPatchTool(server);
    registerAppPatchNodeTool(server);
    registerAppCatalogTool(server);
    registerAppQueryTool(server);
    registerAppRollbackTool(server);
    registerAppSyncTool(server);
    registerAppUpsertTool(server);
    registerCreatePageTool(server);
    registerDeletePageTool(server);
    registerDesignSystemTools(server);
  }

  // Metrics capability - time-series metrics (DB-backed, for dashboards).
  if (hasCapability("metrics")) {
    registerCreateMetricTool(server);
  }

  // KV capability — namespaced Redis-like key/value (see src/be/migrations/061_kv_store.sql).
  if (hasCapability("kv")) {
    registerKvGetTool(server);
    registerKvSetTool(server);
    registerKvDeleteTool(server);
    registerKvIncrTool(server);
    registerKvListTool(server);
    registerRoomGetTool(server);
    registerRoomChangeTool(server);
    registerRoomResetTool(server);
    registerRoomDecodeTool(server);
  }

  // Primitives capability: object-*, sheet-* and board-* tools over agent-fs files (src/be/primitives/).
  if (hasCapability("primitives")) {
    registerObjectCreateTool(server);
    registerObjectGetTool(server);
    registerObjectListTool(server);
    registerObjectReindexTool(server);
    registerSheetCreateTool(server);
    registerSheetGetTool(server);
    registerSheetListTool(server);
    registerSheetGetRangeTool(server);
    registerSheetSetRangeTool(server);
    registerSheetAppendRowsTool(server);
    registerSheetClearRangeTool(server);
    registerSheetAddTabTool(server);
    registerSheetImportXlsxTool(server);
    registerSheetExportXlsxTool(server);
    registerBoardCreateTool(server);
    registerBoardGetTool(server);
    registerBoardListTool(server);
    registerBoardAddElementsTool(server);
    registerBoardUpdateElementsTool(server);
    registerBoardRemoveElementsTool(server);
  }

  // Slack capability - Slack integration tools (no-op if Slack is not configured)
  if (hasCapability("slack")) {
    registerSlackReplyTool(server);
    registerSlackReadTool(server);
    registerSlackPostTool(server);
    registerSlackStartThreadTool(server);
    registerSlackCreateChannelTool(server);
    registerSlackInviteToChannelTool(server);
    registerSlackArchiveChannelTool(server);
    registerSlackListChannelsTool(server);
    registerSlackUploadFileTool(server);
    registerSlackDownloadFileTool(server);
    registerSlackDeleteTool(server);
    registerSlackUpdateTool(server);
    // The scripts bridge builds its full-surface server once and caches it, so
    // it always registers the tool; the handler refuses while the flag is set.
    if (opts.fullSurface === true || !isSlackLeaveThreadDisabled()) {
      registerSlackLeaveThreadTool(server);
    }
  }

  // End of default-enabled capabilities
  // ----------------------------
  // Start of default-disabled capabilities

  // Prompt-templates capability - prompt template management (list/get/set/delete/preview)
  if (hasCapability("prompt-templates")) {
    registerListPromptTemplatesTool(server);
    registerGetPromptTemplateTool(server);
    registerSetPromptTemplateTool(server);
    registerDeletePromptTemplateTool(server);
    registerPreviewPromptTemplateTool(server);
  }

  // Agentmail capability - AgentMail integration (self-service inbox mapping)
  if (hasCapability("agentmail")) {
    registerRegisterAgentmailInboxTool(server);
  }

  // Kapso capability - Kapso/WhatsApp integration (native inbound provisioning + outbound)
  if (hasCapability("kapso")) {
    registerRegisterKapsoNumberTool(server);
    registerUnregisterKapsoNumberTool(server);
    registerSendWhatsappMessageTool(server);
    registerReplyWhatsappMessageTool(server);
  }

  // Chat SDK capability - Telegram/Slack/Discord/Teams through the Chat SDK channel (reply, post, DM, read, channel routes)
  if (hasCapability("chat-sdk")) {
    registerChatReplyTool(server);
    registerChatPostTool(server);
    registerChatOpenDmTool(server);
    registerChatReadThreadTool(server);
    registerRegisterChatChannelTool(server);
    registerUnregisterChatChannelTool(server);
  }

  // Swarm-x capability - external command routes mirroring the `agent-swarm x ...` CLI surface
  if (hasCapability("swarm-x")) {
    registerSwarmXTool(server);
  }

  // Messaging capability - internal swarm chat (post/read messages, channel CRUD)
  if (hasCapability("messaging")) {
    registerPostMessageTool(server);
    registerReadMessagesTool(server);

    // Channel management (CRUD on channels)
    registerListChannelsTool(server);
    registerCreateChannelTool(server);
    registerDeleteChannelTool(server);
  }

  if (toolAllowlist) applyToolAllowlist(server, toolAllowlist);
  if (opts.fullSurface !== true && opts.excludedTools?.length) {
    removeTools(server, opts.excludedTools);
  }

  return server;
}

import type { IncomingMessage, ServerResponse } from "node:http";
import { isAlias } from "@desplega/model-catalog";
import { z } from "zod";
import {
  completePrecreatedAgent,
  computeContentHash,
  createAgent,
  deleteSwarmConfigByKey,
  EXTENSION_AGENT_ROLE,
  getActiveTaskCounts,
  getAgentById,
  getAgentDailyTaskCounts,
  getAgentHeader,
  getAgentWithTasks,
  getAllAgents,
  getAllAgentsWithTasks,
  getResolvedConfig,
  getSwarmConfigs,
  isAgentDeleted,
  ReservedAgentRoleError,
  resetEmptyPollCount,
  setAgentHarnessProvider,
  updateAgentActivity,
  updateAgentCredentialMissing,
  updateAgentCredentialState,
  updateAgentCredStatus,
  updateAgentMaxTasks,
  updateAgentName,
  updateAgentProfile,
  updateAgentProvider,
  updateAgentStatus,
  upsertSwarmConfig,
} from "../be/db";
import {
  getModelProfileByName,
  MODEL_PROFILE_CONFIG_KEY,
  modelProfileRefError,
} from "../be/db/model-profiles";
import { createEvent } from "../be/events";
import { setAgentHarnessCliVersion } from "../be/harness-model-support";
import { checkProfileForAgent, formatProfileCheckFailures } from "../be/model-profile-check";
import {
  sanitizeModelTierOverrides,
  setAgentModelTierOverrides,
} from "../be/model-tier-resolution";
import { explicitModelError, harnessModelErrorFor } from "../be/model-validation";
import {
  getRuntimeInstanceById,
  listRuntimeInstancesForAgent,
  reconcileAgentMaxTasksPolicy,
  reconcileAgentStatusFromRuntimes,
  runtimeStaleThresholdMinutes,
  setRuntimeCredentialReady,
  upsertRuntimeInstance,
} from "../be/multi-runtime";
import { choosePromptCacheTtl, PROMPT_CACHE_TTL_REASONS } from "../be/prompt-cache-ttl";
import { getUserGrant } from "../be/rbac-roles";
import { getPoolForAgent, resolvePoolDelivery } from "../be/runtime-pools/db";
import { isAgentOnDemand, listOnDemandAgentIds } from "../be/runtime-pools/reachability";
import { getStorage } from "../be/storage";
import {
  getWorkerCredential,
  recordRegistrationCredential,
  registrationCredential,
} from "../be/worker-credentials";
import { ACP_TARGET_IDS } from "../providers/acp-target-catalog";
import { reasoningCapability } from "../providers/reasoning-effort";
import { isRbacEnabled } from "../rbac";
import { ALL_CAPABILITIES, getEnabledCapabilities } from "../server";
import { telemetry } from "../telemetry";
import {
  type Agent,
  AgentAcpStatusSchema,
  AgentAvatarSchema,
  type AgentCredStatus,
  AgentCredStatusSchema,
  AgentLatestModelSchema,
  AgentSchema,
  AgentSlackIconSchema,
  AgentStatusSchema,
  AgentWithTasksSchema,
  DeliveryModeSchema,
  type ProfileCheckResult,
  ProfileCheckResultSchema,
  type ProfileSyncConflict,
  type ProviderName,
  ProviderNameSchema,
  ReasoningEffortSchema,
  RuntimeInstanceSchema,
  type SwarmConfig,
  VersionableFieldSchema,
  type WorkerCredential,
  WorkerCredentialSchema,
} from "../types";
import { ensure } from "../utils/business-use";
import {
  type ClaudeTransport,
  canUseClaudeSdk,
  isClaudeBridgeEffective,
  resolveClaudeTransport,
  withClaudeRouteEnv,
} from "../utils/claude-transport";
import { MAX_PROFILE_FILE_LENGTH } from "../utils/constants";
import { HeartbeatExpiryError } from "../utils/heartbeat-expiry";
import {
  type BudgetedIdentityField,
  IDENTITY_FIELD_BUDGETS,
  IdentityFieldBudgetError,
} from "../utils/identity-field-budget";
import { isLeadChannelMonitoringEnabled } from "../utils/lead-monitor-channels";
import { isMultiRuntimeEnabled } from "../utils/multi-runtime";
import { getRequestAuth } from "../utils/request-auth-context";
import { isRuntimePoolsEnabled } from "../utils/runtime-pools-flag";
import { scrubSecrets } from "../utils/secret-scrubber";
import { authUserId, requireWorkerTokenManager } from "./request-principal";
import { route, runtimeInstanceHeader } from "./route-def";
import { readableByFor, resolveSessionActor } from "./session-access";
import { agentWithCapacity, json, jsonError, withCapacity } from "./utils";

function singleHeaderValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

// ─── Route Definitions ───────────────────────────────────────────────────────

/** Mirrors `CAPABILITIES_T` (src/server.ts) — the server's registered MCP tool-group flags. */
const CapabilitySchema = z.enum(ALL_CAPABILITIES);

const AgentCapacitySchema = z.object({
  current: z.number().int(),
  max: z.number().int(),
  available: z.number().int(),
});

/** Shape sent by `agentWithCapacity()` (src/http/utils.ts) for a plain Agent row. */
const AgentWithCapacitySchema = AgentSchema.extend({
  capacity: AgentCapacitySchema,
});

/**
 * Same as `AgentWithCapacitySchema`, plus the `tasks` array added by
 * `getAgentWithTasks`/`getAllAgentsWithTasks` when `?include=tasks` is used.
 * Reuses the canonical `AgentWithTasksSchema` (src/types.ts) rather than
 * re-declaring the `tasks` field inline.
 */
const AgentWithCapacityAndTasksSchema = AgentWithTasksSchema.extend({
  capacity: AgentCapacitySchema,
});

/** POST /api/agents response: the agent row plus the server's capability flags. */
const RegisterAgentResponseSchema = AgentSchema.extend({
  enabledCapabilities: z.array(CapabilitySchema),
  deliveryMode: DeliveryModeSchema,
  pollRequired: z.boolean().optional(),
});

/** Shape shared by the single- and bulk- credential-status endpoints. */
const AgentCredentialStatusEntrySchema = z.object({
  agentId: z.string(),
  name: z.string(),
  status: AgentStatusSchema,
  missing: z.array(z.string()),
  provider: ProviderNameSchema.nullable(),
  harnessProvider: ProviderNameSchema.nullable(),
  credStatus: AgentCredStatusSchema.nullable(),
  lastCheckedAt: z.string(),
});

const registerAgent = route({
  method: "post",
  path: "/api/agents",
  pattern: ["api", "agents"],
  summary: "Register or re-register an agent",
  tags: ["Agents"],
  body: z.object({
    name: z.string().min(1),
    isLead: z.boolean().optional(),
    description: z.string().optional(),
    role: z.string().max(100).optional(),
    capabilities: z.array(z.string()).optional(),
    maxTasks: z.number().int().optional(),
    provider: ProviderNameSchema.optional(),
    /**
     * Phase 1.5 (cloud-personalization): worker-pushed canonical harness
     * provider. Persists to `agents.harness_provider`. Validated against
     * the canonical list — unknown values reject the request with 400.
     */
    harness_provider: ProviderNameSchema.optional(),
    /**
     * Per-process runtime identity; `X-Agent-ID` remains the logical agent.
     * Ignored when MULTI_RUNTIME_ENABLED is off, required when it is on —
     * schema-optional so older workers still parse, with the handler
     * enforcing the mode-dependent requirement.
     */
    runtimeInstanceId: z.string().min(1).optional(),
    /**
     * The worker's parsed MODEL_TIER_* env overrides, {provider: {tier: model}}.
     * Values only. Stored on the agent row for claim-time resolution; `{}`
     * clears, omitted leaves the stored value unchanged.
     */
    modelTierOverrides: z.record(z.string(), z.record(z.string(), z.string())).optional(),
    /** The worker's harness CLI version (`claude --version` / `codex --version`). */
    harnessCliVersion: z.string().max(64).optional(),
  }),
  responses: {
    200: {
      description:
        "Agent re-registered (already existed). Response includes `enabledCapabilities` — the server's capability flags (registered MCP tool groups), not the agent's declared skill tags.",
      schema: RegisterAgentResponseSchema,
    },
    201: {
      description: "Agent created. Response includes `enabledCapabilities` (see 200).",
      schema: RegisterAgentResponseSchema,
    },
    400: { description: "Validation error" },
    410: {
      description: "An operator deleted this agent id (`agent_deleted`); the worker must stop",
    },
  },
  rbac: { ungated: "worker self-registration at boot; no user flow calls it" },
});

const setAgentHarnessProviderRoute = route({
  method: "patch",
  path: "/api/agents/{id}/harness-provider",
  pattern: ["api", "agents", null, "harness-provider"],
  summary: "Re-assign an agent's harness_provider (live)",
  description:
    "Updates `agents.harness_provider` and upserts `swarm_config` (scope=agent, key=HARNESS_PROVIDER) so the worker's poll-loop reconciliation picks up the new provider within ~10s. No restart required. The swarm_config row is what actually drives the worker; the column mirrors the latest set value for dashboards.",
  tags: ["Agents"],
  params: z.object({ id: z.string() }),
  body: z.object({
    harness_provider: ProviderNameSchema,
  }),
  responses: {
    200: { description: "Updated agent row", schema: AgentWithCapacitySchema },
    400: { description: "Validation error (unknown provider)" },
    404: { description: "Agent not found" },
  },
  rbac: { permission: "config.write.any" },
});

const LocalHarnessProviderSchema = z.enum([
  "claude",
  "codex",
  "pi",
  "opencode",
  "acp",
  "dsh",
  "amp",
  "cursor",
  "grok",
  "fx",
  "antigravity",
  "vibe",
]);
const AcpRuntimeConfigSchema = z
  .object({
    target: z.enum(ACP_TARGET_IDS),
    command: z.string().trim().min(1).nullable().optional(),
    args: z.array(z.string()).optional(),
    envKeys: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).optional(),
    modelEnvKey: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
      .nullable()
      .optional(),
    options: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.target === "custom" && !value.command) {
      ctx.addIssue({
        code: "custom",
        path: ["command"],
        message: "Custom ACP targets require a command",
      });
    }
  });

const ClaudeTransportSchema = z.enum(["cli", "sdk"]);

const ClaudeRuntimeConfigSchema = z.object({
  transport: ClaudeTransportSchema.nullable().optional(),
});

const ClaudeRuntimeMetadataSchema = z.object({
  transport: ClaudeTransportSchema.nullable(),
  effectiveTransport: ClaudeTransportSchema,
  inheritedTransport: ClaudeTransportSchema,
  bridgeEffective: z.boolean(),
});

const getAgentRuntimeRoute = route({
  method: "get",
  path: "/api/agents/{id}/runtime",
  pattern: ["api", "agents", null, "runtime"],
  summary: "Get an agent's runtime configuration",
  description:
    "Returns the agent's explicit Claude transport override, the effective transport after config precedence, and whether Claude Bridge is effective. Values never include credentials.",
  tags: ["Agents"],
  params: z.object({ id: z.string() }),
  query: z.object({ repoId: z.string().optional() }),
  responses: {
    200: {
      description: "Agent runtime configuration",
      schema: z.object({ claude: ClaudeRuntimeMetadataSchema }),
    },
    404: { description: "Agent not found" },
  },
});

const updateAgentRuntimeRoute = route({
  method: "patch",
  path: "/api/agents/{id}/runtime",
  pattern: ["api", "agents", null, "runtime"],
  summary: "Update an agent's runtime harness and default model",
  description:
    "Updates `agents.harness_provider` and agent-scoped runtime config. The settings apply to future provider sessions. For `model`, `reasoning_effort`, and `claude.transport`: omit the field to leave it unchanged, send `null` to clear the corresponding override, or send a value to set it. A `model` the model catalog does not list is a 400 unless `allow_custom_model` is true. A `latest:` alias is not accepted here (aliases resolve for a task's model and for `MODEL_TIER_*` values); `reasoning_effort` must be one the harness and model support. `profile` sets the agent's default model profile (same tri-state): it must exist, run on `harness_provider` and pass the profile check (`GET /api/agents/{id}/profile-check`) against it, and it cannot be sent with `model`. A failing check is a 400 `{ error, check }`; a passing one returns the result as `profileCheck`. Sending `model`, or changing the model or effort override by any path, clears the default profile.",
  tags: ["Agents"],
  params: z.object({ id: z.string() }),
  query: z.object({ repoId: z.string().optional() }),
  body: z.object({
    harness_provider: LocalHarnessProviderSchema,
    model: z.string().trim().min(1).nullable().optional(),
    allow_custom_model: z.boolean().optional().default(false),
    reasoning_effort: ReasoningEffortSchema.nullable().optional(),
    profile: z.string().trim().min(1).nullable().optional(),
    acp: AcpRuntimeConfigSchema.optional(),
    claude: ClaudeRuntimeConfigSchema.optional(),
  }),
  responses: {
    200: {
      description:
        "Updated agent row. `profileCheck` is set when the body set `profile`, so warnings show.",
      schema: AgentWithCapacitySchema.extend({ profileCheck: ProfileCheckResultSchema.optional() }),
    },
    400: { description: "Validation error, or `{ error, check }` when the profile check fails" },
    404: { description: "Agent not found" },
  },
  rbac: { permission: "config.write.any" },
});

class ClaudeTransportConflictError extends Error {}

/**
 * The transport the agent's worker will use. `configured` is the
 * `CLAUDE_TRANSPORT` row that applies, `rowEnv` the agent's config rows as env.
 * Without a row the worker's own report decides, because the API cannot see the
 * worker's container env. Rows that rule the SDK out win over an older report.
 * A worker report that lacks the transport comes from a release whose default is
 * `cli`. `satisfiedBy` tells it from the row the API fills with the latest model
 * alone when the worker's credential check is off.
 */
function claudeTransportFor(
  configured: string | undefined,
  rowEnv: Record<string, string | undefined>,
  credStatus: AgentCredStatus | null | undefined,
): ClaudeTransport {
  if (configured?.trim()) return resolveClaudeTransport({ CLAUDE_TRANSPORT: configured });
  if (!canUseClaudeSdk(rowEnv, {})) return "cli";
  if (credStatus?.claudeTransport) return credStatus.claudeTransport;
  if (credStatus?.satisfiedBy) return "cli";
  return resolveClaudeTransport({ ...rowEnv, CLAUDE_TRANSPORT: undefined });
}

async function getClaudeRuntimeMetadata(
  agentId: string,
  repoId?: string,
): Promise<{
  transport: ClaudeTransport | null;
  effectiveTransport: ClaudeTransport;
  inheritedTransport: ClaudeTransport;
  bridgeEffective: boolean;
}> {
  const resolvedConfigs = await getResolvedConfig(agentId, repoId);
  const inheritedConfigs = await getResolvedConfig(undefined, repoId);
  const agentTransportRows = await getSwarmConfigs({
    scope: "agent",
    scopeId: agentId,
    key: "CLAUDE_TRANSPORT",
  });
  const resolvedEnv = Object.fromEntries(
    resolvedConfigs.map((config) => [config.key, config.value]),
  );
  const inheritedEnv = Object.fromEntries(
    inheritedConfigs.map((config) => [config.key, config.value]),
  );
  const rowEnv = withClaudeRouteEnv(resolvedEnv);
  const credStatus = (await getAgentById(agentId))?.credStatus;
  const rawTransport = agentTransportRows[0]?.value;
  const transport = rawTransport === "cli" || rawTransport === "sdk" ? rawTransport : null;
  return {
    transport,
    effectiveTransport: claudeTransportFor(resolvedEnv.CLAUDE_TRANSPORT, rowEnv, credStatus),
    inheritedTransport: claudeTransportFor(inheritedEnv.CLAUDE_TRANSPORT, rowEnv, credStatus),
    bridgeEffective: isClaudeBridgeEffective(rowEnv),
  };
}

/**
 * Effective `CLAUDE_TRANSPORT` for a batch of agents, using the same
 * global → agent precedence as `getClaudeRuntimeMetadata` (minus repo scope,
 * which a list has no context for). Two queries total, not two per agent.
 * They read every row, since the bridge, binary and route keys decide an unset
 * transport. Non-Claude agents and unreadable values yield `undefined` so the
 * list never fails on one bad config row.
 */
async function resolveListClaudeTransports(
  agents: ReadonlyArray<Pick<Agent, "id" | "harnessProvider" | "credStatus">>,
): Promise<Map<string, ClaudeTransport>> {
  const result = new Map<string, ClaudeTransport>();
  if (!agents.some((agent) => agent.harnessProvider === "claude")) return result;
  let rows: SwarmConfig[];
  try {
    rows = (
      await Promise.all([getSwarmConfigs({ scope: "global" }), getSwarmConfigs({ scope: "agent" })])
    ).flat();
  } catch (err) {
    // A row that does not decrypt: the list still answers, without transports.
    console.warn(scrubSecrets(`[agents] Could not read Claude transports: ${err}`));
    return result;
  }
  const envByScope = new Map<string | null, Record<string, string>>();
  for (const row of rows) {
    const env = envByScope.get(row.scopeId) ?? {};
    env[row.key] = row.value;
    envByScope.set(row.scopeId, env);
  }
  for (const agent of agents) {
    if (agent.harnessProvider !== "claude") continue;
    try {
      const env = { ...envByScope.get(null), ...envByScope.get(agent.id) };
      result.set(
        agent.id,
        claudeTransportFor(env.CLAUDE_TRANSPORT, withClaudeRouteEnv(env), agent.credStatus),
      );
    } catch {
      // Invalid stored value: leave the field absent rather than 500 the list.
    }
  }
  return result;
}

/** List/detail rows carry the effective Claude transport so the dashboard can flag SDK agents. */
const AgentListItemSchema = AgentWithCapacityAndTasksSchema.extend({
  claudeTransport: ClaudeTransportSchema.optional(),
  /** Offline, but its runtime pool starts a runtime when a task is sent (`isAgentOnDemand`). */
  onDemand: z.boolean().optional(),
  workerCredential: WorkerCredentialSchema.optional().describe(
    "Credential the agent's worker registered with. Only with `include=credential`.",
  ),
});

/** `include` of the list and detail routes. */
const AgentIncludeSchema = z
  .enum(["tasks", "credential"])
  .optional()
  .describe(
    "`tasks` adds the agent's tasks. `credential` adds `workerCredential`; only the operator or a user with `agent.token.manage` may ask for it.",
  );

const CREDENTIAL_DENIED = {
  description: "`include=credential` without the operator key or `agent.token.manage`",
};

/** The list/detail extras, when set: Claude transport, on-demand flag, worker credential. */
function withListExtras<T extends Agent>(
  agent: T,
  claudeTransport: ClaudeTransport | undefined,
  onDemand: boolean,
  workerCredential: WorkerCredential | undefined,
): T & {
  claudeTransport?: ClaudeTransport;
  onDemand?: true;
  workerCredential?: WorkerCredential;
} {
  return {
    ...agent,
    ...(claudeTransport ? { claudeTransport } : {}),
    ...(onDemand ? { onDemand: true as const } : {}),
    ...(workerCredential ? { workerCredential } : {}),
  };
}

/**
 * The agents whose name, role or id contains `q` (case-insensitive), at most
 * `limit` of them. A swarm has tens of agents, so filtering loaded rows is cheap.
 */
function searchAgents<T extends { id: string; name: string; role?: string | null }>(
  agents: T[],
  q: string | undefined,
  limit: number | undefined,
): T[] {
  const needle = q?.toLowerCase();
  const matching = needle
    ? agents.filter((agent) =>
        [agent.name, agent.role ?? "", agent.id].some((field) =>
          field.toLowerCase().includes(needle),
        ),
      )
    : agents;
  return limit === undefined ? matching : matching.slice(0, limit);
}

const listAgents = route({
  method: "get",
  path: "/api/agents",
  pattern: ["api", "agents"],
  summary: "List all agents",
  description:
    "Returns agents WITHOUT the six identity-markdown blobs (`claudeMd`/`soulMd`/`identityMd`/`toolsMd`/`heartbeatMd`/`setupScript`) by default — they bloat the list by ~16 KB/agent and the overview never renders them. Pass `fields=full` to restore them, or fetch a single agent via `GET /api/agents/{id}`. Extension identities (`ext:<name>`, role `extension`) are never listed; they are API principals, not workers.",
  tags: ["Agents"],
  query: z.object({
    include: AgentIncludeSchema,
    /** Matches the name, role or id anywhere, case-insensitive. */
    q: z.string().trim().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
    /** `full` restores the legacy shape (includes identity markdown); default is slim. */
    fields: z.enum(["full", "slim"]).optional(),
  }),
  responses: {
    200: {
      description: "Agent list with capacity info",
      schema: z.object({ agents: z.array(AgentListItemSchema) }),
    },
    403: CREDENTIAL_DENIED,
  },
});

const updateAgentNameRoute = route({
  method: "put",
  path: "/api/agents/{id}/name",
  pattern: ["api", "agents", null, "name"],
  summary: "Update agent name",
  tags: ["Agents"],
  params: z.object({ id: z.string() }),
  body: z.object({ name: z.string().min(1) }),
  responses: {
    200: { description: "Agent updated", schema: AgentWithCapacitySchema },
    404: { description: "Agent not found" },
    409: { description: "Name conflict" },
  },
  rbac: { permission: "agent.profile.update.any" },
});

const getAgentSetupScript = route({
  method: "get",
  path: "/api/agents/{id}/setup-script",
  pattern: ["api", "agents", null, "setup-script"],
  summary: "Fetch agent + global setup scripts for Docker entrypoint",
  tags: ["Agents"],
  params: z.object({ id: z.string() }),
  responses: {
    200: {
      description: "Setup scripts",
      schema: z.object({
        setupScript: z.string().nullable(),
        globalSetupScript: z.string().nullable(),
      }),
    },
    404: { description: "Agent not found" },
  },
});

const getAgentPromptCacheTtl = route({
  method: "get",
  path: "/api/agents/{id}/prompt-cache-ttl",
  pattern: ["api", "agents", null, "prompt-cache-ttl"],
  summary: "Prompt cache TTL for a Claude session of this agent that starts now",
  tags: ["Agents"],
  params: z.object({ id: z.string() }),
  query: z.object({
    taskId: z.string().optional().describe("Task of the starting session; its own row is ignored"),
  }),
  responses: {
    200: {
      description:
        "ttl is null when CLAUDE_PROMPT_CACHE_TTL_DYNAMIC is off for the agent or an explicit TTL row exists",
      schema: z.object({
        ttl: z.enum(["5m", "1h"]).nullable(),
        reason: z.enum(PROMPT_CACHE_TTL_REASONS),
      }),
    },
    404: { description: "Agent not found" },
  },
  rbac: { ungated: "worker runner reads the cache TTL for its own new session; no user flow" },
});

/** Operator view of a runtime instance: internal `metadata` omitted, server-derived `isLive` added. */
const AgentRuntimeInstanceSchema = RuntimeInstanceSchema.omit({ metadata: true }).extend({
  isLive: z.boolean(),
});

const listAgentRuntimeInstances = route({
  method: "get",
  path: "/api/agents/{id}/runtime-instances",
  pattern: ["api", "agents", null, "runtime-instances"],
  summary: "List runtime instances serving an agent",
  description:
    "Read-only view of the worker processes currently registered for a logical agent. Rows exist only for multi-runtime registrations (MULTI_RUNTIME_ENABLED), so the list is empty when the flag is disabled. `isLive` combines `status` with `lastSeenAt` freshness against the server's staleness cutoff (`staleThresholdMinutes`); `reportedSlots` is each process's self-reported capacity, distinct from the agent's logical `maxTasks` policy.",
  tags: ["Agents"],
  params: z.object({ id: z.string() }),
  responses: {
    200: {
      description: "Runtime instances for the agent (empty when none are registered)",
      schema: z.object({
        runtimeInstances: z.array(AgentRuntimeInstanceSchema),
        staleThresholdMinutes: z.number().int(),
      }),
    },
    404: { description: "Agent not found" },
  },
});

const getAgentTaskActivity = route({
  method: "get",
  path: "/api/agents/{id}/task-activity",
  pattern: ["api", "agents", null, "task-activity"],
  summary: "Daily task counts for an agent",
  description:
    "Number of tasks created for the agent per UTC day over the last `days` days (default 365, max 730), oldest first. Days with no tasks are omitted. Backs the activity heatmap on the agent page.",
  tags: ["Agents"],
  params: z.object({ id: z.string() }),
  query: z.object({ days: z.coerce.number().int().min(1).max(730).optional() }),
  responses: {
    200: {
      description: "Daily task counts",
      schema: z.object({
        days: z.array(z.object({ date: z.string(), count: z.number().int() })),
      }),
    },
    404: { description: "Agent not found" },
  },
});

const ContentHashSchema = z.string().regex(/^[0-9a-f]{64}$/, "sha256 hex");

const ProfileSyncRejectionSchema = z.object({
  field: z.enum(["soulMd", "identityMd", "claudeMd", "toolsMd"]),
  diskSize: z.number().int(),
  dbSize: z.number().int(),
  budget: z.number().int(),
  delta: z.number().int(),
  reason: z.string(),
});

const updateAgentProfileRoute = route({
  method: "put",
  path: "/api/agents/{id}/profile",
  pattern: ["api", "agents", null, "profile"],
  summary: "Update agent profile (role, description, capabilities, etc.)",
  tags: ["Agents"],
  params: z.object({ id: z.string() }),
  body: z.object({
    role: z.string().max(100).optional(),
    description: z.string().optional(),
    capabilities: z.array(z.string()).optional(),
    claudeMd: z.string().optional(),
    soulMd: z.string().optional(),
    identityMd: z.string().optional(),
    setupScript: z.string().max(MAX_PROFILE_FILE_LENGTH).optional(),
    toolsMd: z.string().optional(),
    heartbeatMd: z.string().max(MAX_PROFILE_FILE_LENGTH).optional(),
    /** `null` resets to the deterministic fallback; omit the key to leave untouched. */
    avatar: AgentAvatarSchema.nullable().optional(),
    // z.lazy keeps `| null` in the OpenAPI body: a named schema's $ref drops it.
    slackIcon: z
      .lazy(() => AgentSlackIconSchema)
      .nullable()
      .optional(),
    changeSource: z.string().optional(),
    changedByAgentId: z.string().optional(),
    changeReason: z.string().optional(),
    /**
     * Compare-and-set token per field: the sha256 (hex) of the content the edit
     * was based on. A field whose current value hashes differently is dropped
     * (the DB moved since), without failing the rest of the update.
     */
    expectedHashes: z.partialRecord(VersionableFieldSchema, ContentHashSchema).optional(),
  }),
  responses: {
    200: { description: "Profile updated", schema: AgentWithCapacitySchema },
    400: {
      description: "Validation or identity-field budget error",
      schema: z.object({
        error: z.string(),
        profileSyncRejection: ProfileSyncRejectionSchema.optional(),
      }),
    },
    403: { description: "A person without 'agent.setup-script.write' changed the setup script" },
    404: { description: "Agent not found, or changedByAgentId names no agent" },
  },
  rbac: { permission: "agent.profile.update.any" },
});

const updateAgentActivityRoute = route({
  method: "put",
  path: "/api/agents/{id}/activity",
  pattern: ["api", "agents", null, "activity"],
  summary: "Update agent last activity timestamp",
  tags: ["Agents"],
  params: z.object({ id: z.string() }),
  responses: {
    204: { description: "Activity updated" },
  },
  rbac: { ungated: "worker telemetry ingest; no user flow writes it" },
});

const getAgent = route({
  method: "get",
  path: "/api/agents/{id}",
  pattern: ["api", "agents", null],
  summary: "Get a single agent",
  tags: ["Agents"],
  params: z.object({ id: z.string() }),
  query: z.object({
    include: AgentIncludeSchema,
  }),
  responses: {
    200: { description: "Agent with capacity info", schema: AgentListItemSchema },
    403: CREDENTIAL_DENIED,
    404: { description: "Agent not found" },
  },
});

// ─── Credential-status (Phase 3 + 4 of the credential safe-loop plan) ───────

const credentialStatusBody = z.object({
  ready: z.boolean().optional(),
  /** Env-var names (or absolute file paths) the worker is blocked on. Empty/null when ready. */
  missing: z.array(z.string()).optional().nullable(),
  /**
   * Migration 055: full credential snapshot (presence + live test). Optional
   * for backward compat — older workers may only POST `{ready, missing}`.
   * When present, written to `agents.cred_status` as JSON; the dashboard
   * reads the row instead of running its own check.
   */
  cred_status: AgentCredStatusSchema.optional().nullable(),
  /**
   * Worker-reported latest model telemetry. Optional and merge-only: when sent
   * without `cred_status`, the API preserves existing readiness/live-test data.
   */
  latest_model: AgentLatestModelSchema.optional(),
  /** ACP session options discovered after session/new. Merge-only. */
  acp: AgentAcpStatusSchema.optional(),
});

const updateAgentCredentialStatusRoute = route({
  method: "put",
  path: "/api/agents/{id}/credential-status",
  pattern: ["api", "agents", null, "credential-status"],
  summary: "Worker self-report of credential readiness (Phase 3 boot loop)",
  tags: ["Agents"],
  params: z.object({ id: z.string() }),
  headers: runtimeInstanceHeader("report credential readiness"),
  body: credentialStatusBody,
  responses: {
    200: {
      description: "State updated; returns the agent row.",
      schema: AgentWithCapacitySchema,
    },
    400: { description: "Missing X-Runtime-Instance-ID in multi-runtime mode" },
    404: { description: "Agent not found" },
  },
  rbac: { ungated: "worker telemetry ingest; no user flow writes it" },
});

const getAgentCredentialStatusRoute = route({
  method: "get",
  path: "/api/agents/{id}/credential-status",
  pattern: ["api", "agents", null, "credential-status"],
  summary: "Single-agent credential-status snapshot for the dashboard",
  tags: ["Agents"],
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Credential status payload", schema: AgentCredentialStatusEntrySchema },
    404: { description: "Agent not found" },
  },
});

const getAgentProfileCheckRoute = route({
  method: "get",
  path: "/api/agents/{id}/profile-check",
  pattern: ["api", "agents", null, "profile-check"],
  summary: "Check whether an agent can run a model profile",
  description:
    "Read-only. Judges the profile's harness, model, the agent's credential report and the profile's credential allowlist. Each row is pass, warn, fail or unverified; `ok` is false only when a row fails. Never returns a secret value.",
  tags: ["Agents"],
  params: z.object({ id: z.string() }),
  query: z.object({ profile: z.string().trim().min(1) }),
  responses: {
    200: { description: "The check result", schema: ProfileCheckResultSchema },
    404: { description: "Agent or profile not found" },
  },
});

const listCredentialStatusRoute = route({
  method: "get",
  path: "/api/agents/credential-status",
  pattern: ["api", "agents", "credential-status"],
  summary: "Bulk credential-status across all agents (powers the dashboard)",
  tags: ["Agents"],
  query: z.object({
    status: z.enum(["idle", "busy", "offline", "waiting_for_credentials"]).optional(),
  }),
  responses: {
    200: {
      description: "List of {agentId, status, missing[], lastCheckedAt}",
      schema: z.object({ agents: z.array(AgentCredentialStatusEntrySchema) }),
    },
  },
});

// ─── Handlers ────────────────────────────────────────────────────────────────

export async function handleAgentRegister(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  myAgentId: string | undefined,
): Promise<boolean> {
  if (registerAgent.match(req.method, pathSegments)) {
    const parsed = await registerAgent.parse(req, res, pathSegments, new URLSearchParams());
    if (!parsed) return true;

    // Extension identities are created only by the extension lifecycle.
    if (parsed.body.role === EXTENSION_AGENT_ROLE) {
      jsonError(res, `Role "${EXTENSION_AGENT_ROLE}" is reserved for extension identities.`, 400);
      return true;
    }

    const agentId = myAgentId || crypto.randomUUID();
    const auth = getRequestAuth(req);
    if (auth?.kind === "agent") {
      parsed.body = {
        ...parsed.body,
        isLead: (await getAgentHeader(auth.agentId))?.isLead ?? false,
      };
      if (auth.runtimeId && parsed.body.runtimeInstanceId !== auth.runtimeId) {
        jsonError(res, "runtimeInstanceId does not match token", 403);
        return true;
      }
    }
    // From the request's own auth, never the body, so an older worker reports correctly too.
    const credential = await registrationCredential(auth);
    // Read once so one mode applies consistently even if a config reload
    // flips the flag mid-request.
    const multiRuntime = isMultiRuntimeEnabled();

    if (multiRuntime && parsed.body.runtimeInstanceId) {
      // Runtime ownership is permanent: a runtime id already serving another
      // agent must not be moved. `upsertRuntimeInstance` enforces this in SQL
      // too; rejecting here keeps the failure legible and pre-mutation.
      const existingRuntime = await getRuntimeInstanceById(parsed.body.runtimeInstanceId);
      if (existingRuntime && existingRuntime.agentId !== agentId) {
        jsonError(res, "runtimeInstanceId is already registered to another agent", 400);
        return true;
      }
    } else if (multiRuntime) {
      // Enforced here rather than in the schema so the field stays optional
      // for workers running against a server with the flag off.
      jsonError(res, "runtimeInstanceId is required when multi-runtime mode is enabled", 400);
      return true;
    }

    const result = await getStorage().transaction(async () => {
      const existingAgent = await getAgentById(agentId);
      if (existingAgent) {
        if (existingAgent.status === "offline") {
          await updateAgentStatus(existingAgent.id, "idle");
        }
        // Created with its worker token, and no worker connected yet.
        const firstRegistration =
          credential === "worker_token" &&
          !existingAgent.provider &&
          (await getWorkerCredential(existingAgent.id)).registeredAt === null;
        if (firstRegistration) await completePrecreatedAgent(existingAgent, parsed.body);
        if (multiRuntime) {
          // body.maxTasks is this runtime's own capacity, recorded below; it
          // must not redefine the logical policy, or two runtimes serving one
          // agent would race to overwrite it.
          await reconcileAgentMaxTasksPolicy(existingAgent.id);
        } else if (
          parsed.body.maxTasks !== undefined &&
          parsed.body.maxTasks !== existingAgent.maxTasks
        ) {
          await updateAgentMaxTasks(existingAgent.id, parsed.body.maxTasks);
        }
        if (parsed.body.provider && parsed.body.provider !== existingAgent.provider) {
          await updateAgentProvider(existingAgent.id, parsed.body.provider);
        }
        // Phase 1.5: worker-pushed harness_provider always wins on
        // re-registration. Env-driven, by design (per-agent live override
        // belongs to DES-359). NULL => leave existing column untouched
        // so PATCH /harness-provider doesn't get clobbered by re-register
        // payloads from older workers.
        if (
          parsed.body.harness_provider &&
          parsed.body.harness_provider !== existingAgent.harnessProvider
        ) {
          await setAgentHarnessProvider(existingAgent.id, parsed.body.harness_provider);
          // The agent-scope MODEL_OVERRIDE may still name the old harness family. The worker
          // falls back to its adapter default at spawn; the row stays for a human to fix.
          const harness = parsed.body.harness_provider;
          const override = (
            await getSwarmConfigs({ scope: "agent", scopeId: agentId, key: "MODEL_OVERRIDE" })
          )[0]?.value;
          if (override && (await harnessModelErrorFor(override, harness))) {
            getStorage().afterCommit(() => {
              console.warn(
                `[agents] MODEL_OVERRIDE ${override} of agent ${agentId} does not run on its new ${harness} harness (was ${existingAgent.harnessProvider ?? "unset"}); update or clear it`,
              );
            });
          }
        }
        await resetEmptyPollCount(existingAgent.id);
        if (multiRuntime && parsed.body.runtimeInstanceId) {
          await upsertRuntimeInstance({
            id: parsed.body.runtimeInstanceId,
            agentId: existingAgent.id,
            reportedSlots: parsed.body.maxTasks ?? 1,
            metadata: credential && { credential },
          });
          // A new live runtime can lift the agent out of waiting without
          // forcing idle over work another runtime is already doing.
          await reconcileAgentStatusFromRuntimes(existingAgent.id);
        }
        return { agent: await getAgentById(agentId), created: firstRegistration };
      }

      // A deleted id is not re-created by a restarted worker; restore brings it back.
      // Checked in this transaction so an operator delete cannot commit after the check.
      if (await isAgentDeleted(agentId)) return null;

      const agent = await createAgent({
        id: agentId,
        name: parsed.body.name,
        isLead: parsed.body.isLead ?? false,
        status: "idle",
        description: parsed.body.description,
        role: parsed.body.role,
        capabilities: parsed.body.capabilities ?? [],
        // The first registration establishes the logical policy — including
        // role defaults such as a lead's two concurrent tasks. Later
        // registrations cannot change it; reconcile below only seeds.
        maxTasks: parsed.body.maxTasks ?? 1,
        provider: parsed.body.provider,
        harnessProvider: parsed.body.harness_provider ?? null,
      });

      if (multiRuntime) {
        // Re-fetch below: this may adopt a policy row an operator wrote
        // before the agent existed.
        await reconcileAgentMaxTasksPolicy(agent.id);
        if (parsed.body.runtimeInstanceId) {
          await upsertRuntimeInstance({
            id: parsed.body.runtimeInstanceId,
            agentId: agent.id,
            reportedSlots: parsed.body.maxTasks ?? 1,
            metadata: credential && { credential },
          });
          await reconcileAgentStatusFromRuntimes(agent.id);
        }
        return { agent: await getAgentById(agent.id), created: true };
      }

      return { agent, created: true };
    });
    if (!result) {
      jsonError(res, "agent_deleted", 410);
      return true;
    }

    if (credential) await recordRegistrationCredential(agentId, credential);

    if (parsed.body.harnessCliVersion !== undefined) {
      await setAgentHarnessCliVersion(agentId, parsed.body.harnessCliVersion.trim() || null);
    }

    if (parsed.body.modelTierOverrides) {
      await setAgentModelTierOverrides(
        agentId,
        sanitizeModelTierOverrides(parsed.body.modelTierOverrides),
      );
    }

    telemetry.agent("registered", {
      role: parsed.body.role,
      capabilities: parsed.body.capabilities ?? [],
      isReconnect: !result.created,
    });

    if (result.created) {
      ensure({
        id: "registered",
        flow: "agent",
        runId: agentId,
        data: {
          agentId,
          name: parsed.body.name,
          isLead: parsed.body.isLead ?? false,
        },
      });
    } else {
      ensure({
        id: "reconnected",
        flow: "agent",
        runId: agentId,
        depIds: ["registered"],
        data: {
          agentId,
          name: parsed.body.name,
        },
        validator: (_data, ctx) => {
          // Validates that registered happened before reconnected
          return ctx.deps.length > 0;
        },
        // biome-ignore lint/correctness/noEmptyPattern: data unused, ctx needed
        filter: ({}, ctx) => ctx.deps.length > 0,
        conditions: [{ timeout_ms: 86_400_000 }], // 1 day: agents may be offline for extended periods
      });
    }

    // `enabledCapabilities` = the server's capability flags (which MCP tool
    // groups are registered), NOT the agent's declared skill tags. Workers use
    // it to drop prompt sections that instruct unregistered tools.
    // Non-null assertion: `result.agent` is only `| null` in the TS union
    // because the re-registration branch re-fetches by id inside the same
    // transaction right after confirming the row exists — it cannot actually
    // be null here. (Same value as before; this only affects the compile-time
    // type used to check the response schema.)
    const pollRequired = result.agent!.isLead && isLeadChannelMonitoringEnabled();
    registerAgent.respond(res, result.created ? 201 : 200, {
      ...result.agent!,
      enabledCapabilities: getEnabledCapabilities(),
      pollRequired,
      deliveryMode:
        !pollRequired && isRuntimePoolsEnabled()
          ? resolvePoolDelivery((await getPoolForAgent(agentId)) ?? { delivery: null })
          : "poll",
    });
    return true;
  }

  return false;
}

export async function handleAgentsRest(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  myAgentId: string | undefined,
): Promise<boolean> {
  if (listAgents.match(req.method, pathSegments)) {
    const parsed = await listAgents.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const includeTasks = parsed.query.include === "tasks";
    const includeCredential = parsed.query.include === "credential";
    if (includeCredential && !(await requireWorkerTokenManager(req, res, { kind: "none" }))) {
      return true;
    }
    // List responses default to slim (no identity markdown); `?fields=full` restores it.
    const slim = parsed.query.fields !== "full";
    const allAgents = includeTasks
      ? await getAllAgentsWithTasks({
          slim,
          readableBy: readableByFor(await resolveSessionActor(req, myAgentId)),
        })
      : await getAllAgents({ slim });
    // Filtered before the per-agent capacity lookups.
    const agents = searchAgents(allAgents, parsed.query.q, parsed.query.limit);
    // One read each for capacity, transports and on-demand flags, not one per agent.
    // Credentials are read per agent: only `worker-token status` asks for them.
    const [activeCounts, transports, onDemand, credentials] = await Promise.all([
      getActiveTaskCounts(agents.map((agent) => agent.id)),
      resolveListClaudeTransports(agents),
      listOnDemandAgentIds(agents),
      includeCredential ? Promise.all(agents.map((agent) => getWorkerCredential(agent.id))) : [],
    ]);
    listAgents.respond(res, 200, {
      agents: agents.map((agent, i) =>
        withListExtras(
          withCapacity(agent, activeCounts.get(agent.id) ?? 0),
          transports.get(agent.id),
          onDemand.has(agent.id),
          credentials[i],
        ),
      ),
    });
    return true;
  }

  if (updateAgentNameRoute.match(req.method, pathSegments)) {
    const parsed = await updateAgentNameRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    try {
      const agent = await updateAgentName(parsed.params.id, parsed.body.name.trim());
      if (!agent) {
        jsonError(res, "Agent not found", 404);
        return true;
      }
      updateAgentNameRoute.respond(res, 200, await agentWithCapacity(agent));
    } catch (error) {
      jsonError(res, (error as Error).message, 409);
    }
    return true;
  }

  if (getAgentSetupScript.match(req.method, pathSegments)) {
    const parsed = await getAgentSetupScript.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const agent = await getAgentById(parsed.params.id);
    if (!agent) {
      jsonError(res, "Agent not found", 404);
      return true;
    }
    const globalConfigs = await getSwarmConfigs({ scope: "global", key: "SETUP_SCRIPT" });
    const globalSetupScript = globalConfigs[0]?.value ?? null;
    getAgentSetupScript.respond(res, 200, {
      setupScript: agent.setupScript ?? null,
      globalSetupScript,
    });
    return true;
  }

  if (getAgentPromptCacheTtl.match(req.method, pathSegments)) {
    const parsed = await getAgentPromptCacheTtl.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const agent = await getAgentById(parsed.params.id);
    if (!agent) {
      jsonError(res, "Agent not found", 404);
      return true;
    }
    getAgentPromptCacheTtl.respond(
      res,
      200,
      await choosePromptCacheTtl(agent, parsed.query.taskId),
    );
    return true;
  }

  if (listAgentRuntimeInstances.match(req.method, pathSegments)) {
    const parsed = await listAgentRuntimeInstances.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await getAgentHeader(parsed.params.id))) {
      jsonError(res, "Agent not found", 404);
      return true;
    }
    listAgentRuntimeInstances.respond(res, 200, {
      runtimeInstances: (await listRuntimeInstancesForAgent(parsed.params.id)).map(
        ({ metadata: _metadata, ...instance }) => instance,
      ),
      staleThresholdMinutes: runtimeStaleThresholdMinutes(),
    });
    return true;
  }

  if (getAgentTaskActivity.match(req.method, pathSegments)) {
    const parsed = await getAgentTaskActivity.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await getAgentHeader(parsed.params.id))) {
      jsonError(res, "Agent not found", 404);
      return true;
    }
    getAgentTaskActivity.respond(res, 200, {
      days: await getAgentDailyTaskCounts(parsed.params.id, parsed.query.days ?? 365),
    });
    return true;
  }

  if (updateAgentProfileRoute.match(req.method, pathSegments)) {
    const parsed = await updateAgentProfileRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const body = parsed.body;

    // At least one profile field must be provided
    if (
      body.role === undefined &&
      body.description === undefined &&
      body.capabilities === undefined &&
      body.claudeMd === undefined &&
      body.soulMd === undefined &&
      body.identityMd === undefined &&
      body.setupScript === undefined &&
      body.toolsMd === undefined &&
      body.heartbeatMd === undefined &&
      body.avatar === undefined &&
      body.slackIcon === undefined
    ) {
      jsonError(
        res,
        "At least one field (role, description, capabilities, claudeMd, soulMd, identityMd, setupScript, toolsMd, heartbeatMd, avatar, or slackIcon) must be provided",
        400,
      );
      return true;
    }

    // A worker runs the setup script as bash at boot, with the swarm credentials. A person
    // who may edit agent profiles may still not change it: that needs an admin-only verb.
    // An unchanged value passes, so a client that resends the whole profile keeps working,
    // but it is not written: the write must not undo an admin's edit made since the read.
    let setupScript = body.setupScript;
    const setupScriptWriter = authUserId(getRequestAuth(req));
    if (setupScript !== undefined && setupScriptWriter && isRbacEnabled()) {
      const grant = await getUserGrant(setupScriptWriter);
      if (!grant.grantsAll && !grant.verbs.has("agent.setup-script.write")) {
        const current = await getAgentById(parsed.params.id);
        if (current && (current.setupScript ?? "") !== setupScript) {
          jsonError(res, "Forbidden: writing a setup script needs 'agent.setup-script.write'", 403);
          return true;
        }
        setupScript = undefined;
      }
    }

    // context_versions.changed_by_agent_id is a foreign key: answer 404 instead of a bare 500.
    if (body.changedByAgentId && !(await getAgentHeader(body.changedByAgentId))) {
      jsonError(res, "changed_by_agent_not_found", 404);
      return true;
    }

    // Build version metadata if provided
    const validChangeSources = ["self_edit", "lead_coaching", "api", "system", "session_sync"];
    const versionMeta =
      body.changeSource || body.changedByAgentId || body.changeReason
        ? {
            changeSource: validChangeSources.includes(body.changeSource ?? "")
              ? (body.changeSource as import("../types").ChangeSource)
              : undefined,
            changedByAgentId: body.changedByAgentId ?? null,
            changeReason: body.changeReason ?? null,
          }
        : undefined;

    const conflicts: ProfileSyncConflict[] = [];
    let agent: Agent | null;
    try {
      agent = await updateAgentProfile(
        parsed.params.id,
        {
          role: body.role,
          description: body.description,
          capabilities: body.capabilities,
          claudeMd: body.claudeMd,
          soulMd: body.soulMd,
          identityMd: body.identityMd,
          setupScript,
          toolsMd: body.toolsMd,
          heartbeatMd: body.heartbeatMd,
          // Only include the key when the client sent it, so `null` (reset)
          // is distinguishable from "not provided" (leave untouched).
          ...(body.avatar !== undefined ? { avatar: body.avatar } : {}),
          ...(body.slackIcon !== undefined ? { slackIcon: body.slackIcon } : {}),
        },
        versionMeta,
        {
          expectedHashes: body.expectedHashes,
          onConflict: (conflict) => conflicts.push(conflict),
        },
      );
    } catch (error) {
      if (error instanceof HeartbeatExpiryError || error instanceof ReservedAgentRoleError) {
        jsonError(res, error.message, 400);
        return true;
      }
      if (error instanceof IdentityFieldBudgetError) {
        if (
          versionMeta?.changeSource === "self_edit" ||
          versionMeta?.changeSource === "session_sync"
        ) {
          try {
            await createEvent({
              category: "system",
              event: "system.profile_sync_rejected",
              status: "error",
              source: "api",
              agentId: parsed.params.id,
              data: {
                ...error.rejection,
                dbHash: error.dbHash,
                diskHash: error.diskHash,
                changeSource: versionMeta.changeSource,
              },
            });
          } catch (eventError) {
            const message = eventError instanceof Error ? eventError.message : String(eventError);
            console.error(
              scrubSecrets(`[profile-sync] Failed to persist budget rejection event: ${message}`),
            );
          }
        }
        updateAgentProfileRoute.respond(res, 400, {
          error: error.message,
          profileSyncRejection: error.rejection,
        });
        return true;
      }
      throw error;
    }

    if (!agent) {
      jsonError(res, "Agent not found", 404);
      return true;
    }

    // A dropped field still answers 200 (the rest of the update landed), so the
    // drop must be visible somewhere: one event per field, queryable later.
    for (const conflict of conflicts) {
      try {
        await createEvent({
          category: "system",
          event: "system.profile_sync_conflict",
          status: "skipped",
          source: "api",
          agentId: parsed.params.id,
          data: { ...conflict, changeSource: versionMeta?.changeSource ?? null },
        });
      } catch (eventError) {
        const message = eventError instanceof Error ? eventError.message : String(eventError);
        console.error(scrubSecrets(`[profile-sync] Failed to persist conflict event: ${message}`));
      }
    }

    if (versionMeta?.changeSource === "self_edit" || versionMeta?.changeSource === "session_sync") {
      try {
        for (const field of Object.keys(IDENTITY_FIELD_BUDGETS) as BudgetedIdentityField[]) {
          // A field dropped by the compare-and-set was not written: nothing reconciled.
          if (body[field] === undefined || conflicts.some((c) => c.field === field)) continue;
          await createEvent({
            category: "system",
            event: "system.profile_sync_reconciled",
            status: "ok",
            source: "api",
            agentId: parsed.params.id,
            data: {
              field,
              dbHash: computeContentHash(agent[field] ?? ""),
              changeSource: versionMeta.changeSource,
            },
          });
        }
      } catch (eventError) {
        const message = eventError instanceof Error ? eventError.message : String(eventError);
        console.error(
          scrubSecrets(`[profile-sync] Failed to persist reconciliation event: ${message}`),
        );
      }
    }

    updateAgentProfileRoute.respond(res, 200, await agentWithCapacity(agent));
    return true;
  }

  if (updateAgentActivityRoute.match(req.method, pathSegments)) {
    const parsed = await updateAgentActivityRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    await updateAgentActivity(parsed.params.id);
    res.writeHead(204);
    res.end();
    return true;
  }

  if (setAgentHarnessProviderRoute.match(req.method, pathSegments)) {
    const parsed = await setAgentHarnessProviderRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const agent = await setAgentHarnessProvider(parsed.params.id, parsed.body.harness_provider);
    if (!agent) {
      jsonError(res, "Agent not found", 404);
      return true;
    }
    // Mirror to swarm_config (scope=agent) so the worker's reconciliation
    // loop actually reads the new value. The column above is for dashboard
    // visibility; this row is the live override.
    await upsertSwarmConfig({
      scope: "agent",
      scopeId: parsed.params.id,
      key: "HARNESS_PROVIDER",
      value: parsed.body.harness_provider,
      description: "Set via PATCH /api/agents/{id}/harness-provider",
    });
    setAgentHarnessProviderRoute.respond(res, 200, await agentWithCapacity(agent));
    return true;
  }

  if (getAgentRuntimeRoute.match(req.method, pathSegments)) {
    const parsed = await getAgentRuntimeRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await getAgentHeader(parsed.params.id))) {
      jsonError(res, "Agent not found", 404);
      return true;
    }
    getAgentRuntimeRoute.respond(res, 200, {
      claude: await getClaudeRuntimeMetadata(parsed.params.id, parsed.query.repoId),
    });
    return true;
  }

  if (updateAgentRuntimeRoute.match(req.method, pathSegments)) {
    const parsed = await updateAgentRuntimeRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const { harness_provider, model, allow_custom_model, reasoning_effort, profile, acp, claude } =
      parsed.body;

    let profileCheck: ProfileCheckResult | null = null;
    if (typeof profile === "string") {
      if (model !== undefined) {
        jsonError(res, "Send `profile` or `model`, not both", 400);
        return true;
      }
      const picked = await getModelProfileByName(profile);
      if (!picked) {
        jsonError(res, `Unknown model profile "${profile}"`, 400);
        return true;
      }
      if (picked.harness !== harness_provider) {
        jsonError(
          res,
          `Model profile "${profile}" runs on the ${picked.harness} harness, not ${harness_provider}`,
          400,
        );
        return true;
      }
      // Judged against the body's harness: a PATCH that also switches it is
      // checked against the new one.
      profileCheck = await checkProfileForAgent(parsed.params.id, profile, {
        harness: harness_provider,
      });
      if (profileCheck && !profileCheck.ok) {
        json(res, { error: formatProfileCheckFailures(profileCheck), check: profileCheck }, 400);
        return true;
      }
    }

    if (acp && harness_provider !== "acp") {
      jsonError(res, "ACP configuration requires harness_provider=acp", 400);
      return true;
    }
    if (claude && harness_provider !== "claude") {
      jsonError(res, "Claude configuration requires harness_provider=claude", 400);
      return true;
    }

    // Validate the requested level against the hybrid capability lookup
    // before touching the DB. `model` may be omitted (leave MODEL_OVERRIDE
    // unchanged) — in that case validate against the currently persisted
    // MODEL_OVERRIDE for this agent, not an empty string, so a
    // reasoning_effort-only PATCH doesn't spuriously 400 against a model the
    // agent is already running.
    if (reasoning_effort) {
      const modelForValidation =
        model !== undefined
          ? model
          : ((
              await getSwarmConfigs({
                scope: "agent",
                scopeId: parsed.params.id,
                key: "MODEL_OVERRIDE",
              })
            )[0]?.value ?? "");
      const allowedLevels =
        harness_provider === "acp" || harness_provider === "vibe"
          ? []
          : reasoningCapability(harness_provider, modelForValidation ?? "").levels;
      if (!allowedLevels.includes(reasoning_effort)) {
        json(
          res,
          {
            error: "Unsupported reasoning_effort for this harness/model",
            harness: harness_provider,
            model: modelForValidation || null,
            level: reasoning_effort,
            allowed: allowedLevels,
          },
          400,
        );
        return true;
      }
    }

    // An explicit model must be in the catalog unless the caller marks it custom
    // (`allow_custom_model`). `null` clears the override and `undefined` leaves it.
    if (typeof model === "string" && isAlias(model)) {
      jsonError(
        res,
        `A latest: alias cannot be an agent's default model ("${model}"). Set the alias on a task, or as a MODEL_TIER_<PROVIDER>_<TIER> value.`,
        400,
      );
      return true;
    }
    if (typeof model === "string") {
      const modelError = await explicitModelError({
        model,
        allowCustomModel: allow_custom_model,
        harnessProvider: harness_provider,
      });
      if (modelError) {
        jsonError(res, modelError, 400);
        return true;
      }
    }

    let agent: Agent | null;
    try {
      agent = await getStorage().transaction(async () => {
        const updated = await setAgentHarnessProvider(
          parsed.params.id,
          harness_provider as ProviderName,
        );
        if (!updated) return null;

        await upsertSwarmConfig({
          scope: "agent",
          scopeId: parsed.params.id,
          key: "HARNESS_PROVIDER",
          value: harness_provider,
          description: "Set via PATCH /api/agents/{id}/runtime",
        });

        // `model === null` clears MODEL_OVERRIDE; `undefined` leaves it
        // untouched; a string sets/updates it. Symmetric with reasoning_effort
        // below. This closes a pre-existing gap (there was previously no way
        // to clear MODEL_OVERRIDE via the API).
        if (model === null) {
          await deleteSwarmConfigByKey("agent", parsed.params.id, "MODEL_OVERRIDE");
        } else if (model !== undefined) {
          await upsertSwarmConfig({
            scope: "agent",
            scopeId: parsed.params.id,
            key: "MODEL_OVERRIDE",
            value: model,
            description: allow_custom_model
              ? "Custom model set via PATCH /api/agents/{id}/runtime"
              : "Set via PATCH /api/agents/{id}/runtime",
          });
        }

        // Same tri-state contract for REASONING_EFFORT_OVERRIDE. Note: until
        // the runner reads this key (Phase 3), setting it is a no-op on the
        // worker side. This phase only wires storage + validation.
        if (reasoning_effort === null) {
          await deleteSwarmConfigByKey("agent", parsed.params.id, "REASONING_EFFORT_OVERRIDE");
        } else if (reasoning_effort !== undefined) {
          await upsertSwarmConfig({
            scope: "agent",
            scopeId: parsed.params.id,
            key: "REASONING_EFFORT_OVERRIDE",
            value: reasoning_effort,
            description: "Set via PATCH /api/agents/{id}/runtime",
          });
        }

        // Written after the overrides above: changing either of them clears
        // MODEL_PROFILE, so a stale default never beats a fresh override.
        if (model !== undefined || profile === null) {
          await deleteSwarmConfigByKey("agent", parsed.params.id, MODEL_PROFILE_CONFIG_KEY);
        } else if (profile !== undefined) {
          // The profile beats MODEL_OVERRIDE at claim: drop the override so the two
          // keys cannot name different models. Before the upsert, since deleting an
          // override clears the profile.
          await deleteSwarmConfigByKey("agent", parsed.params.id, "MODEL_OVERRIDE");
          await upsertSwarmConfig({
            scope: "agent",
            scopeId: parsed.params.id,
            key: MODEL_PROFILE_CONFIG_KEY,
            value: profile,
            description: "Default model profile, set via PATCH /api/agents/{id}/runtime",
            // Read by the API at claim only; workers never need it in their env.
            exportToEnv: false,
          });
        }

        if (claude?.transport === null) {
          await deleteSwarmConfigByKey("agent", parsed.params.id, "CLAUDE_TRANSPORT");
        } else if (claude?.transport !== undefined) {
          await upsertSwarmConfig({
            scope: "agent",
            scopeId: parsed.params.id,
            key: "CLAUDE_TRANSPORT",
            value: claude.transport,
            description: "Set via PATCH /api/agents/{id}/runtime",
          });
        }

        if (harness_provider === "claude") {
          const metadata = await getClaudeRuntimeMetadata(parsed.params.id, parsed.query.repoId);
          if (metadata.bridgeEffective && metadata.effectiveTransport === "sdk") {
            throw new ClaudeTransportConflictError(
              "SDK transport cannot run while Claude Bridge is active. Choose CLI, or disable the bridge configuration.",
            );
          }
        }

        if (acp) {
          await upsertSwarmConfig({
            scope: "agent",
            scopeId: parsed.params.id,
            key: "ACP_TARGET",
            value: acp.target,
            description: "Set via PATCH /api/agents/{id}/runtime",
          });
          if (acp.command !== undefined) {
            if (acp.command === null) {
              await deleteSwarmConfigByKey("agent", parsed.params.id, "ACP_TARGET_COMMAND");
            } else {
              await upsertSwarmConfig({
                scope: "agent",
                scopeId: parsed.params.id,
                key: "ACP_TARGET_COMMAND",
                value: acp.command,
                description: "Set via PATCH /api/agents/{id}/runtime",
              });
            }
          }
          if (acp.args !== undefined) {
            await upsertSwarmConfig({
              scope: "agent",
              scopeId: parsed.params.id,
              key: "ACP_TARGET_ARGS",
              value: JSON.stringify(acp.args),
              description: "Set via PATCH /api/agents/{id}/runtime",
            });
          }
          if (acp.envKeys !== undefined) {
            await upsertSwarmConfig({
              scope: "agent",
              scopeId: parsed.params.id,
              key: "ACP_TARGET_ENV_KEYS",
              value: JSON.stringify(acp.envKeys),
              description: "Set via PATCH /api/agents/{id}/runtime",
            });
          }
          if (acp.modelEnvKey !== undefined) {
            if (acp.modelEnvKey === null) {
              await deleteSwarmConfigByKey("agent", parsed.params.id, "ACP_MODEL_ENV_KEY");
            } else {
              await upsertSwarmConfig({
                scope: "agent",
                scopeId: parsed.params.id,
                key: "ACP_MODEL_ENV_KEY",
                value: acp.modelEnvKey,
                description: "Set via PATCH /api/agents/{id}/runtime",
              });
            }
          }
          if (acp.options !== undefined) {
            await upsertSwarmConfig({
              scope: "agent",
              scopeId: parsed.params.id,
              key: "ACP_CONFIG_OPTIONS",
              value: JSON.stringify(acp.options),
              description: "Set via PATCH /api/agents/{id}/runtime",
            });
          }
        }

        return updated;
      });
    } catch (error) {
      if (error instanceof ClaudeTransportConflictError) {
        jsonError(res, error.message, 400);
        return true;
      }
      // The profile was deleted between the check above and this write.
      if (modelProfileRefError(error) === "missing") {
        jsonError(res, `Unknown model profile "${profile}"`, 400);
        return true;
      }
      throw error;
    }

    if (!agent) {
      jsonError(res, "Agent not found", 404);
      return true;
    }
    updateAgentRuntimeRoute.respond(res, 200, {
      ...(await agentWithCapacity(agent)),
      ...(profileCheck ? { profileCheck } : {}),
    });
    return true;
  }

  // Bulk credential-status MUST be matched BEFORE single-agent routes — the
  // path "api/agents/credential-status" otherwise looks like an agent id.
  if (listCredentialStatusRoute.match(req.method, pathSegments)) {
    const parsed = await listCredentialStatusRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const filter = parsed.query.status;
    const agents = (await getAllAgents())
      .filter((a) => (filter ? a.status === filter : true))
      .map((a) => ({
        agentId: a.id,
        name: a.name,
        status: a.status,
        missing: a.credentialMissing ?? [],
        provider: a.provider ?? null,
        harnessProvider: a.harnessProvider ?? null,
        credStatus: a.credStatus ?? null,
        lastCheckedAt: a.lastUpdatedAt,
      }));
    listCredentialStatusRoute.respond(res, 200, { agents });
    return true;
  }

  if (updateAgentCredentialStatusRoute.match(req.method, pathSegments)) {
    const parsed = await updateAgentCredentialStatusRoute.parse(
      req,
      res,
      pathSegments,
      queryParams,
    );
    if (!parsed) return true;
    const existing = await getAgentById(parsed.params.id);
    if (!existing) {
      jsonError(res, "Agent not found", 404);
      return true;
    }
    // Credential readiness is process-local. With several runtimes serving one
    // agent, writing it straight onto the shared row lets the last reporter win
    // — so the report is stored on its own runtime and the logical state is
    // recomputed from all live runtimes.
    const runtimeInstanceId = singleHeaderValue(req, "x-runtime-instance-id");
    const multiRuntime = isMultiRuntimeEnabled();
    // Only the readiness write is process-scoped; model/status metadata on this
    // same endpoint stays agent-level and needs no runtime identity.
    if (multiRuntime && parsed.body.ready !== undefined && !runtimeInstanceId) {
      jsonError(res, "X-Runtime-Instance-ID is required when multi-runtime mode is enabled", 400);
      return true;
    }

    let agent = existing;
    if (parsed.body.ready !== undefined) {
      if (multiRuntime && runtimeInstanceId) {
        if (
          await setRuntimeCredentialReady(runtimeInstanceId, parsed.params.id, parsed.body.ready)
        ) {
          await updateAgentCredentialMissing(parsed.params.id, parsed.body.missing ?? null);
          await reconcileAgentStatusFromRuntimes(parsed.params.id);
        }
        agent = (await getAgentById(parsed.params.id)) ?? existing;
      } else {
        agent =
          (await updateAgentCredentialState(
            parsed.params.id,
            parsed.body.ready,
            parsed.body.missing ?? null,
          )) ?? existing;
      }
    }
    if (!agent) {
      jsonError(res, "Agent not found", 404);
      return true;
    }
    // Phase 055: persist the richer worker-reported snapshot when sent.
    // We accept `null` to explicitly clear (e.g. on harness change), and
    // `undefined` to leave the existing row value untouched.
    let finalAgent = agent;
    if (parsed.body.cred_status !== undefined) {
      const nextStatus = parsed.body.cred_status
        ? {
            ...parsed.body.cred_status,
            latestModel:
              parsed.body.latest_model ??
              parsed.body.cred_status.latestModel ??
              agent.credStatus?.latestModel ??
              null,
            acp: parsed.body.acp ?? parsed.body.cred_status.acp ?? agent.credStatus?.acp ?? null,
          }
        : null;
      finalAgent = (await updateAgentCredStatus(parsed.params.id, nextStatus)) ?? agent;
    } else if (parsed.body.latest_model || parsed.body.acp) {
      const current = agent.credStatus ?? {
        ready: parsed.body.ready ?? true,
        missing: parsed.body.missing ?? [],
        satisfiedBy: null,
        hint: null,
        liveTest: null,
        latestModel: null,
        reportedAt: parsed.body.latest_model?.reportedAt ?? parsed.body.acp!.reportedAt,
        reportKind: "post_task" as const,
        bedrock: null,
        opencodeGo: null,
        acp: null,
      };
      finalAgent =
        (await updateAgentCredStatus(parsed.params.id, {
          ...current,
          latestModel: parsed.body.latest_model ?? current.latestModel,
          acp: parsed.body.acp ?? current.acp,
        })) ?? agent;
    }
    updateAgentCredentialStatusRoute.respond(res, 200, await agentWithCapacity(finalAgent));
    return true;
  }

  if (getAgentCredentialStatusRoute.match(req.method, pathSegments)) {
    const parsed = await getAgentCredentialStatusRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const agent = await getAgentById(parsed.params.id);
    if (!agent) {
      jsonError(res, "Agent not found", 404);
      return true;
    }
    getAgentCredentialStatusRoute.respond(res, 200, {
      agentId: agent.id,
      name: agent.name,
      status: agent.status,
      missing: agent.credentialMissing ?? [],
      provider: agent.provider ?? null,
      harnessProvider: agent.harnessProvider ?? null,
      credStatus: agent.credStatus ?? null,
      lastCheckedAt: agent.lastUpdatedAt,
    });
    return true;
  }

  if (getAgentProfileCheckRoute.match(req.method, pathSegments)) {
    const parsed = await getAgentProfileCheckRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await getAgentHeader(parsed.params.id))) {
      jsonError(res, "Agent not found", 404);
      return true;
    }
    const result = await checkProfileForAgent(parsed.params.id, parsed.query.profile);
    if (!result) {
      jsonError(res, `Model profile "${parsed.query.profile}" not found`, 404);
      return true;
    }
    getAgentProfileCheckRoute.respond(res, 200, result);
    return true;
  }

  if (getAgent.match(req.method, pathSegments)) {
    const parsed = await getAgent.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const includeTasks = parsed.query.include === "tasks";
    const includeCredential = parsed.query.include === "credential";
    const resource = { kind: "agent", agentId: parsed.params.id } as const;
    if (includeCredential && !(await requireWorkerTokenManager(req, res, resource))) return true;
    const agent = includeTasks
      ? await getAgentWithTasks(
          parsed.params.id,
          readableByFor(await resolveSessionActor(req, myAgentId)),
        )
      : await getAgentById(parsed.params.id);

    if (!agent) {
      jsonError(res, "Agent not found", 404);
      return true;
    }

    const [agentWithCap, transports, onDemand, credential] = await Promise.all([
      agentWithCapacity(agent),
      resolveListClaudeTransports([agent]),
      isAgentOnDemand(agent),
      includeCredential ? getWorkerCredential(agent.id) : undefined,
    ]);
    getAgent.respond(
      res,
      200,
      withListExtras(agentWithCap, transports.get(agent.id), onDemand, credential),
    );
    return true;
  }

  return false;
}

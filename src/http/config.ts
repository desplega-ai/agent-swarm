import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  deleteSwarmConfig,
  getAgentById,
  getResolvedConfig,
  getSwarmConfigById,
  getSwarmConfigLookupById,
  getSwarmConfigs,
  maskSecrets,
} from "../be/db";
import { modelProfileRefError } from "../be/db/model-profiles";
import { runtimeReadsRepoSecrets } from "../be/model-profile-check";
import {
  AGENT_MAX_TASKS_CONFIG_KEY,
  resetAgentMaxTasksMirror,
  upsertSwarmConfigWithPolicyMirror,
} from "../be/multi-runtime";
import { fillOrgLogoFromWebsite } from "../be/org-profile";
import { getUserGrant } from "../be/rbac-roles";
import {
  DefaultRoleConfigError,
  humanOnlyConfigKeyError,
  humanOnlyConfigKeyPageError,
  internalConfigKeyError,
  isHiddenFromConfigReads,
  isHumanOnlyConfigKey,
  isInternalConfigKey,
  RBAC_DEFAULT_ROLE_KEY,
  validateConfigEntry,
} from "../be/swarm-config-guard";
import { isScriptRunToken } from "../be/users";
import { isTelegramReactionConfigKey } from "../integrations/chat-sdk/telegram-settings";
import { can, decide, isRbacEnabled, type PermissionVerb, type RbacCheck } from "../rbac";
import { isSlackIconConfigKey } from "../slack/reaction-shortcode";
import { type SwarmConfig, SwarmConfigSchema } from "../types";
import { authUserId, getRequestAuth, type HttpRequestAuth } from "../utils/request-auth-context";
import { registerVolatileSecret } from "../utils/secret-scrubber";
import {
  getDeploymentEnvValue,
  reloadGlobalConfigsAndIntegrations,
  scheduleIntegrationsReload,
} from "./core";
import { syncRankingAfterConfigChange } from "./ranking";
import { requestPrincipal } from "./request-principal";
import { route } from "./route-def";
import { duplicateGuardedQueryKey, jsonError } from "./utils";

const MAX_ENV_PRESENCE_KEYS = 200;
const SECRETS_FORCE_MASK_NOTE =
  " (secret values masked: this token cannot read secrets in this scope)";

function stripApiOnlyKeys<T extends { key: string }>(configs: T[]): T[] {
  return configs.filter((config) => !isHiddenFromConfigReads(config.key));
}

function singleHeader(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

/**
 * Whether this caller's `/api/config/resolved` carries secret repo rows (the
 * `includeRepoSecrets` of {@link resolveSecretsRead}): an agent on a worker or
 * runtime token gets them only with `config.read.secrets`. Claim uses it so an
 * agent's default profile yields only to repo rows that worker's env really gets.
 */
export function readsRepoSecrets(
  auth: HttpRequestAuth | null,
  agent: { isLead?: boolean } | null | undefined,
): boolean {
  if (auth?.kind !== "agent" || auth.tokenKind === "task") return true;
  return runtimeReadsRepoSecrets({ id: auth.agentId, isLead: agent?.isLead });
}

export async function requestSecretReadScope(
  req: IncomingMessage,
  resolvedScope?: { agentId?: string; repoId?: string },
): Promise<"all" | "self" | "none"> {
  const principal = await requestPrincipal(req, undefined);
  // Preserve legacy reads without a user or session-token principal.
  if (!principal || principal.kind === "operator") return "all";
  // An HTTP request never resolves to an extension principal; refuse one all the same.
  if (principal.kind === "guest" || principal.kind === "extension") return "none";
  if (principal.kind === "agent") {
    const check: RbacCheck = {
      principal,
      verb: "config.read.secrets",
      resource: { kind: "none" },
      source: "http",
    };
    const auth = getRequestAuth(req);
    // Runtime and agent tokens stand in for a worker and read their own agent's
    // scope. Task tokens are ACP harness credentials and read no secrets.
    const ownScope =
      !(auth?.kind === "agent" && auth.tokenKind === "task") &&
      resolvedScope?.agentId === principal.agentId;
    // A worker's own-scope read is never refused, so its non-lead deny is not
    // audited: every pooled runtime's config reload would log one.
    if (ownScope && !decide(check).allow) return "self";
    return can(check).allow ? "all" : "none";
  }
  if (!isRbacEnabled()) return "all";

  const grant = await getUserGrant(principal.userId);
  return grant.grantsAll || grant.verbs.has("config.read.secrets") ? "all" : "none";
}

async function resolveSecretsRead(
  req: IncomingMessage,
  includeSecrets: boolean,
  resolvedScope?: { agentId?: string; repoId?: string },
) {
  const scope = await requestSecretReadScope(req, resolvedScope);
  const auth = getRequestAuth(req);
  return {
    effectiveIncludeSecrets: includeSecrets && scope !== "none",
    includeRepoSecrets: !(auth?.kind === "agent" && auth.tokenKind !== "task" && scope !== "all"),
    secretsNote: includeSecrets && scope === "none" ? SECRETS_FORCE_MASK_NOTE : "",
  };
}

/**
 * Ids of the rows a script run's token reads unmasked on its own
 * `/api/config/resolved` (its agent over global, no repo secrets). The run
 * already holds these values in `ctx.swarm.config`. `undefined` for any other
 * caller.
 */
async function scriptRunHeldConfigIds(req: IncomingMessage): Promise<Set<string> | undefined> {
  const auth = getRequestAuth(req);
  if (auth?.kind !== "agent" || auth.tokenKind !== "agent") return undefined;
  if (!(await isScriptRunToken(auth.tokenId))) return undefined;
  const held = stripApiOnlyKeys(
    await getResolvedConfig(auth.agentId, undefined, { includeRepoSecrets: false }),
  );
  return new Set(held.map((config) => config.id));
}

/**
 * Mask a raw list or by-id read for this caller. A script run's token gets
 * the rows it holds (see {@link scriptRunHeldConfigIds}) unmasked, so
 * `config_list` and `ctx.swarm.config` agree; every other secret row stays
 * masked. Unmasked secret values are registered with the scrubber.
 */
async function maskConfigRead(
  req: IncomingMessage,
  configs: SwarmConfig[],
  includeSecrets: boolean,
): Promise<{ result: SwarmConfig[]; secretsNote: string }> {
  const { effectiveIncludeSecrets, secretsNote } = await resolveSecretsRead(req, includeSecrets);
  const held =
    includeSecrets && !effectiveIncludeSecrets ? await scriptRunHeldConfigIds(req) : undefined;
  const reveal = (config: SwarmConfig) => effectiveIncludeSecrets || !!held?.has(config.id);
  const result = configs.map((config) =>
    config.isSecret && !reveal(config) ? maskSecrets([config])[0]! : config,
  );
  for (const config of result) {
    if (config.isSecret && config.value && reveal(config)) {
      registerVolatileSecret(config.value, `config:${config.key}`);
    }
  }
  const anyMasked = result.some((config) => config.isSecret && !reveal(config));
  return { result, secretsNote: held && !anyMasked ? "" : secretsNote };
}

/**
 * Gate a config write/delete over HTTP (DES-445 follow-up).
 *
 * Config administration is trusted to the operator (shared swarm key) and to
 * authenticated users — they short-circuit as allowed, matching the
 * operator/user-before-agent ordering used by fs.ts (Appendix A row 36). This
 * preserves every existing HTTP caller (dashboard, codex-oauth token refresh,
 * devin playbook cache — all operate as operator). Only an agent-context
 * principal is gated to lead, using the authenticated session identity ahead
 * of the legacy X-Agent-ID fallback;
 * the real per-agent enforcement lives on the MCP set-config/delete-config
 * tools, where the principal is always an agent.
 *
 * Returns true when the request may proceed; on denial it writes a 403 and
 * returns false.
 */
export async function ensureConfigAdmin(
  req: IncomingMessage,
  res: ServerResponse,
  verb: Extract<PermissionVerb, "config.write.any" | "config.delete.any">,
): Promise<boolean> {
  return ensureHttpPermission(
    req,
    res,
    verb,
    verb === "config.write.any"
      ? "Writing swarm config requires the lead agent"
      : "Deleting swarm config requires the lead agent",
  );
}

/**
 * Gate an explicit config reload. A reload stops and restarts every shared
 * integration, so it takes the same permission as a config write: the
 * operator, users and the lead pass, other agents get a 403. Shared by
 * `POST /api/config/reload` and `POST /internal/reload-config`.
 */
export async function ensureConfigReloadAllowed(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  return ensureHttpPermission(
    req,
    res,
    "config.write.any",
    "Reloading swarm config requires the lead agent",
  );
}

/**
 * A human-only key (see `isHumanOnlyConfigKey`) needs a user token or dashboard
 * user session, with admin access when RBAC is enabled. The operator key resolves to the operator,
 * and every worker holds it, so it is refused like an agent or a guest. A
 * page session is refused whoever its viewer is. The operator key can still
 * mint an admin user token; see the limit on `HUMAN_ONLY_CONFIG_KEYS`.
 * Returns true when the request may proceed; on denial it writes a 403.
 */
export async function ensureHumanOnlyConfigWrite(
  req: IncomingMessage,
  res: ServerResponse,
  key: string,
): Promise<boolean> {
  if (!isHumanOnlyConfigKey(key)) return true;
  const auth = getRequestAuth(req);
  // A page session carries its viewer's identity, but the page's code is
  // agent-authored and the page proxy forwards any /api/* route, so a
  // user-bound page session would pass as that admin. Refuse every page.
  if (auth?.page) {
    jsonError(res, humanOnlyConfigKeyPageError(key), 403);
    return false;
  }
  const userId = authUserId(auth);
  const requireGrantAll =
    key.trim().toUpperCase().startsWith("FORGEJO_") ||
    key.toUpperCase() === RBAC_DEFAULT_ROLE_KEY ||
    isRbacEnabled();
  if (userId && (!requireGrantAll || (await getUserGrant(userId)).grantsAll)) return true;
  jsonError(res, humanOnlyConfigKeyError(key), 403);
  return false;
}

/**
 * What a committed config write triggers beyond the row itself. Shared by
 * `PUT /api/config` and HITL `config` answers.
 */
export async function runConfigWriteSideEffects(
  scope: "global" | "agent" | "repo",
  key: string,
  value: string,
): Promise<void> {
  if (scope !== "global") return;
  if (key === "SWARM_ORG_WEBSITE") await fillOrgLogoFromWebsite(value);
  await syncRankingAfterConfigChange(key, value);
  // Auto-reload integrations when a global-scoped config changes so callers
  // (CLI, automation, dashboard) don't have to remember to hit /reload.
  // Debounced to coalesce sequential single-key upserts from the dashboard
  // batch save (no bulk endpoint exists).
  scheduleIntegrationsReload();
}

/**
 * The general form of `ensureConfigAdmin`: operators and users pass, guests
 * get a plain 403, and an agent principal (session identity first, then the
 * legacy X-Agent-ID header) must hold `verb`. On denial it writes a 403 with
 * `forbiddenMessage` and returns false.
 */
export async function ensureHttpPermission(
  req: IncomingMessage,
  res: ServerResponse,
  verb: PermissionVerb,
  forbiddenMessage: string,
  callerAgentId?: string,
): Promise<boolean> {
  const principal = await requestPrincipal(req, callerAgentId ?? singleHeader(req, "x-agent-id"), {
    unauthenticatedFallback: "anonymous-agent",
  });
  if (principal.kind === "operator" || principal.kind === "user") return true;
  if (principal.kind === "guest") {
    jsonError(res, "Forbidden", 403);
    return false;
  }
  const decision = can({
    principal,
    verb,
    resource: { kind: "none" },
    source: "http",
  });
  if (!decision.allow) {
    jsonError(res, forbiddenMessage, 403);
    return false;
  }
  return true;
}

// ─── Route Definitions ───────────────────────────────────────────────────────

const getResolvedConfigRoute = route({
  method: "get",
  path: "/api/config/resolved",
  pattern: ["api", "config", "resolved"],
  summary: "Get resolved config (merged global + agent + repo scopes)",
  tags: ["Config"],
  query: z.object({
    agentId: z.string().optional(),
    repoId: z.string().optional(),
    key: z
      .string()
      .min(1)
      .optional()
      .describe("Return only the entry with this exact key. Omit to return every resolved entry."),
    includeSecrets: z.enum(["true", "false"]).optional(),
  }),
  responses: {
    200: {
      description: "Resolved config entries",
      schema: z.object({
        configs: z.array(SwarmConfigSchema),
        message: z.string().optional(),
      }),
    },
  },
});

const envPresence = route({
  method: "get",
  path: "/api/config/env-presence",
  pattern: ["api", "config", "env-presence"],
  summary:
    "Check which of the given env var keys are currently set in process.env (presence only, no values)",
  tags: ["Config"],
  query: z.object({
    keys: z.string().min(1),
  }),
  responses: {
    200: {
      description:
        "Map of key -> boolean. Empty values are normally absent; an explicitly empty WORKFLOW_INPUT_ENV_ALLOWLIST or Slack icon setting counts as present.",
      schema: z.object({ presence: z.record(z.string(), z.boolean()) }),
    },
    400: { description: "Validation error" },
  },
});

const reloadConfigRoute = route({
  method: "post",
  path: "/api/config/reload",
  pattern: ["api", "config", "reload"],
  summary:
    "Reload global swarm_config into process.env (override=true) and re-init integrations (Slack, GitHub, Linear, AgentMail)",
  tags: ["Config"],
  body: z.object({}).optional(),
  responses: {
    200: {
      description: "Reload result",
      schema: z.object({
        success: z.literal(true),
        configsLoaded: z.number(),
        keysUpdated: z.array(z.string()),
        integrationsReinitialized: z.array(z.string()),
      }),
    },
    500: { description: "Reload failed" },
  },
  rbac: { permission: "config.write.any" },
});

const getConfigById = route({
  method: "get",
  path: "/api/config/{id}",
  pattern: ["api", "config", null],
  summary: "Get a single config entry by ID",
  tags: ["Config"],
  params: z.object({ id: z.string() }),
  query: z.object({
    includeSecrets: z.enum(["true", "false"]).optional(),
  }),
  responses: {
    200: {
      description: "Config entry",
      schema: SwarmConfigSchema.extend({ message: z.string().optional() }),
    },
    404: { description: "Config not found" },
  },
});

const listConfig = route({
  method: "get",
  path: "/api/config",
  pattern: ["api", "config"],
  summary: "List config entries with optional filters",
  tags: ["Config"],
  query: z.object({
    scope: z.string().optional(),
    scopeId: z.string().optional(),
    key: z
      .string()
      .min(1)
      .optional()
      .describe("Return only entries with this exact key. Omit to return every entry."),
    includeSecrets: z.enum(["true", "false"]).optional(),
  }),
  responses: {
    200: {
      description: "List of config entries",
      schema: z.object({
        configs: z.array(SwarmConfigSchema),
        message: z.string().optional(),
      }),
    },
  },
});

const upsertConfig = route({
  method: "put",
  path: "/api/config",
  pattern: ["api", "config"],
  summary:
    "Create or update a config entry (reserved env-only keys are rejected). Global-scope writes auto-trigger an integrations reload (debounced ~250ms) so Slack/GitHub/Linear/Jira/AgentMail pick up new credentials without an explicit /api/config/reload call.",
  tags: ["Config"],
  rbac: { permission: "config.write.any" },
  body: z.object({
    scope: z.enum(["global", "agent", "repo"]),
    scopeId: z.string().nullish(),
    key: z.string().min(1),
    value: z.unknown(),
    isSecret: z.boolean().optional(),
    envPath: z.string().nullish(),
    description: z.string().nullish(),
    exportToEnv: z
      .boolean()
      .optional()
      .describe(
        "Export this row into agent process env (default true on create, false for a few server-side secrets; omitted on update keeps the stored flag). Rejected as true for keys only the API server reads.",
      ),
  }),
  responses: {
    200: { description: "Config entry upserted", schema: SwarmConfigSchema },
    400: { description: "Validation error" },
  },
});

const deleteConfig = route({
  method: "delete",
  path: "/api/config/{id}",
  pattern: ["api", "config", null],
  summary:
    "Delete a config entry by ID (including legacy reserved rows for cleanup). Global-scope deletes auto-trigger an integrations reload.",
  tags: ["Config"],
  rbac: { permission: "config.delete.any" },
  params: z.object({ id: z.string() }),
  responses: {
    200: {
      description: "Config deleted",
      schema: z.object({ success: z.literal(true) }),
    },
    404: { description: "Config not found" },
  },
});

// ─── Handler ─────────────────────────────────────────────────────────────────

export async function handleConfig(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
): Promise<boolean> {
  if (getRequestAuth(req)?.kind === "agent") {
    const duplicate = duplicateGuardedQueryKey(queryParams);
    if (duplicate) {
      jsonError(res, `Duplicate query parameter: ${duplicate}`, 400);
      return true;
    }
  }
  if (getResolvedConfigRoute.match(req.method, pathSegments)) {
    const parsed = await getResolvedConfigRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const includeSecrets = parsed.query.includeSecrets === "true";
    const key = parsed.query.key;
    const auth = getRequestAuth(req);
    const resolvedScope = {
      agentId:
        parsed.query.agentId ||
        (auth?.kind === "agent" && auth.tokenKind !== "task" ? auth.agentId : undefined),
      repoId: parsed.query.repoId || undefined,
    };
    const { effectiveIncludeSecrets, includeRepoSecrets, secretsNote } = await resolveSecretsRead(
      req,
      includeSecrets,
      resolvedScope,
    );
    // Filter by key before masking and before any secret is registered, so a
    // caller asking for one key never receives the rest (matches get-config).
    const resolved = stripApiOnlyKeys(
      await getResolvedConfig(resolvedScope.agentId, resolvedScope.repoId, { includeRepoSecrets }),
    ).filter((c) => !key || c.key === key);
    // A worker created from an agent profile holds its own copy. A template (a global or agent
    // TEMPLATE_ID) would fill the files the copy leaves empty on purpose, so this worker never
    // gets one. That includes an agent-scope TEMPLATE_ID that someone sets on the worker later:
    // the row is stored, but this response and the supervisor (provisionRuntime) ignore it.
    // The stored setting stays as it is for every other agent.
    const fromProfile =
      resolvedScope.agentId && resolved.some((c) => c.key === "TEMPLATE_ID")
        ? Boolean((await getAgentById(resolvedScope.agentId))?.sourceAgentProfileId)
        : false;
    const configs = fromProfile ? resolved.filter((c) => c.key !== "TEMPLATE_ID") : resolved;
    const result = effectiveIncludeSecrets ? configs : maskSecrets(configs);
    if (effectiveIncludeSecrets) {
      for (const c of result) {
        if (c.isSecret && c.value) {
          registerVolatileSecret(c.value, `config:${c.key}`);
        }
      }
    }
    getResolvedConfigRoute.respond(res, 200, {
      configs: result,
      ...(secretsNote ? { message: `Found ${result.length} config(s).${secretsNote}` } : {}),
    });
    return true;
  }

  if (envPresence.match(req.method, pathSegments)) {
    const parsed = await envPresence.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const keys = parsed.query.keys
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean);
    if (keys.length > MAX_ENV_PRESENCE_KEYS) {
      jsonError(res, `Too many keys (max ${MAX_ENV_PRESENCE_KEYS})`, 400);
      return true;
    }
    const presence: Record<string, boolean> = {};
    for (const key of keys) {
      // Organization identity is trimmed by both /status and telemetry.
      // Match that definition without changing presence semantics for secrets.
      const value =
        key === RBAC_DEFAULT_ROLE_KEY
          ? getDeploymentEnvValue(key)
          : key === "SWARM_ORG_NAME"
            ? process.env[key]?.trim()
            : process.env[key];
      // An empty workflow allowlist is an active deny-all setting.
      presence[key] =
        value !== undefined &&
        (key === "WORKFLOW_INPUT_ENV_ALLOWLIST" ||
          isSlackIconConfigKey(key) ||
          isTelegramReactionConfigKey(key) ||
          value !== "");
    }
    envPresence.respond(res, 200, { presence });
    return true;
  }

  if (reloadConfigRoute.match(req.method, pathSegments)) {
    if (!(await ensureConfigReloadAllowed(req, res))) return true;
    try {
      const result = await reloadGlobalConfigsAndIntegrations();
      console.log(
        `[reload-config] Loaded ${result.configsLoaded} config(s), re-initialized: ${result.integrationsReinitialized.join(", ") || "none"}`,
      );
      reloadConfigRoute.respond(res, 200, { success: true, ...result });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error("[reload-config] Failed:", message);
      jsonError(res, `Failed to reload config: ${message}`, 500);
    }
    return true;
  }

  if (getConfigById.match(req.method, pathSegments)) {
    const parsed = await getConfigById.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const includeSecrets = parsed.query.includeSecrets === "true";
    const config = await getSwarmConfigById(parsed.params.id);
    if (!config || isHiddenFromConfigReads(config.key)) {
      jsonError(res, "Config not found", 404);
      return true;
    }
    const { result, secretsNote } = await maskConfigRead(req, [config], includeSecrets);
    getConfigById.respond(res, 200, {
      ...result[0]!,
      ...(secretsNote ? { message: `Found 1 config(s).${secretsNote}` } : {}),
    });
    return true;
  }

  if (listConfig.match(req.method, pathSegments)) {
    const parsed = await listConfig.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const includeSecrets = parsed.query.includeSecrets === "true";
    const configs = stripApiOnlyKeys(
      await getSwarmConfigs({
        scope: parsed.query.scope || undefined,
        scopeId: parsed.query.scopeId || undefined,
        key: parsed.query.key,
      }),
    );
    const { result: listResult, secretsNote } = await maskConfigRead(req, configs, includeSecrets);
    listConfig.respond(res, 200, {
      configs: listResult,
      ...(secretsNote ? { message: `Found ${listResult.length} config(s).${secretsNote}` } : {}),
    });
    return true;
  }

  if (upsertConfig.match(req.method, pathSegments)) {
    const parsed = await upsertConfig.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureConfigAdmin(req, res, "config.write.any"))) return true;
    const { scope, scopeId, key, value, isSecret, envPath, description, exportToEnv } = parsed.body;
    if (!(await ensureHumanOnlyConfigWrite(req, res, key))) return true;

    const validationError = validateConfigEntry({ scope, scopeId, key, value, exportToEnv });
    if (validationError) {
      jsonError(res, validationError, 400);
      return true;
    }

    try {
      const includeSecrets = queryParams.get("includeSecrets") === "true";
      const config = await upsertSwarmConfigWithPolicyMirror({
        scope,
        scopeId: scopeId || null,
        key,
        value: String(value),
        isSecret: isSecret || false,
        envPath: envPath || null,
        description: description || null,
        exportToEnv,
      });
      await runConfigWriteSideEffects(scope, config.key, String(value));
      const result =
        (includeSecrets && !isHiddenFromConfigReads(config.key)) || !config.isSecret
          ? config
          : maskSecrets([config])[0]!;
      upsertConfig.respond(res, 200, result);
    } catch (error) {
      if (error instanceof DefaultRoleConfigError) {
        jsonError(res, error.message, 400);
        return true;
      }
      if (modelProfileRefError(error) === "missing") {
        jsonError(res, `Unknown model profile "${String(value)}"`, 400);
        return true;
      }
      jsonError(res, "Failed to upsert config", 500);
    }
    return true;
  }

  if (deleteConfig.match(req.method, pathSegments)) {
    const parsed = await deleteConfig.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureConfigAdmin(req, res, "config.delete.any"))) return true;
    const existing = await getSwarmConfigLookupById(parsed.params.id);
    if (!existing) {
      jsonError(res, "Config not found", 404);
      return true;
    }
    if (isInternalConfigKey(existing.key)) {
      jsonError(res, internalConfigKeyError(existing.key).message, 400);
      return true;
    }
    if (!(await ensureHumanOnlyConfigWrite(req, res, existing.key))) return true;
    const deleted = await deleteSwarmConfig(parsed.params.id);
    if (!deleted) {
      jsonError(res, "Config not found", 404);
      return true;
    }
    if (existing.scope === "global") {
      await syncRankingAfterConfigChange(existing.key, null);
      scheduleIntegrationsReload();
    }
    if (
      existing.scope === "agent" &&
      existing.scopeId &&
      existing.key === AGENT_MAX_TASKS_CONFIG_KEY
    ) {
      await resetAgentMaxTasksMirror(existing.scopeId);
    }
    deleteConfig.respond(res, 200, { success: true });
    return true;
  }

  return false;
}

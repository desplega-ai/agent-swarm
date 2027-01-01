import type { IncomingMessage, ServerResponse } from "node:http";
import { claimsExtensionActor } from "@desplega/extensions/runtime-operations";
import { SerializationFailureError } from "@desplega/storage";
import { z } from "zod";
import { getStorage } from "@/be/storage";
import { initAgentMail, resetAgentMail } from "../agentmail";
import {
  initAzureDevOps,
  initAzureDevOpsOutbound,
  isAzureDevOpsEnabled,
  resetAzureDevOps,
  resetAzureDevOpsBotIdCache,
  teardownAzureDevOpsOutbound,
} from "../azure-devops";
import { AGENT_TOUCH_MIN_INTERVAL_MS } from "../be/api-drain";
import {
  getAgentById,
  getAgentHeader,
  getInboxSummary,
  getInjectableGlobalConfigs,
  getRecentlyCancelledTaskIdsForAgent,
  getRecentlyCancelledTasksForAgent,
  getTaskById,
  MAX_EMPTY_POLLS,
  updateAgentStatus,
} from "../be/db";
import { readDeploymentEnv } from "../be/deployment-env";
import {
  getRuntimeInstanceById,
  markRuntimeInstanceOffline,
  markRuntimeTerminated,
  reconcileAgentStatusFromRuntimes,
  touchRuntimeInstance,
} from "../be/multi-runtime";
import { enqueueAdmissionRow } from "../be/rbac-audit";
import { getUserGrant } from "../be/rbac-roles";
import { syncTelemetryEnabled } from "../be/telemetry-enable";
import {
  initBitbucket,
  isBitbucketEnabled,
  resetBitbucket,
  resetBitbucketBotCache,
} from "../bitbucket";
import {
  extensionCredentialBinding,
  isExtensionBearer,
  resolveExtensionPrincipal,
  setExtensionRequestPrincipal,
} from "../extensions/principal";
import { initGitHub, resetGitHub } from "../github";
import { initGitLab, isGitLabEnabled, resetGitLab } from "../gitlab";
import { restartChatSdkIfConfigChanged } from "../integrations/chat-sdk/runtime";
import { initJira, resetJira } from "../jira";
import { initLinear, resetLinear } from "../linear";
import { runDetached } from "../otel";
import { can, decideAdmission, isRbacEnabled } from "../rbac";
import { startSlackApp, stopSlackAppUnderLifecycleLock } from "../slack";
import { runSlackLifecycleExclusive } from "../slack/lifecycle-lock";
import type { AgentStatus } from "../types";
import { isMultiRuntimeEnabled } from "../utils/multi-runtime";
import {
  authUserId,
  beginRequestAuthScope,
  runWithoutRequestAuth,
  setRequestAuth,
} from "../utils/request-auth-context";
import { refreshSecretScrubberCache, registerSensitiveKeyName } from "../utils/secret-scrubber";
import { extractBearer, resolveHttpRequestAuth } from "./auth";
import { generateOpenApiSpec, SCALAR_HTML } from "./openapi";
import { findRoute, isPublicRoute, route, runtimeInstanceHeader } from "./route-def";
import {
  canReadSession,
  pathSessionDenial,
  readableByFor,
  resolveSessionActor,
  SESSION_READ_DENIED,
  userAgentIdentityDenial,
} from "./session-access";
import {
  agentWithCapacity,
  duplicateGuardedQueryKey,
  getPathSegments,
  jsonError,
  parseQueryParams,
  writeJsonBody,
} from "./utils";

/**
 * Load global swarm_config entries into process.env.
 * When override=true (used at startup, on reload, and in createServer), DB
 * values overwrite process.env, so a dashboard-saved value wins over the
 * deployment env. When override=false, existing env vars take precedence
 * (only used by callers that want env-first semantics; no boot path does).
 * Reserved keys are filtered before decryption because they must remain
 * environment-only, even if legacy rows still exist in the DB.
 * `DEPLOYMENT_FIRST_KEYS` are the exception: their deployment value wins.
 * Returns the list of keys that were set/updated.
 */
/**
 * Keys this loader has injected into `process.env`, mapped to the value
 * `process.env` held immediately BEFORE the first injection (`undefined` when
 * the key was absent entirely).
 *
 * Why: injection used to be one-way. Deleting a global row removed it from the
 * DB but left the previously-injected value live in `process.env`, so every
 * consumer kept reading the stale setting until the process restarted — a
 * "reset to default" in the dashboard silently did nothing. On each (re)load we
 * now restore any previously-injected key that no longer has a global DB row.
 *
 * The `has()` guard when recording means the map always holds the *original*
 * pre-injection value, not the value a previous reload injected.
 */
const injectedEnvOriginals = new Map<string, { original: string | undefined; injected: string }>();

/** Read the deployment value without a stored config's temporary env injection. */
export function getDeploymentEnvValue(key: string): string | undefined {
  const tracked = injectedEnvOriginals.get(key);
  return tracked && process.env[key] === tracked.injected ? tracked.original : process.env[key];
}

/**
 * Keys whose deployment env value wins over a stored row: a deployment that names
 * its agent-fs server keeps it. A stored row still applies where the deployment
 * sets no value.
 */
const DEPLOYMENT_FIRST_KEYS = new Set(["AGENT_FS_API_URL"]);

export async function loadGlobalConfigsIntoEnv(override = false): Promise<string[]> {
  const globalConfigs = await getInjectableGlobalConfigs();
  const updated: string[] = [];
  const liveKeys = new Set<string>();

  for (const config of globalConfigs) {
    // The startup copy, not the live env: agent-fs provisioning writes this key to the live env.
    if (DEPLOYMENT_FIRST_KEYS.has(config.key) && readDeploymentEnv(config.key)?.trim()) {
      console.warn(`[config] The deployment env sets ${config.key}: the stored row is not used`);
      continue;
    }
    liveKeys.add(config.key);
    // A secret row's name may match no sensitive-suffix rule; register it so
    // the scrubber covers its env value and `KEY=value` dumps of it.
    if (config.isSecret) registerSensitiveKeyName(config.key);
    if (override || !process.env[config.key]) {
      const previous = injectedEnvOriginals.get(config.key);
      injectedEnvOriginals.set(config.key, {
        // Keep the FIRST original — on a second reload `process.env` already
        // holds a value we injected, which is not what we want to restore to.
        original: previous ? previous.original : process.env[config.key],
        injected: config.value,
      });
      process.env[config.key] = config.value;
      updated.push(config.key);
    }
  }

  // Un-inject: a key we previously injected that no longer has a global row
  // reverts to whatever it was before we touched it (deployment env value, or
  // absent). Then forget it, so a later re-create records a fresh original.
  //
  // Guard: only revert when `process.env` still holds the exact value we
  // injected. If anything else deliberately set the key after us, that write
  // wins — we must not clobber it.
  for (const [key, tracked] of [...injectedEnvOriginals]) {
    if (liveKeys.has(key)) continue;
    if (process.env[key] !== tracked.injected) {
      injectedEnvOriginals.delete(key);
      continue;
    }
    if (tracked.original === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = tracked.original;
    }
    injectedEnvOriginals.delete(key);
    updated.push(key);
  }

  // The scrubber caches process.env-derived secret values; invalidate so the
  // next scrub picks up any new/rotated/removed secrets we just applied.
  if (updated.length > 0) {
    refreshSecretScrubberCache();
  }
  const { syncSlackTreeVisibility } = await import("../slack/tree-visibility");
  await syncSlackTreeVisibility();
  return updated;
}

/**
 * Test-only: forget the injection bookkeeping so a suite can start from a
 * clean slate without leaking un-injection across tests.
 */
export function __resetInjectedEnvTracking(): void {
  injectedEnvOriginals.clear();
}

export type ReloadConfigResult = {
  configsLoaded: number;
  keysUpdated: string[];
  integrationsReinitialized: string[];
};

/**
 * Re-read swarm_config into process.env with override=true, then reset and
 * re-init each integration so long-lived clients (Slack socket mode, etc.)
 * pick up the new values without requiring a process restart.
 */
export async function reloadGlobalConfigsAndIntegrations(): Promise<ReloadConfigResult> {
  // Run outside any request-auth frame: this (re)starts long-lived
  // integration clients (Slack socket, pollers, timers). Created inside a
  // request's frame they capture that request's auth slot for their whole
  // lifetime, and their later DB writes get attributed to whichever user
  // happened to save config.
  // The shared Slack lifecycle lock keeps the socket watchdog from restarting
  // the Slack app while a reload tears it down and rebuilds it.
  return runWithoutRequestAuth(() =>
    runSlackLifecycleExclusive(() => reloadGlobalConfigsAndIntegrationsInner()),
  );
}

async function reloadGlobalConfigsAndIntegrationsInner(): Promise<ReloadConfigResult> {
  // This reload reads every row saved so far, so a debounced one still waiting for those same
  // saves would only restart the integrations a second time and refuse Slack deliveries meanwhile.
  if (pendingReloadTimer) clearTimeout(pendingReloadTimer);
  pendingReloadTimer = null;

  // Lazy import keeps http/core out of the memory module-init graph (pulls
  // in the OpenAI SDK). Read the pre-reload configured state first — the
  // provider memoizes its API key at construction, so this reflects whatever
  // key (if any) was live before we hydrate the new env below.
  const { getEmbeddingProvider, resetEmbeddingProvider } = await import("../be/memory");
  const wasEmbeddingsConfigured = getEmbeddingProvider().isConfigured();

  const updated = await loadGlobalConfigsIntoEnv(true);

  // ANONYMIZED_TELEMETRY may have just flipped on: mint the install ID now
  // instead of dropping every event until a restart.
  await syncTelemetryEnabled("settings").catch((err) => {
    console.error("[config-reload] telemetry re-init failed (non-fatal):", err);
  });

  // Retire the old transport before any other integration can fail during
  // reload. HTTP/invalid selection must never leave the previous socket live.
  // The reload already holds the Slack lifecycle lock (see the caller).
  await stopSlackAppUnderLifecycleLock();

  // File-storage provider selection reads process.env once and memoizes; the
  // env we just (re)hydrated may flip it (local-fs → agent-fs after late
  // provisioning, or a rotated bootstrap key). Reset so the next fs request
  // re-selects — provider construction is cheap and stateless. Lazy import
  // keeps http/core out of the fs module-init graph.
  const { resetFileStorageProvider } = await import("../fs/registry");
  resetFileStorageProvider();

  // Same reasoning as the file-storage provider above: the embedding
  // provider captures EMBEDDING_API_KEY/OPENAI_API_KEY once at construction,
  // so a key set (or rotated) via config reload stays inert until this reset.
  resetEmbeddingProvider();
  const isEmbeddingsConfigured = getEmbeddingProvider().isConfigured();

  const integrations: string[] = [];

  if (isEmbeddingsConfigured) {
    integrations.push("embeddings");
  }

  // Every reload compares the embedding space with the stored one and
  // re-embeds on a change (cheap when nothing changed). The off-to-on
  // transition also backfills rows written while no key resolved (or with a
  // stale dimension). Fire-and-forget: it batches, resumes and logs its own
  // errors, so it's safe to not await here.
  if (isEmbeddingsConfigured) {
    import("../be/memory/embedding-space")
      .then(({ runEmbeddingMaintenance }) =>
        runEmbeddingMaintenance({ backfill: !wasEmbeddingsConfigured }),
      )
      .catch((err) => {
        console.error("[config-reload] embedding maintenance failed (non-fatal):", err);
      });
  }

  resetAgentMail();
  if (initAgentMail()) integrations.push("agentmail");

  resetGitHub();
  if (initGitHub()) integrations.push("github");

  // GitLab caches its webhook secret at init; without a reset here, flipping
  // GITLAB_DISABLE off from the dashboard would report enabled while every
  // webhook verification kept failing against the stale null secret.
  resetGitLab();
  initGitLab();
  if (isGitLabEnabled()) integrations.push("gitlab");

  // Same reset-then-init as GitLab: the webhook secret is cached at init.
  resetAzureDevOps();
  resetAzureDevOpsBotIdCache();
  initAzureDevOps();
  if (isAzureDevOpsEnabled()) integrations.push("azure-devops");
  teardownAzureDevOpsOutbound();
  if (isAzureDevOpsEnabled()) initAzureDevOpsOutbound();

  // Same reset-then-init: the webhook secret and bot account id are cached.
  resetBitbucket();
  resetBitbucketBotCache();
  initBitbucket();
  if (isBitbucketEnabled()) integrations.push("bitbucket");

  resetLinear();
  if (await initLinear()) integrations.push("linear");

  resetJira();
  if (await initJira()) integrations.push("jira");

  if (await startSlackApp()) integrations.push("slack");

  // After Slack: the Chat SDK Slack clash check reads SLACK_DISABLE.
  if (await restartChatSdkIfConfigChanged()) integrations.push("chat-sdk");

  return {
    configsLoaded: updated.length,
    keysUpdated: updated,
    integrationsReinitialized: integrations,
  };
}

// ─── Auto-reload debouncer ────────────────────────────────────────────────────
// Why this exists: the integrations dashboard saves a row at a time (no bulk
// endpoint — see apps/ui/src/api/hooks/use-config-api.ts useUpsertConfigsBatch),
// so a "save" of N keys produces N upsert calls in tight succession. Reloading
// after each one would tear Slack's socket down N times. Coalesce instead.
let pendingReloadTimer: ReturnType<typeof setTimeout> | null = null;
// Resolves to `undefined` when a reload fails: the fire-and-forget chain logs
// and swallows the error (see scheduleIntegrationsReload's doc comment) rather
// than rejecting, so nothing is left to surface as an unhandled rejection.
let inFlightReload: Promise<ReloadConfigResult | undefined> | null = null;
let reloadRerunRequested = false;
let autoReloadInvocations = 0;
const AUTO_RELOAD_DEBOUNCE_MS = 250;

/**
 * Schedule a coalesced integrations reload. Repeated calls within the debounce
 * window collapse into a single reload. If a reload is currently running, the
 * scheduler defers the next one until it finishes (so a save during a reload
 * still re-runs once afterwards).
 *
 * Fire-and-forget — failures are logged and swallowed so callers (HTTP handlers)
 * don't have to await the reload before responding.
 */
export function scheduleIntegrationsReload(delayMs = AUTO_RELOAD_DEBOUNCE_MS): void {
  if (inFlightReload) {
    reloadRerunRequested = true;
    return;
  }
  if (pendingReloadTimer) {
    clearTimeout(pendingReloadTimer);
  }
  // Detached: the reload starts the Slack watcher and other long-lived loops,
  // which would otherwise parent every span they emit to this request's trace.
  pendingReloadTimer = runDetached(() =>
    setTimeout(() => {
      pendingReloadTimer = null;
      autoReloadInvocations += 1;
      inFlightReload = reloadGlobalConfigsAndIntegrations()
        .then((r) => {
          console.log(
            `[auto-reload] Loaded ${r.configsLoaded} config(s), re-initialized: ${r.integrationsReinitialized.join(", ") || "none"}`,
          );
          return r;
        })
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          console.error("[auto-reload] Failed:", message);
          return undefined;
        })
        .finally(() => {
          inFlightReload = null;
          if (reloadRerunRequested) {
            reloadRerunRequested = false;
            scheduleIntegrationsReload(delayMs);
          }
        });
    }, delayMs),
  );
}

/**
 * For tests + shutdown: cancel any pending timer and await any in-flight
 * reload. Returns once the queue is fully drained.
 */
export async function flushPendingIntegrationsReload(): Promise<void> {
  if (pendingReloadTimer) {
    clearTimeout(pendingReloadTimer);
    pendingReloadTimer = null;
    autoReloadInvocations += 1;
    inFlightReload = reloadGlobalConfigsAndIntegrations()
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[auto-reload] flush failed:", message);
        throw err;
      })
      .finally(() => {
        inFlightReload = null;
      });
  }
  if (inFlightReload) {
    try {
      await inFlightReload;
    } catch {
      // Already logged; flush should not throw on caller's path.
    }
  }
  // Drain any reruns queued while we were awaiting.
  while (reloadRerunRequested) {
    reloadRerunRequested = false;
    autoReloadInvocations += 1;
    inFlightReload = reloadGlobalConfigsAndIntegrations()
      .catch(() => undefined)
      .finally(() => {
        inFlightReload = null;
      });
    await inFlightReload;
  }
}

// ─── Test helpers (stable surface for src/tests/) ─────────────────────────────
// Module state is intentionally process-global; tests need to reset it between
// cases to avoid cross-contamination. Not part of the public HTTP API.
export function _autoReloadStatsForTests(): { invocations: number; pending: boolean } {
  return { invocations: autoReloadInvocations, pending: pendingReloadTimer !== null };
}
export function _resetAutoReloadForTests(): void {
  if (pendingReloadTimer) {
    clearTimeout(pendingReloadTimer);
    pendingReloadTimer = null;
  }
  inFlightReload = null;
  reloadRerunRequested = false;
  autoReloadInvocations = 0;
}

function singleHeader(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

const RUNTIME_HEADER_DOC =
  "Workers may send `X-Runtime-Instance-ID`, the per-boot identifier of the calling process. " +
  "It is ignored unless MULTI_RUNTIME_ENABLED is set.";

function isFreshPing(lastUpdatedAt: string, now: number = Date.now()): boolean {
  const age = now - Date.parse(lastUpdatedAt);
  return age >= 0 && age < AGENT_TOUCH_MIN_INTERVAL_MS;
}

const pingRoute = route({
  method: "post",
  path: "/ping",
  pattern: ["ping"],
  summary: "Report agent liveness",
  description:
    `Refreshes the calling agent's status. ${RUNTIME_HEADER_DOC} With multi-runtime mode on, ` +
    "the header must identify a live runtime of this agent; an absent, unknown, offline, or " +
    "foreign identifier makes the call a no-op instead of an error, so workers predating the " +
    "flag keep running. While the API is draining after SIGTERM, every response (this one " +
    "included) carries `X-Swarm-Draining: 1`: workers hand off in-flight tasks and take no new work.",
  tags: ["Core"],
  auth: { apiKey: true, agentId: true },
  headers: runtimeInstanceHeader("refresh a runtime's liveness"),
  rbac: { ungated: "self-scoped: an agent reports its own liveness" },
  responses: {
    204: { description: "Liveness recorded (or accepted as a no-op)" },
    400: { description: "Missing X-Agent-ID header" },
    404: { description: "Agent not found" },
    503: {
      description:
        "Liveness update conflicted after retries. Retry after the delay in `Retry-After`.",
      headers: z.object({
        "Retry-After": z.int().nonnegative().describe("Seconds to wait before retrying the ping."),
      }),
    },
  },
});

const closeRoute = route({
  method: "post",
  path: "/close",
  pattern: ["close"],
  summary: "End a session or terminate an agent runtime",
  description:
    `Closes the calling session. ${RUNTIME_HEADER_DOC} Pooled runtimes remain active unless ` +
    "runtimeShutdown is true. With multi-runtime mode on, the header is required and static " +
    "runtimes retire independently. With the flag off, static agents are marked offline.",
  tags: ["Core"],
  auth: { apiKey: true, agentId: true },
  headers: runtimeInstanceHeader("retire a runtime"),
  body: z.object({ runtimeShutdown: z.boolean().optional() }).optional(),
  rbac: { ungated: "self-scoped: an agent retires its own runtime" },
  responses: {
    204: { description: "Session closed or runtime retired" },
    400: {
      description: "Missing X-Agent-ID, or missing X-Runtime-Instance-ID in multi-runtime mode",
    },
    404: { description: "Agent not found" },
  },
});

export async function handleCore(
  req: IncomingMessage,
  res: ServerResponse,
  myAgentId: string | undefined,
  apiKey: string,
): Promise<boolean> {
  // Install the ambient auth slot synchronously — before this function's first
  // await — so the (asynchronously resolved) auth reaches everything the
  // request pipeline does afterwards, including audit columns in the DB layer.
  beginRequestAuthScope();

  // Controller credentials authorize only their separate WebSocket transport.
  let auth = await resolveHttpRequestAuth(req, apiKey);
  if (auth?.kind === "controller") {
    setRequestAuth(req, auth);
    jsonError(res, "Controller tokens can only connect to the controller socket", 403);
    return true;
  }

  // An extension credential (src/extensions/principal.ts) reaches only the MCP bridge, which
  // checks each call against the extension's runtime grants. No agent identity rides along.
  if (!auth) {
    const bearer = extractBearer(req);
    if (isExtensionBearer(bearer)) {
      setRequestAuth(req, null);
      const binding = await extensionCredentialBinding(bearer);
      if (!binding) {
        jsonError(res, "Unauthorized", 401);
        return true;
      }
      if (req.method !== "POST" || getPathSegments(req.url || "").join("/") !== "api/mcp-bridge") {
        jsonError(res, "Extension credentials can only call POST /api/mcp-bridge", 403);
        return true;
      }
      const principal = await resolveExtensionPrincipal(binding);
      if (!principal) {
        jsonError(
          res,
          "Forbidden: the extension version this credential belongs to is not the enabled, active version",
          403,
        );
        return true;
      }
      setExtensionRequestPrincipal(req, principal, binding.provenance);
      delete req.headers["x-agent-id"];
      return false;
    }
  }

  // Handle preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return true;
  }

  if (req.url === "/health") {
    // Read version from package.json
    const version = (await Bun.file("package.json").json()).version;

    res.writeHead(200, { "Content-Type": "application/json" });
    // NOTE: /health is unauthenticated — never expose server configuration
    // here (feature flags, capabilities, integration state). `steeringEnabled`
    // lives on the authenticated /api/stats payload instead.
    res.end(
      JSON.stringify({
        status: "ok",
        version,
      }),
    );

    return true;
  }

  if (req.url === "/openapi.json") {
    const version = (await Bun.file("package.json").json()).version;
    writeJsonBody(res, 200, generateOpenApiSpec({ version }), true);
    return true;
  }

  if (req.url === "/docs" || req.url === "/docs/") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(SCALAR_HTML);
    return true;
  }

  // API-key authentication. Routes that opt out via
  // `route({ auth: { apiKey: false } })` — webhooks, OAuth provider callbacks,
  // etc. — are skipped based on the central `routeRegistry`. Unknown paths
  // fall through to the bearer check (fail-closed). Normal API calls may use
  // either the global swarm key or an active user-bound `aswt_` token.
  const pathSegments = getPathSegments(req.url || "");
  const isUserMcpRoute = req.url === "/mcp-user";
  // `/mcp-user` runs its own `aswt_`-token auth in `handleMcpUser`; the swarm
  // API key must not gate it.
  if (isUserMcpRoute || isPublicRoute(req.method, pathSegments)) {
    auth = null;
    setRequestAuth(req, null);
  } else {
    if (!auth) {
      setRequestAuth(req, null);
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return true;
    }
    setRequestAuth(req, auth);
  }

  // A user token never gains agent identity from X-Agent-ID, on /mcp, /api/poll
  // or any worker-header route.
  const routeDef = findRoute(req.method, pathSegments);
  const agentIdentityDenial = await userAgentIdentityDenial(req, routeDef, pathSegments);
  if (agentIdentityDenial) {
    jsonError(res, agentIdentityDenial, 403);
    return true;
  }

  if (auth?.kind === "agent") {
    const query = parseQueryParams(req.url || "");
    const duplicate = duplicateGuardedQueryKey(query);
    if (duplicate) {
      jsonError(res, `Duplicate query parameter: ${duplicate}`, 400);
      return true;
    }
    if (req.headers["x-page-id"] !== undefined) {
      jsonError(res, "Agent tokens cannot send X-Page-Id", 403);
      return true;
    }
    const header = req.headers["x-agent-id"];
    const agentId = Array.isArray(header) ? header[0] : header;
    if (agentId !== undefined && agentId !== auth.agentId) {
      jsonError(res, "X-Agent-ID does not match token", 403);
      return true;
    }
    req.headers["x-agent-id"] = auth.agentId;
    myAgentId = auth.agentId;
    if (auth.runtimeId) {
      const header = req.headers["x-runtime-instance-id"];
      const runtimeId = Array.isArray(header) ? header[0] : header;
      if (runtimeId !== undefined && runtimeId !== auth.runtimeId) {
        jsonError(res, "X-Runtime-Instance-ID does not match token", 403);
        return true;
      }
      req.headers["x-runtime-instance-id"] = auth.runtimeId;
    }
    if (auth.tokenKind !== "task") {
      const sourceHeader = req.headers["x-source-task-id"];
      const taskId = Array.isArray(sourceHeader) ? sourceHeader[0] : sourceHeader;
      if (taskId !== undefined) {
        const task = await getTaskById(taskId);
        const ownConfig =
          req.method === "GET" &&
          routeDef?.path === "/api/config/resolved" &&
          (!query.get("agentId") || query.get("agentId") === auth.agentId);
        const mcp = req.url === "/mcp";
        if (
          task?.status === "reviewing" &&
          !task.agentId &&
          task.offeredTo === auth.agentId &&
          (ownConfig || mcp)
        ) {
          // A review session needs the worker's own config and MCP before
          // acceptance. It is not yet a task-owned session: do not carry the
          // offer into downstream config, tool selection or authorization.
          delete req.headers["x-source-task-id"];
        } else if (task?.agentId !== auth.agentId) {
          jsonError(res, "X-Source-Task-Id does not belong to token agent", 403);
          return true;
        }
      }
    }
    const targetAgentId = pathSegments[2];
    if (
      pathSegments[0] === "api" &&
      pathSegments[1] === "agents" &&
      targetAgentId &&
      targetAgentId !== auth.agentId &&
      (req.method !== "GET" ||
        query.get("resolveSecrets") === "true" ||
        query.get("includeSecrets") === "true")
    ) {
      const agent = await getAgentHeader(auth.agentId);
      if (
        !can({
          principal: { kind: "agent", agentId: auth.agentId, isLead: agent?.isLead ?? false },
          verb: "agent.act.any",
          resource: { kind: "agent", agentId: targetAgentId },
          source: "http",
        }).allow
      ) {
        jsonError(res, "Token cannot access another agent's scope", 403);
        return true;
      }
    }
  }

  // `extension:` is an extension's actor ID (extensionActorId), which its scope rules trust. Only
  // the extension principal writes it, so no other caller may present it as an agent ID.
  if ([req.headers["x-agent-id"] ?? []].flat().some(claimsExtensionActor)) {
    jsonError(res, "X-Agent-ID cannot name an extension", 403);
    return true;
  }

  const userId = authUserId(auth);
  if (userId && isRbacEnabled()) {
    const grant = await getUserGrant(userId);
    if (auth?.kind === "user") {
      auth = { ...auth, grant };
      setRequestAuth(req, auth);
    }
    if (!grant.grantsAll) {
      const def = routeDef;
      const decision = decideAdmission({
        method: req.method ?? "",
        rbac: def?.rbac,
        routeKnown: def !== undefined,
        grant,
      });
      enqueueAdmissionRow({
        userId,
        decision,
        method: req.method,
        route: def?.path ?? pathSegments.join("/"),
      });
      if (!decision.allow) {
        jsonError(res, `Forbidden: ${decision.reason}`, 403);
        return true;
      }
    }
  }

  // Session access for every route keyed by a task or steering message, before
  // its handler reads or changes anything (the route's `session` posture).
  if (routeDef?.session) {
    const sessionDenial = await pathSessionDenial(req, myAgentId, routeDef, pathSegments);
    if (sessionDenial) {
      jsonError(res, sessionDenial, 403);
      return true;
    }
  }

  // POST /internal/reload-config — re-read swarm_config into process.env and re-init integrations
  if (req.method === "POST" && req.url === "/internal/reload-config") {
    // Lazy import: ./config imports this module.
    const { ensureConfigReloadAllowed } = await import("./config");
    if (!(await ensureConfigReloadAllowed(req, res))) return true;
    try {
      const result = await reloadGlobalConfigsAndIntegrations();
      console.log(
        `[reload-config] Loaded ${result.configsLoaded} config(s), re-initialized: ${result.integrationsReinitialized.join(", ") || "none"}`,
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, ...result }));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error("[reload-config] Failed:", message);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Failed to reload config", details: message }));
    }
    return true;
  }

  if (req.method === "GET" && (req.url === "/me" || req.url?.startsWith("/me?"))) {
    if (!myAgentId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing X-Agent-ID header" }));
      return true;
    }

    const queryParams = parseQueryParams(req.url || "");
    const includeInbox = queryParams.get("include") === "inbox";
    const fieldsHeader = queryParams.get("fields") === "header";

    if (fieldsHeader) {
      const agent = await getAgentHeader(myAgentId);
      if (!agent) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Agent not found" }));
        return true;
      }

      const headerResponse = {
        ...agent,
        shouldBlockPolling: (agent.emptyPollCount ?? 0) >= MAX_EMPTY_POLLS,
      };
      if (includeInbox) {
        const inbox = await getInboxSummary(myAgentId);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ...headerResponse, inbox }));
        return true;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(headerResponse));
      return true;
    }

    const agent = await getAgentById(myAgentId);

    if (!agent) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Agent not found" }));
      return true;
    }

    // Add capacity info and polling limit check to agent response
    const agentResponse = {
      ...(await agentWithCapacity(agent)),
      shouldBlockPolling: (agent.emptyPollCount ?? 0) >= MAX_EMPTY_POLLS,
    };

    if (includeInbox) {
      const inbox = await getInboxSummary(myAgentId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ...agentResponse, inbox }));
      return true;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(agentResponse));
    return true;
  }

  // GET /cancelled-tasks - Check for recently cancelled tasks (for hook cancellation detection)
  // Supports optional ?taskId= query param for checking specific task cancellation
  if (
    req.method === "GET" &&
    (req.url === "/cancelled-tasks" || req.url?.startsWith("/cancelled-tasks?"))
  ) {
    if (!myAgentId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing X-Agent-ID header" }));
      return true;
    }

    const agent = await getAgentHeader(myAgentId);
    if (!agent) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Agent not found" }));
      return true;
    }

    // Check for specific taskId query param
    const queryParams = parseQueryParams(req.url || "");
    const taskId = queryParams.get("taskId");

    // A user token naming an agent in X-Agent-ID still reads only its sessions.
    const sessionActor = await resolveSessionActor(req, myAgentId);
    if (taskId) {
      if (!(await canReadSession(req, myAgentId, taskId))) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: SESSION_READ_DENIED }));
        return true;
      }
      // Check if specific task is cancelled
      const task = await getTaskById(taskId);
      if (task && task.status === "cancelled") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            cancelled: [
              {
                id: task.id,
                task: task.task,
                failureReason: task.failureReason,
              },
            ],
          }),
        );
        return true;
      }
      // Task not found or not cancelled
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ cancelled: [] }));
      return true;
    }

    // `fields=id`: the runner polls every loop and reads only IDs, so skip the task bodies.
    if (queryParams.get("fields") === "id") {
      const ids = await getRecentlyCancelledTaskIdsForAgent(myAgentId, readableByFor(sessionActor));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ cancelled: ids.map((id) => ({ id })) }));
      return true;
    }

    // No taskId - return all recently cancelled tasks for this agent
    const cancelledTasks = await getRecentlyCancelledTasksForAgent(
      myAgentId,
      readableByFor(sessionActor),
    );
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ cancelled: cancelledTasks }));
    return true;
  }

  if (pingRoute.match(req.method, getPathSegments(req.url || ""))) {
    if (!myAgentId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing X-Agent-ID header" }));
      return true;
    }

    const runtimeInstanceId = singleHeader(req, "x-runtime-instance-id");
    const multiRuntime = isMultiRuntimeEnabled();

    let found: boolean;
    try {
      found = await getStorage().transaction(async () => {
        const agent = await getAgentHeader(myAgentId);

        if (!agent) {
          return false;
        }

        if (multiRuntime) {
          // Prove the identity before touching the agent: the status ladder
          // below resolves `offline` to `idle`, so an anonymous, unknown, or
          // already-closed runtime could otherwise revive an agent whose
          // runtimes have all exited. Failing that check is a no-op rather
          // than an error — ping is non-destructive, and rejecting it would
          // break workers that predate the flag.
          if (!runtimeInstanceId || !(await touchRuntimeInstance(runtimeInstanceId, agent.id))) {
            return true;
          }
        }

        let status: AgentStatus = "idle";

        if (agent.status === "busy") {
          status = "busy";
        } else if (agent.status === "waiting_for_credentials") {
          // Preserve the waiting state — only the worker's own credential-wait
          // tick (POST /api/agents/:id/credential-status) clears it once creds
          // resolve. The pinger must not stomp it back to idle.
          status = "waiting_for_credentials";
        }

        // An unchanged status only bumps `lastUpdatedAt`: no re-read, no agent_log row,
        // and no write at all while the last bump is still fresh.
        if (status !== agent.status) {
          await updateAgentStatus(agent.id, status);
        } else if (!isFreshPing(agent.lastUpdatedAt)) {
          await getStorage().repos.agents.touchAgentUpdatedAt(agent.id);
        }

        return true;
      });
    } catch (error) {
      if (!(error instanceof SerializationFailureError)) throw error;
      res.setHeader("Retry-After", "1");
      jsonError(res, "Liveness update temporarily unavailable", 503);
      return true;
    }

    if (!found) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Agent not found" }));
      return true;
    }

    res.writeHead(204);
    res.end();
    return true;
  }

  if (closeRoute.match(req.method, getPathSegments(req.url || ""))) {
    if (!myAgentId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing X-Agent-ID header" }));
      return true;
    }

    const runtimeInstanceId = singleHeader(req, "x-runtime-instance-id");
    const multiRuntime = isMultiRuntimeEnabled();

    // Unlike ping, close is destructive, so it fails closed: an anonymous
    // close would fall through to the legacy agent-wide close and take down
    // an agent a sibling runtime is still serving.
    if (multiRuntime && !runtimeInstanceId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "X-Runtime-Instance-ID is required when multi-runtime mode is enabled",
        }),
      );
      return true;
    }

    const parsed = await closeRoute.parse(
      req,
      res,
      getPathSegments(req.url || ""),
      new URLSearchParams(),
    );
    if (!parsed) return true;

    const found = await getStorage().transaction(async () => {
      const agent = await getAgentHeader(myAgentId);

      if (!agent) {
        return false;
      }

      const runtime = runtimeInstanceId ? await getRuntimeInstanceById(runtimeInstanceId) : null;
      if (runtime?.agentId === agent.id && runtime.poolId) {
        // Session hooks do not end the runtime that owns their sessions.
        if (parsed.body?.runtimeShutdown) {
          await markRuntimeTerminated(runtime.id, "Runner shutdown");
        }
      } else if (multiRuntime && runtimeInstanceId) {
        // Static runtimes retain independent close behavior.
        await markRuntimeInstanceOffline(runtimeInstanceId, agent.id);
        await reconcileAgentStatusFromRuntimes(agent.id);
      } else {
        // Legacy semantics, with or without a runtime header.
        await updateAgentStatus(agent.id, "offline");
      }

      return true;
    });

    if (!found) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Agent not found" }));
      return true;
    }

    res.writeHead(204);
    res.end();
    return true;
  }

  return false;
}

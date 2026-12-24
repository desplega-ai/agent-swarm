import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  type AvailableKeyIndicesResult,
  clearKeyRateLimit,
  getAvailableKeyIndices,
  getKeyCostSummary,
  getKeyStatuses,
  getSwarmConfigs,
  markKeyRateLimited,
  recordKeyAuthFailure,
  recordKeyRateLimitWindows,
  recordKeySeatMismatch,
  recordKeyUsage,
  recordKeyValidation,
  setApiKeyName,
  setApiKeyPlan,
} from "../be/db";
import {
  aggregateKeyWindowUsage,
  currentKeyWindows,
  KeyWindowUsageLimitError,
  keyWindowUsageSchema,
} from "../be/key-window-usage";
import type { CredentialCandidate } from "../extensions/contract";
import { dispatchPre, hasHandlers } from "../extensions/dispatcher";
import { keySuffix as credentialSuffix, splitCredentialPool } from "../utils/credentials";
import {
  MAX_RATE_LIMIT_RESET_MS,
  MAX_SPEND_CAP_HOLD_MS,
  type RateLimitWindowTelemetry,
} from "../utils/error-tracker";
import { CREDENTIAL_SELECTION_STRATEGIES, credentialSelectionStrategy } from "../utils/key-usage";
import {
  activeModelBlocks,
  isModelScopedWindow,
  MODEL_SCOPED_WINDOWS,
} from "../utils/model-rate-limit-windows";
import {
  MAX_PROVIDER_QUOTA_ENTRIES,
  ProviderQuotaCapacityError,
  type ProviderQuotaReport,
  providerAccountTelemetrySchema,
  rateLimitReplacementSchema,
  windowFieldObservedAtSchema,
} from "../utils/provider-account-telemetry";
import { getRequestAuth } from "../utils/request-auth-context";
import { scrubSecrets } from "../utils/secret-scrubber";
import {
  isSubscriptionPlanId,
  SUBSCRIPTION_PLANS,
  SUBSCRIPTION_PLANS_CHECKED_AT,
} from "../utils/subscription-plans";
import { requestSecretReadScope } from "./config";
import { createIpRateLimiter } from "./ip-rate-limit";
import { bodyTask, route } from "./route-def";
import { cachedUsageReport, clearUsageCache } from "./usage-cache";
import { jsonError } from "./utils";

// One process-wide budget for cache misses. Filters, callers, and reports cannot reset it.
const windowUsageQueryRateLimit = createIpRateLimiter({ capacity: 8, refillPerMs: 1 / 1000 });

export function _resetKeyWindowUsageRateLimitForTests(): void {
  windowUsageQueryRateLimit.reset();
}

// ─── Route Definitions ───────────────────────────────────────────────────────

/** Wire shape sent by every `report-*` acknowledgement route. */
const successMessageSchema = z.object({
  success: z.literal(true),
  message: z.string(),
});

const reportUsage = route({
  method: "post",
  path: "/api/keys/report-usage",
  pattern: ["api", "keys", "report-usage"],
  session: bodyTask("taskId"),
  summary: "Record which API key was used for a task",
  tags: ["API Keys"],
  body: z.object({
    keyType: z.string(),
    keySuffix: z.string().min(1).max(10),
    keyIndex: z.number().int().min(0),
    taskId: z.string().uuid().optional(),
    scope: z.string().optional(),
    scopeId: z.string().optional(),
    /** Plan id the worker detected on the credential (`SUBSCRIPTION_PLANS`). Unknown ids are ignored. */
    plan: z.string().max(40).optional(),
    planRaw: z.string().min(1).max(80).optional(),
  }),
  responses: {
    200: { description: "Usage recorded", schema: successMessageSchema },
    400: { description: "Validation error" },
    401: { description: "Unauthorized" },
    403: { description: "An agent token reported a key of a pool it does not hold" },
  },
  auth: { apiKey: true },
  rbac: { ungated: "worker credential-pool bookkeeping; no user flow calls it" },
});

/** A provider spend limit behind a key's rate limit (`SpendCap`). */
export const SpendCapSchema = z.object({
  limitUsd: z.number().nullable(),
  spendUsd: z.number().nullable(),
  resetsAt: z.string().datetime().nullable(),
});

const reportRateLimit = route({
  method: "post",
  path: "/api/keys/report-rate-limit",
  pattern: ["api", "keys", "report-rate-limit"],
  summary: "Mark an API key as rate-limited",
  tags: ["API Keys"],
  body: z.object({
    keyType: z.string(),
    keySuffix: z.string().min(1).max(10),
    keyIndex: z.number().int().min(0),
    rateLimitedUntil: z.string().datetime(),
    scope: z.string().optional(),
    scopeId: z.string().optional(),
    /** The provider spend limit behind the rejection (OpenRouter key limit, out of credits). */
    spendCap: SpendCapSchema.optional(),
  }),
  responses: {
    200: { description: "Key marked as rate-limited", schema: successMessageSchema },
    400: { description: "Validation error" },
    401: { description: "Unauthorized" },
    403: { description: "An agent token reported a key of a pool it does not hold" },
  },
  auth: { apiKey: true },
  rbac: { ungated: "worker credential-pool bookkeeping; no user flow calls it" },
});

const reportValidation = route({
  method: "post",
  path: "/api/keys/report-validation",
  pattern: ["api", "keys", "report-validation"],
  summary: "Record live validation results for a credential pool",
  tags: ["API Keys"],
  body: z.object({
    keyType: z.string(),
    keys: z
      .array(
        z.object({
          keyIndex: z.number().int().min(0),
          keySuffix: z.string().min(1).max(10),
          ok: z.boolean(),
          httpStatus: z.number().int().optional(),
        }),
      )
      .min(1)
      .max(100),
    scope: z.string().optional(),
    scopeId: z.string().optional(),
  }),
  responses: {
    200: { description: "Validation recorded", schema: successMessageSchema },
    400: { description: "Validation error" },
    401: { description: "Unauthorized" },
    403: { description: "An agent token reported a key of a pool it does not hold" },
  },
  auth: { apiKey: true },
  rbac: {
    ungated: "worker credential telemetry, same posture as POST /api/keys/report-rate-limit",
  },
});

const reportAuthFailure = route({
  method: "post",
  path: "/api/keys/report-auth-failure",
  pattern: ["api", "keys", "report-auth-failure"],
  session: bodyTask("taskId"),
  summary: "Record an auth failure for a pooled key; bench it after 2 in a row",
  tags: ["API Keys"],
  body: z.object({
    keyType: z.string(),
    keySuffix: z.string().min(1).max(10),
    keyIndex: z.number().int().min(0),
    taskId: z.string().uuid().optional(),
    scope: z.string().optional(),
    scopeId: z.string().optional(),
  }),
  responses: {
    200: {
      description: "Failure recorded",
      schema: z.object({
        success: z.literal(true),
        consecutiveAuthFailures: z.number().int(),
        benched: z.boolean(),
        rateLimitedUntil: z.string().nullable(),
      }),
    },
    400: { description: "Validation error" },
    401: { description: "Unauthorized" },
    403: { description: "An agent token reported a key of a pool it does not hold" },
  },
  auth: { apiKey: true },
  rbac: {
    ungated: "worker credential telemetry, same posture as POST /api/keys/report-rate-limit",
  },
});

export const rateLimitWindowSchema = z.object({
  status: z.string().max(256),
  utilization: z.number().optional(),
  // .finite() rejects NaN/Infinity at the report boundary; sanitizeReportedWindowResets
  // below still has to guard a finite-but-out-of-range or implausibly far-future value.
  resetsAt: z.number().finite().optional(),
  fieldObservedAt: windowFieldObservedAtSchema.optional(),
  durationMins: z.number().int().positive().max(576000).optional(),
  source: z.enum(["claude", "codex", "antigravity", "grok", "mistral"]).optional(),
  limitId: z.string().min(1).max(128).optional(),
  label: z.string().max(256).optional(),
  normalModelSlug: z.string().max(256).optional(),
  overageStatus: z.string().max(256).optional(),
  overageDisabledReason: z.string().max(256).optional(),
  isUsingOverage: z.boolean().optional(),
  surpassedThreshold: z.number().optional(),
  lastSeenAt: z.string().datetime(),
});

/**
 * A finite reset can still exceed Date's range and crash status rendering.
 * Model blocks retain the fixed routing ceiling regardless of reported duration.
 * Display-only windows can be monthly and allow one day of provider clock skew.
 * Never extend an expired reset into a new quota period.
 * Sparse updates do not establish a new period.
 */
export const MAX_DISPLAY_RESET_MS = 400 * 86400000;
export function sanitizeReportedWindowResets(
  windows: RateLimitWindowTelemetry,
): RateLimitWindowTelemetry {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  const sanitized: RateLimitWindowTelemetry = {};
  for (const [key, window] of Object.entries(windows)) {
    const duration =
      window.durationMins ??
      (key === "five_hour" ? 300 : key.startsWith("seven_day") ? 10080 : undefined);
    const horizonMs = isModelScopedWindow(key)
      ? MAX_RATE_LIMIT_RESET_MS
      : duration === undefined
        ? MAX_DISPLAY_RESET_MS
        : Math.min(
            MAX_DISPLAY_RESET_MS,
            Math.max(MAX_RATE_LIMIT_RESET_MS, duration * 60000 + 86400000),
          );
    const maxResetsAtSec = Math.floor((nowMs + horizonMs) / 1000);
    sanitized[key] =
      window.resetsAt === undefined
        ? window
        : {
            ...window,
            resetsAt: Math.min(
              window.resetsAt < nowSec - MAX_DISPLAY_RESET_MS / 1000 ? nowSec : window.resetsAt,
              maxResetsAtSec,
            ),
          };
  }
  return sanitized;
}

/** Future clocks can otherwise prevent every subsequent report from taking effect. */
export function sanitizeReportedQuotaObservations(
  report: ProviderQuotaReport,
  nowMs = Date.now(),
): ProviderQuotaReport {
  const bound = (at: string) =>
    Date.parse(at) > nowMs + 60000 ? new Date(nowMs).toISOString() : at;
  const times = <K extends string>(
    values: Partial<Record<K, string>> | undefined,
  ): Partial<Record<K, string>> | undefined =>
    values &&
    (Object.fromEntries(Object.entries(values).map(([key, at]) => [key, bound(at as string)])) as
      | Partial<Record<K, string>>
      | undefined);
  return {
    windows: Object.fromEntries(
      Object.entries(report.windows).map(([key, window]) => [
        key,
        {
          ...window,
          lastSeenAt: bound(window.lastSeenAt),
          ...(window.fieldObservedAt ? { fieldObservedAt: times(window.fieldObservedAt) } : {}),
        },
      ]),
    ),
    account: report.account && {
      ...report.account,
      observedAt: bound(report.account.observedAt),
      ...(report.account.fieldObservedAt
        ? { fieldObservedAt: times(report.account.fieldObservedAt) }
        : {}),
      ...(report.account.limits
        ? {
            limits: Object.fromEntries(
              Object.entries(report.account.limits).map(([id, limit]) => [
                id,
                {
                  ...limit,
                  observedAt: bound(limit.observedAt),
                  ...(limit.fieldObservedAt
                    ? { fieldObservedAt: times(limit.fieldObservedAt) }
                    : {}),
                  ...(limit.windowRemovedAt
                    ? { windowRemovedAt: times(limit.windowRemovedAt) }
                    : {}),
                },
              ]),
            ),
          }
        : {}),
    },
    replace: report.replace?.map((replacement) => ({
      ...replacement,
      observedAt: bound(replacement.observedAt),
    })),
  };
}

const reportRateLimitWindows = route({
  method: "post",
  path: "/api/keys/report-rate-limit-windows",
  pattern: ["api", "keys", "report-rate-limit-windows"],
  summary: "Record provider-emitted rate-limit window telemetry for an API key",
  description:
    "Reports accept up to 64 windows and 64 account limits within 256 KiB. Stored records have the same count limits.",
  tags: ["API Keys"],
  maxBodyBytes: 256 * 1024,
  body: z
    .object({
      keyType: z.string(),
      keySuffix: z.string().min(1).max(10),
      keyIndex: z.number().int().min(0),
      windows: z.record(z.string().max(256), rateLimitWindowSchema),
      account: providerAccountTelemetrySchema.optional(),
      replace: z.array(rateLimitReplacementSchema).max(128).optional(),
      scope: z.string().optional(),
      scopeId: z.string().optional(),
    })
    .refine(
      (report) =>
        Object.keys(report.windows).length <= MAX_PROVIDER_QUOTA_ENTRIES &&
        Object.keys(report.account?.limits ?? {}).length <= MAX_PROVIDER_QUOTA_ENTRIES,
      "Reports support at most 64 windows and 64 account limits.",
    ),
  responses: {
    200: {
      description: "Rate-limit window telemetry recorded",
      schema: successMessageSchema,
    },
    400: { description: "Validation error" },
    401: { description: "Unauthorized" },
    403: { description: "An agent token reported a key of a pool it does not hold" },
    413: { description: "Telemetry report exceeds 256 KiB" },
  },
  auth: { apiKey: true },
  rbac: {
    ungated: "worker credential telemetry, same posture as POST /api/keys/report-rate-limit",
  },
});

const reportSeatMismatch = route({
  method: "post",
  path: "/api/keys/report-seat-mismatch",
  pattern: ["api", "keys", "report-seat-mismatch"],
  summary: "Record that an API key's subscription seat cannot run a model family",
  tags: ["API Keys"],
  body: z.object({
    keyType: z.string(),
    keySuffix: z.string().min(1).max(10),
    keyIndex: z.number().int().min(0),
    /** Model family the CLI rejected with `errorCode: "credits_required"`. */
    model: z.enum(["fable", "opus", "sonnet", "haiku"]),
    scope: z.string().optional(),
    scopeId: z.string().optional(),
  }),
  responses: {
    200: { description: "Seat mismatch recorded", schema: successMessageSchema },
    400: { description: "Validation error" },
    401: { description: "Unauthorized" },
    403: { description: "An agent token reported a key of a pool it does not hold" },
  },
  auth: { apiKey: true },
  rbac: {
    ungated: "worker credential telemetry, same posture as POST /api/keys/report-rate-limit",
  },
});

const getAvailable = route({
  method: "get",
  path: "/api/keys/available",
  pattern: ["api", "keys", "available"],
  summary: "Get available (non-rate-limited) key indices for a credential type",
  tags: ["API Keys"],
  query: z
    .object({
      keyType: z.string(),
      totalKeys: z.coerce.number().int().min(1),
      scope: z.string().optional(),
      scopeId: z.string().optional(),
      /** Model family the caller is about to run. Filters out keys with an active weekly window block for that family. */
      model: z.enum(["fable", "opus", "sonnet", "haiku"]).optional(),
      /**
       * Comma-separated key suffixes of the caller's pool, in pool order. When set,
       * key status is matched by suffix across all scopes (not by stored index or
       * `scope`), and returned indices are positions in this list.
       */
      keySuffixes: z
        .string()
        .transform((value) => value.split(","))
        .optional(),
      /** The task the worker is about to start. Passed to `pre.credential.select` hooks only. */
      taskId: z.string().optional(),
    })
    .refine((query) => !query.keySuffixes || query.keySuffixes.length === query.totalKeys, {
      message: "keySuffixes must list exactly totalKeys suffixes",
      path: ["keySuffixes"],
    }),
  responses: {
    200: {
      description: "List of available key indices",
      schema: z.object({
        success: z.literal(true),
        availableIndices: z.array(z.number().int()),
        rejectedIndices: z.array(z.number().int()).optional(),
        /** Rejected indices whose key is past its expiry: a worker never draws one. */
        expiredIndices: z.array(z.number().int()),
        totalKeys: z.number().int(),
        /** Indices excluded only by an active model-scoped window block. Present only when `model` was passed. */
        modelBlockedIndices: z.array(z.number().int()).optional(),
        /** ISO of the earliest reset among modelBlockedIndices. Present only when `model` was passed. */
        earliestModelResetAt: z.string().nullable().optional(),
        /** Indices excluded because the key's subscription plan cannot run the model. Present only when model was passed. */
        seatBlockedIndices: z.array(z.number().int()).optional(),
        /** Rate-limited indices whose limit is a provider spend cap. */
        spendCappedIndices: z.array(z.number().int()),
        /**
         * Server-side order of the newest auth failure on these keys. Pass it back as
         * `authFence` on `clear-rate-limit`: failures recorded after it survive the clear.
         */
        authFailureFence: z.number().int(),
        /**
         * Usage per pool position: max utilization (fraction, can exceed 1) of the key's
         * live `five_hour` and `seven_day` windows; 0 when unobserved or reset. Under the
         * `usage` strategy the worker picks the lowest among `availableIndices`.
         */
        keyUsage: z.array(z.number()),
        /**
         * Pace delta per pool position: used minus the elapsed share of the window, the max
         * over the live `five_hour`, `seven_day` and (with `model`) that family's weekly
         * window; 0 when none is live. Under the `pace` strategy the worker picks the lowest
         * (most under even use) among `availableIndices`. It never excludes a key.
         */
        keyPace: z.array(z.number()),
        /** How the worker ranks keys: `CREDENTIAL_SELECTION_STRATEGY` (default `pace`). */
        selectionStrategy: z.enum(CREDENTIAL_SELECTION_STRATEGIES),
        /**
         * Running sessions per pool position: `in_progress` tasks whose credential is this
         * key type and the position's key suffix. The worker picks the fewest among the
         * keys within 0.10 of the lowest ranking score. It never excludes a key.
         */
        activeSessions: z.array(z.number().int().min(0)),
        /**
         * Set when a `pre.credential.select` extension changed the list: `availableIndices`
         * is then in the extension's order, and the worker takes the first usable one.
         */
        extensionOrdered: z.boolean().optional(),
        /** Available indices a `pre.credential.select` extension dropped. The worker's fallback pick skips them too. */
        extensionDroppedIndices: z.array(z.number().int()).optional(),
      }),
    },
    400: { description: "Validation error" },
    401: { description: "Unauthorized" },
  },
  auth: { apiKey: true },
});

/** Mirrors `ApiKeyStatus` in `src/be/db.ts` (not exported from `src/types.ts`). */
const ApiKeyStatusSchema = z.object({
  id: z.string(),
  keyType: z.string(),
  keySuffix: z.string(),
  keyIndex: z.number().int(),
  scope: z.string(),
  scopeId: z.string().nullable(),
  status: z.string(),
  rateLimitedUntil: z.string().nullable(),
  /** The spend cap behind the current rate limit, or null for an ordinary one. */
  spendCap: SpendCapSchema.nullable(),
  lastUsedAt: z.string().nullable(),
  lastRateLimitAt: z.string().nullable(),
  totalUsageCount: z.number().int(),
  rateLimitCount: z.number().int(),
  /** Optional human-friendly label set from the dashboard. */
  name: z.string().nullable(),
  /** Auto-derived harness provider (claude/pi/codex/...). */
  provider: z.string(),
  /** Latest provider-emitted rate-limit window snapshots, keyed by window type. */
  rateLimitWindows: z.record(z.string(), rateLimitWindowSchema),
  providerAccount: providerAccountTelemetrySchema.nullable(),
  /** Subscription plan id (see `GET /api/keys/plans`), when known. */
  plan: z.string().nullable(),
  planSource: z.enum(["manual", "detected", "estimated"]).nullable(),
  detectedPlanRaw: z.string().nullable(),
  /** When the CLI last rejected a model with `credits_required` on this key. */
  lastSeatMismatchAt: z.string().nullable(),
  /** Model family of that rejection (`fable`, `opus`, ...). */
  lastSeatMismatchModel: z.string().nullable(),
  /** Auth failures in a row since the last success or clear. */
  consecutiveAuthFailures: z.number().int(),
  lastAuthFailureAt: z.string().nullable(),
  lastValidationError: z.string().nullable(),
  lastValidationFailedAt: z.string().nullable(),
  /** When the provider stops accepting the key; null when no expiry is known. */
  expiresAt: z.string().nullable(),
  /** Derived, readable view of any rejected model-scoped window (Fable/Opus/Sonnet) on this key. */
  modelLimits: z.array(
    z.object({
      model: z.string(),
      window: z.string(),
      resetsAt: z.number(),
      resetsAtIso: z.string(),
      active: z.boolean(),
    }),
  ),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/**
 * Derives the readable `modelLimits` view from a key's raw `rateLimitWindows`:
 * every model-scoped window (Fable/Opus/Sonnet) with a rejected entry,
 * `active` when its `resetsAt` is still in the future.
 */
export function computeModelLimits(
  windows: Record<string, { status: string; resetsAt?: number }>,
  nowMs: number,
): Array<{
  model: string;
  window: string;
  resetsAt: number;
  resetsAtIso: string;
  active: boolean;
}> {
  const active = activeModelBlocks(windows, nowMs);
  const activeWindows = new Set(active.map((b) => b.window));
  const limits = active.map((b) => ({
    model: b.model,
    window: b.window,
    resetsAt: b.resetsAt,
    resetsAtIso: new Date(b.resetsAt * 1000).toISOString(),
    active: true,
  }));
  for (const window of Object.keys(MODEL_SCOPED_WINDOWS)) {
    if (activeWindows.has(window)) continue;
    const entry = windows[window];
    if (!entry || entry.status !== "rejected" || typeof entry.resetsAt !== "number") continue;
    limits.push({
      model: MODEL_SCOPED_WINDOWS[window]!,
      window,
      resetsAt: entry.resetsAt,
      resetsAtIso: new Date(entry.resetsAt * 1000).toISOString(),
      active: false,
    });
  }
  return limits;
}

const listStatuses = route({
  method: "get",
  path: "/api/keys/status",
  pattern: ["api", "keys", "status"],
  summary: "Get all API key status records",
  tags: ["API Keys"],
  query: z.object({
    keyType: z.string().optional(),
    scope: z.string().optional(),
    scopeId: z.string().optional(),
  }),
  responses: {
    200: {
      description: "List of key status records",
      schema: z.object({ success: z.literal(true), keys: z.array(ApiKeyStatusSchema) }),
    },
    401: { description: "Unauthorized" },
  },
  auth: { apiKey: true },
});

const getWindowUsage = route({
  method: "get",
  path: "/api/keys/window-usage",
  pattern: ["api", "keys", "window-usage"],
  summary: "Get Swarm-observed usage within current provider windows",
  description:
    "Usage calculations support 256 windows, 16 distinct windows per credential, 90 days, and 100,000 session rows. Oversized requests fail without partial totals.",
  tags: ["API Keys"],
  query: z.object({
    keyType: z.string().max(128).optional(),
    keySuffix: z.string().min(1).max(10).optional(),
    scope: z.string().max(64).optional(),
    scopeId: z.string().max(128).optional(),
  }),
  responses: {
    200: {
      description: "Independent windows with receipt-time tokens and explicit measurement coverage",
      schema: z.object({
        success: z.literal(true),
        asOf: z.string(),
        accounting: z.literal("session_cost_receipt_time"),
        windows: z.array(keyWindowUsageSchema),
      }),
    },
    400: { description: "Invalid filters" },
    401: { description: "Unauthorized" },
    422: { description: "Requested usage exceeds the aggregation bounds" },
    429: { description: "Usage query budget exhausted. Retry after one second" },
  },
  auth: { apiKey: true },
});

/** Mirrors `KeyCostSummary` in `src/be/db.ts`. */
const KeyCostSummarySchema = z.object({
  keyType: z.string(),
  keySuffix: z.string(),
  totalCost: z.number().nonnegative(),
  totalInputTokens: z.number().int().nonnegative(),
  totalOutputTokens: z.number().int().nonnegative(),
  taskCount: z.number().int().nonnegative(),
});

const getCosts = route({
  method: "get",
  path: "/api/keys/costs",
  pattern: ["api", "keys", "costs"],
  summary: "Get aggregated cost data per API key",
  tags: ["API Keys"],
  query: z.object({
    keyType: z.string().optional(),
  }),
  responses: {
    200: {
      description: "Per-key cost aggregation",
      schema: z.object({ success: z.literal(true), costs: z.array(KeyCostSummarySchema) }),
    },
    401: { description: "Unauthorized" },
  },
  auth: { apiKey: true },
});

const setKeyName = route({
  method: "patch",
  path: "/api/keys/name",
  pattern: ["api", "keys", "name"],
  summary: "Set or clear the human-friendly label on a pooled credential",
  tags: ["API Keys"],
  body: z.object({
    keyType: z.string().min(1),
    keySuffix: z.string().min(1).max(10),
    /** Pass null or empty string to clear the existing label. */
    name: z.string().max(60).nullable(),
    scope: z.string().optional(),
    scopeId: z.string().optional(),
  }),
  responses: {
    200: {
      description: "Name updated",
      schema: z.object({
        success: z.literal(true),
        keyType: z.string(),
        keySuffix: z.string(),
        name: z.string().nullable(),
      }),
    },
    400: { description: "Validation error" },
    401: { description: "Unauthorized" },
    404: { description: "Key not found" },
  },
  auth: { apiKey: true },
  rbac: {
    ungated:
      "credential display metadata on a pooled key; no verb covers it, so user roles need admin",
  },
});

const clearRateLimitRoute = route({
  method: "post",
  path: "/api/keys/clear-rate-limit",
  pattern: ["api", "keys", "clear-rate-limit"],
  summary: "Clear rate-limited status for a key after a successful use proves it is healthy",
  tags: ["API Keys"],
  body: z.object({
    keyType: z.string(),
    keySuffix: z.string().min(1).max(10),
    scope: z.string().optional(),
    scopeId: z.string().optional(),
    /** Proof of health (task success or re-login): with `authFence`, also lifts an auth-failure bench. */
    clearAuthBench: z.boolean().optional(),
    /** Slot re-login: with `clearAuthBench`, also retires other identities recorded at this index. */
    keyIndex: z.number().int().min(0).optional(),
    /**
     * `authFailureFence` from `GET /api/keys/available`, read before the task or the credential
     * write. Required to lift an auth bench; a failure recorded after it is kept.
     */
    authFence: z.number().int().min(0).optional(),
  }),
  responses: {
    200: {
      description: "Rate limit cleared (or key was not rate-limited)",
      schema: z.object({
        success: z.literal(true),
        cleared: z.boolean(),
        message: z.string(),
      }),
    },
    400: { description: "Validation error" },
    401: { description: "Unauthorized" },
  },
  auth: { apiKey: true },
  rbac: { ungated: "worker credential-pool bookkeeping; no user flow calls it" },
});

const listPlans = route({
  method: "get",
  path: "/api/keys/plans",
  pattern: ["api", "keys", "plans"],
  summary: "List subscription plans and their monthly list prices",
  tags: ["API Keys"],
  responses: {
    200: {
      description: "Plan catalog",
      schema: z.object({
        checkedAt: z.string(),
        plans: z.array(
          z.object({
            id: z.string(),
            label: z.string(),
            keyType: z.string(),
            monthlyUsd: z.number(),
          }),
        ),
      }),
    },
  },
  auth: { apiKey: true },
});

const setKeyPlan = route({
  method: "patch",
  path: "/api/keys/plan",
  pattern: ["api", "keys", "plan"],
  summary: "Set or clear the subscription plan of a pooled credential",
  tags: ["API Keys"],
  body: z.object({
    keyType: z.string().min(1),
    keySuffix: z.string().min(1).max(10),
    /** A plan id from `GET /api/keys/plans`, or null to go back to the detected plan. */
    plan: z.string().max(40).nullable(),
  }),
  responses: {
    200: {
      description: "Plan updated",
      schema: z.object({
        success: z.literal(true),
        keyType: z.string(),
        keySuffix: z.string(),
        plan: z.string().nullable(),
      }),
    },
    400: { description: "Unknown plan, or a plan for another credential type" },
    401: { description: "Unauthorized" },
    403: { description: "An agent token reported a key of a pool it does not hold" },
    404: { description: "Key not found" },
  },
  auth: { apiKey: true },
  rbac: { ungated: "credential display metadata, same posture as PATCH /api/keys/name" },
});

/**
 * The first reported suffix that sits only in stored pools an agent-bound token's own
 * `/api/config/resolved` never hands it (another agent's scope, a repo's secret rows).
 * Admission matches key status by suffix in every scope, so a report on such a key
 * would bench, reject or seat-block a pool the caller does not use. The shared key and
 * secret-reading principals pass.
 */
async function unheldPoolKey(
  req: IncomingMessage,
  keyType: string,
  suffixes: string[],
): Promise<string | undefined> {
  const auth = getRequestAuth(req);
  if (auth?.kind !== "agent") return undefined;
  const readScope = await requestSecretReadScope(req, { agentId: auth.agentId });
  if (readScope === "all") return undefined;
  const rows = await getSwarmConfigs({ key: keyType });
  const held = (row: (typeof rows)[number]) =>
    !row.isSecret ||
    (readScope === "self" &&
      (row.scope === "global" || (row.scope === "agent" && row.scopeId === auth.agentId)));
  return suffixes.find((suffix) => {
    const pools = rows.filter((row) =>
      splitCredentialPool(row.value).some((member) => credentialSuffix(member) === suffix),
    );
    // A key in no stored pool comes from the worker's own env, which the API cannot see.
    return pools.length > 0 && !pools.some(held);
  });
}

/** Sends 403 and returns true when an agent token reports a key of a pool it does not hold. */
async function refuseUnheldPoolKey(
  req: IncomingMessage,
  res: ServerResponse,
  keyType: string,
  suffixes: string[],
): Promise<boolean> {
  const suffix = await unheldPoolKey(req, keyType, suffixes);
  if (suffix === undefined) return false;
  jsonError(res, `Key ...${suffix} is not in a credential pool this agent holds`, 403);
  return true;
}

/** Per-handler budget for `pre.credential.select`: it runs on every task spawn. */
const CREDENTIAL_SELECT_TIMEOUT_MS = 1_000;

/**
 * Runs `pre.credential.select` over the available keys. Fails open: a throw, a timeout,
 * a block, or a list with a key that was not offered keeps `availableIndices` as it was.
 */
async function applyCredentialSelect(input: {
  keyType: string;
  totalKeys: number;
  scope?: string;
  scopeId: string | null;
  model?: string;
  keySuffixes?: string[];
  agentId?: string;
  taskId?: string;
  result: AvailableKeyIndicesResult;
}): Promise<{ availableIndices: number[]; ordered?: boolean; dropped?: number[] }> {
  const { result } = input;
  if (!hasHandlers("pre.credential.select")) return { availableIndices: result.availableIndices };
  try {
    const rows = await getKeyStatuses(input.keyType);
    const available = new Set(result.availableIndices);
    const candidate = (i: number): CredentialCandidate => {
      const suffix = input.keySuffixes?.[i];
      const matches = rows.filter((r) =>
        suffix !== undefined
          ? r.keySuffix === suffix
          : r.keyIndex === i &&
            r.scope === (input.scope ?? "global") &&
            (r.scopeId ?? "") === (input.scopeId ?? ""),
      );
      const row = matches.find((r) => r.status === "rate_limited") ?? matches[0];
      return {
        index: i,
        keySuffix: suffix ?? row?.keySuffix ?? "",
        provider: row?.provider ?? null,
        name: matches.find((r) => r.name)?.name ?? null,
        plan: row?.plan ?? null,
        blockedBy: available.has(i)
          ? null
          : result.rejectedIndices.includes(i)
            ? "rejected"
            : result.seatBlockedIndices.includes(i)
              ? "seat_blocked"
              : result.modelBlockedIndices.includes(i)
                ? "model_blocked"
                : "rate_limited",
        rateLimitedUntil: row?.rateLimitedUntil ?? null,
        spendCapped: result.spendCappedIndices.includes(i),
        usage: result.keyUsage[i] ?? 0,
        pace: result.keyPace[i] ?? 0,
        activeSessions: result.activeSessions[i] ?? 0,
      };
    };
    const all = Array.from({ length: input.totalKeys }, (_, i) => candidate(i));
    // Server-owned: the keys the next handler may return. Never read back from the handler-visible payload.
    let allowed = new Map(
      all.filter((c) => c.blockedBy === null).map((c) => [c.index, structuredClone(c)]),
    );
    const outcome = await dispatchPre(
      "pre.credential.select",
      {
        keyType: input.keyType,
        ...(input.model ? { model: input.model } : {}),
        candidates: all.filter((c) => c.blockedBy === null),
        unavailable: all.filter((c) => c.blockedBy !== null),
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        now: new Date().toISOString(),
      },
      {
        timeoutMs: CREDENTIAL_SELECT_TIMEOUT_MS,
        // Each handler edits its own copy, so an in-place push or index rewrite stays with it.
        isolatePayload: true,
        // Only keys this handler was offered, each once. The server's objects replace the
        // returned ones, so a handler cannot rewrite a key's fields for the next handler.
        transformModify: ({ data }) => {
          const picked = Array.isArray(data.candidates)
            ? data.candidates.map((c) => (c as { index?: unknown } | null)?.index)
            : null;
          if (
            !picked ||
            picked.some((i) => typeof i !== "number" || !allowed.has(i)) ||
            new Set(picked).size !== picked.length
          ) {
            throw new Error(
              "pre.credential.select must return a subset of event.candidates, each key once",
            );
          }
          const prev = allowed;
          allowed = new Map(picked.map((i) => [i as number, prev.get(i as number)!]));
          return { candidates: [...allowed.values()].map((c) => structuredClone(c)) };
        },
      },
    );
    if (outcome.action === "block") {
      console.warn(
        `[api-keys] pre.credential.select cannot block spawning; ignored block from ${outcome.extension.name}`,
      );
    }
    if (outcome.action !== "modify") return { availableIndices: result.availableIndices };
    const kept = outcome.data.candidates.map((c) => c.index);
    // Defence in depth: whatever the chain did, the answer is a duplicate-free subset of the draw.
    if (new Set(kept).size !== kept.length || kept.some((i) => !available.has(i))) {
      throw new Error("pre.credential.select chain returned a key outside the available set");
    }
    return {
      availableIndices: kept,
      ordered: kept.some((index, k) => k > 0 && index < kept[k - 1]!),
      dropped: result.availableIndices.filter((i) => !kept.includes(i)),
    };
  } catch (err) {
    console.warn(
      "[api-keys] pre.credential.select failed, using the unfiltered key list:",
      scrubSecrets(err instanceof Error ? err.message : String(err)),
    );
    return { availableIndices: result.availableIndices };
  }
}

/** The calling agent: its own token, else the `X-Agent-ID` header a shared-key worker sends. */
function requestAgentId(req: IncomingMessage): string | undefined {
  const auth = getRequestAuth(req);
  if (auth?.kind === "agent") return auth.agentId;
  const header = req.headers["x-agent-id"];
  return typeof header === "string" && header ? header : undefined;
}

// ─── Handler ─────────────────────────────────────────────────────────────────

export async function handleApiKeys(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
): Promise<boolean> {
  // POST /api/keys/report-usage
  if (reportUsage.match(req.method, pathSegments)) {
    const parsed = await reportUsage.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const { keyType, keySuffix, keyIndex, taskId, scope, scopeId, plan, planRaw } = parsed.body;
    if (await refuseUnheldPoolKey(req, res, keyType, [keySuffix])) return true;
    try {
      const { planChanged } = await recordKeyUsage(
        keyType,
        keySuffix,
        keyIndex,
        taskId ?? null,
        scope,
        scopeId ?? null,
        plan && isSubscriptionPlanId(plan) ? plan : null,
        planRaw,
      );
      if (planChanged) clearUsageCache();
      reportUsage.respond(res, 200, { success: true, message: "Key usage recorded" });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Failed to record usage", 500);
    }
    return true;
  }

  // POST /api/keys/report-rate-limit
  if (reportRateLimit.match(req.method, pathSegments)) {
    const parsed = await reportRateLimit.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const { keyType, keySuffix, keyIndex, scope, scopeId, spendCap } = parsed.body;
    if (await refuseUnheldPoolKey(req, res, keyType, [keySuffix])) return true;
    // A spend cap fails admission for the whole pool, so the reporter never sets an unbounded hold.
    const holdUntilMs = Date.now() + (spendCap ? MAX_SPEND_CAP_HOLD_MS : MAX_RATE_LIMIT_RESET_MS);
    const rateLimitedUntil = new Date(
      Math.min(Date.parse(parsed.body.rateLimitedUntil), holdUntilMs),
    ).toISOString();
    try {
      await markKeyRateLimited(
        keyType,
        keySuffix,
        keyIndex,
        rateLimitedUntil,
        scope,
        scopeId ?? null,
        spendCap ?? null,
      );
      reportRateLimit.respond(res, 200, {
        success: true,
        message: `Key ...${keySuffix} marked as ${spendCap ? "spend-capped" : "rate-limited"} until ${rateLimitedUntil}`,
      });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Failed to mark rate limit", 500);
    }
    return true;
  }

  // POST /api/keys/report-validation
  if (reportValidation.match(req.method, pathSegments)) {
    const parsed = await reportValidation.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const { keyType, keys, scope, scopeId } = parsed.body;
    const suffixes = keys.map((key) => key.keySuffix);
    if (await refuseUnheldPoolKey(req, res, keyType, suffixes)) return true;
    try {
      await recordKeyValidation(keyType, keys, scope, scopeId ?? null);
      reportValidation.respond(res, 200, { success: true, message: "Key validation recorded" });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Failed to record key validation", 500);
    }
    return true;
  }

  // POST /api/keys/report-auth-failure
  if (reportAuthFailure.match(req.method, pathSegments)) {
    const parsed = await reportAuthFailure.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const { keyType, keySuffix, keyIndex, scope, scopeId } = parsed.body;
    if (await refuseUnheldPoolKey(req, res, keyType, [keySuffix])) return true;
    try {
      const result = await recordKeyAuthFailure(
        keyType,
        keySuffix,
        keyIndex,
        scope,
        scopeId ?? null,
      );
      if (result.benched) clearUsageCache();
      reportAuthFailure.respond(res, 200, { success: true, ...result });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Failed to record auth failure", 500);
    }
    return true;
  }

  // POST /api/keys/report-rate-limit-windows
  if (reportRateLimitWindows.match(req.method, pathSegments)) {
    const parsed = await reportRateLimitWindows.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const { keyType, keySuffix, keyIndex, scope, scopeId } = parsed.body;
    if (await refuseUnheldPoolKey(req, res, keyType, [keySuffix])) return true;
    const { windows, account, replace } = sanitizeReportedQuotaObservations(parsed.body);
    try {
      // Spend strings retain provider units. Validate their reset independently of routing.
      for (const limit of Object.values(account?.limits ?? {})) {
        if (limit.spend)
          limit.spend.resetsAt = Math.min(
            limit.spend.resetsAt,
            Math.floor(Date.now() / 1000) + 400 * 86400,
          );
      }
      await recordKeyRateLimitWindows(
        keyType,
        keySuffix,
        keyIndex,
        sanitizeReportedWindowResets(windows),
        scope,
        scopeId ?? null,
        account ?? undefined,
        replace,
      );
      reportRateLimitWindows.respond(res, 200, {
        success: true,
        message: `Rate-limit windows recorded for ...${keySuffix}`,
      });
    } catch (err) {
      jsonError(
        res,
        err instanceof Error ? err.message : "Failed to record rate-limit windows",
        err instanceof ProviderQuotaCapacityError ? 400 : 500,
      );
    }
    return true;
  }

  // POST /api/keys/report-seat-mismatch
  if (reportSeatMismatch.match(req.method, pathSegments)) {
    const parsed = await reportSeatMismatch.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const { keyType, keySuffix, keyIndex, model, scope, scopeId } = parsed.body;
    if (await refuseUnheldPoolKey(req, res, keyType, [keySuffix])) return true;
    try {
      const { planChanged } = await recordKeySeatMismatch(
        keyType,
        keySuffix,
        keyIndex,
        model,
        scope,
        scopeId ?? null,
      );
      if (planChanged) clearUsageCache();
      reportSeatMismatch.respond(res, 200, {
        success: true,
        message: `Seat mismatch recorded for ...${keySuffix} (${model})`,
      });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Failed to record seat mismatch", 500);
    }
    return true;
  }

  // GET /api/keys/available
  if (getAvailable.match(req.method, pathSegments)) {
    const parsed = await getAvailable.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const { keyType, totalKeys, scope, scopeId, model, keySuffixes, taskId } = parsed.query;
    try {
      const result = await getAvailableKeyIndices(
        keyType,
        totalKeys,
        scope,
        scopeId ?? null,
        model,
        keySuffixes,
      );
      const selected = await applyCredentialSelect({
        keyType,
        totalKeys,
        scope,
        scopeId: scopeId ?? null,
        model,
        keySuffixes,
        agentId: requestAgentId(req),
        taskId,
        result,
      });
      getAvailable.respond(res, 200, {
        success: true,
        availableIndices: selected.availableIndices,
        rejectedIndices: result.rejectedIndices,
        expiredIndices: result.expiredIndices,
        spendCappedIndices: result.spendCappedIndices,
        totalKeys,
        authFailureFence: result.authFailureFence,
        keyUsage: result.keyUsage,
        keyPace: result.keyPace,
        selectionStrategy: credentialSelectionStrategy(process.env.CREDENTIAL_SELECTION_STRATEGY),
        activeSessions: result.activeSessions,
        ...(selected.dropped
          ? { extensionOrdered: selected.ordered, extensionDroppedIndices: selected.dropped }
          : {}),
        ...(model !== undefined
          ? {
              modelBlockedIndices: result.modelBlockedIndices,
              earliestModelResetAt: result.earliestModelResetAt,
              seatBlockedIndices: result.seatBlockedIndices,
            }
          : {}),
      });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Failed to get available keys", 500);
    }
    return true;
  }

  // GET /api/keys/window-usage
  if (getWindowUsage.match(req.method, pathSegments)) {
    const parsed = await getWindowUsage.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const { keyType, keySuffix, scope, scopeId } = parsed.query;
    try {
      const statuses = await getKeyStatuses(keyType, scope, scope ? (scopeId ?? null) : undefined);
      const sampledAt = Date.now();
      const windows = currentKeyWindows(
        statuses.filter((key) => keySuffix === undefined || key.keySuffix === keySuffix),
        sampledAt,
      );
      // Visibility matches /keys/status for every authenticated caller.
      const bounds = windows.map((w) => [
        w.statusId,
        w.windowKey,
        w.startsAt,
        w.endsAt,
        w.modelScope,
        w.unavailableReason,
      ]);
      const cached = await cachedUsageReport(
        `key-windows:${JSON.stringify([parsed.query, bounds])}`,
        () => {
          if (!windowUsageQueryRateLimit.take("window-usage")) {
            throw new KeyWindowUsageLimitError(
              "Window usage is busy. Retry after one second.",
              429,
            );
          }
          return aggregateKeyWindowUsage(windows, new Date(sampledAt).toISOString());
        },
      );
      const nowMs = Date.now();
      const byWindow = new Map(
        cached.map((item) => [JSON.stringify([item.statusId, item.windowKey]), item]),
      );
      getWindowUsage.respond(res, 200, {
        success: true,
        asOf: new Date(nowMs).toISOString(),
        accounting: "session_cost_receipt_time",
        windows: windows
          .filter((w) => w.endsAt === null || Date.parse(w.endsAt) > nowMs)
          .map((window) => {
            const aggregate = byWindow.get(JSON.stringify([window.statusId, window.windowKey]));
            return {
              ...window,
              observationAgeMs: Math.max(0, nowMs - Date.parse(window.observedAt)),
              ...(aggregate ? { dataThrough: aggregate.dataThrough, usage: aggregate.usage } : {}),
            };
          }),
      });
    } catch (err) {
      const status = err instanceof KeyWindowUsageLimitError ? err.status : 500;
      if (status === 429) res.setHeader("Retry-After", "1");
      jsonError(res, err instanceof Error ? err.message : "Failed to get window usage", status);
    }
    return true;
  }

  // GET /api/keys/costs
  if (getCosts.match(req.method, pathSegments)) {
    const parsed = await getCosts.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const { keyType } = parsed.query;
    try {
      const costs = await getKeyCostSummary(keyType);
      getCosts.respond(res, 200, { success: true, costs });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Failed to get key costs", 500);
    }
    return true;
  }

  // GET /api/keys/status
  if (listStatuses.match(req.method, pathSegments)) {
    const parsed = await listStatuses.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const { keyType, scope, scopeId } = parsed.query;
    // AI providers and Usage poll this route. The reply never waits for the provider.
    // Imported late: plan-quota reads the pool through pool-keys, which imports this file.
    import("./plan-quota")
      .then((planQuota) => planQuota.refreshPlanQuotas())
      .catch((err) => console.error("[plan-quota] refresh failed:", scrubSecrets(String(err))));
    try {
      const statuses = await getKeyStatuses(keyType, scope, scopeId ?? null);
      const nowMs = Date.now();
      const keys = statuses.map((status) => ({
        ...status,
        modelLimits: computeModelLimits(status.rateLimitWindows, nowMs),
      }));
      listStatuses.respond(res, 200, { success: true, keys });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Failed to get key statuses", 500);
    }
    return true;
  }

  // GET /api/keys/plans
  if (listPlans.match(req.method, pathSegments)) {
    const parsed = await listPlans.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    listPlans.respond(res, 200, {
      checkedAt: SUBSCRIPTION_PLANS_CHECKED_AT,
      plans: [...SUBSCRIPTION_PLANS],
    });
    return true;
  }

  // PATCH /api/keys/plan
  if (setKeyPlan.match(req.method, pathSegments)) {
    const parsed = await setKeyPlan.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const { keyType, keySuffix, plan } = parsed.body;
    if (await refuseUnheldPoolKey(req, res, keyType, [keySuffix])) return true;
    if (plan !== null && !SUBSCRIPTION_PLANS.some((p) => p.id === plan && p.keyType === keyType)) {
      jsonError(res, `Plan '${plan}' does not apply to ${keyType}`, 400);
      return true;
    }
    try {
      const updated = await setApiKeyPlan(keyType, keySuffix, plan);
      if (!updated) {
        jsonError(res, `No key matching ${keyType} ...${keySuffix}`, 404);
        return true;
      }
      clearUsageCache();
      setKeyPlan.respond(res, 200, { success: true, keyType, keySuffix, plan });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Failed to set key plan", 500);
    }
    return true;
  }

  // PATCH /api/keys/name
  if (setKeyName.match(req.method, pathSegments)) {
    const parsed = await setKeyName.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const { keyType, keySuffix, name, scope, scopeId } = parsed.body;
    try {
      // Empty string is treated as "clear the label" so the dashboard's
      // contenteditable can submit "" without sending an explicit null.
      const value = name === "" ? null : name;
      const updated = await setApiKeyName(keyType, keySuffix, value, scope, scopeId ?? null);
      if (!updated) {
        jsonError(res, `No key matching ${keyType} ...${keySuffix}`, 404);
        return true;
      }
      clearUsageCache();
      setKeyName.respond(res, 200, { success: true, keyType, keySuffix, name: value });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Failed to set key name", 500);
    }
    return true;
  }

  // POST /api/keys/clear-rate-limit
  if (clearRateLimitRoute.match(req.method, pathSegments)) {
    const parsed = await clearRateLimitRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const { keyType, keySuffix, scope, scopeId, clearAuthBench, keyIndex, authFence } = parsed.body;
    try {
      const cleared = await clearKeyRateLimit(keyType, keySuffix, scope, scopeId ?? null, {
        clearAuthBench: clearAuthBench === true,
        keyIndex,
        authFence,
      });
      clearRateLimitRoute.respond(res, 200, {
        success: true,
        cleared,
        message: cleared
          ? `Rate limit cleared for ...${keySuffix}`
          : `Key ...${keySuffix} was not rate-limited`,
      });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Failed to clear rate limit", 500);
    }
    return true;
  }

  return false;
}

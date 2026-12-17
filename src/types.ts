// z comes pre-extended with `.openapi()` — entity schemas here are named as
// OpenAPI components (`.openapi("AgentTask")`) so route response schemas that
// reference them emit `$ref`s and SDK generators produce named types.

import { normalizeAssetKey } from "./assets/key";
import { isSafeBundlePath } from "./extensions/bundle-path";
import { THEME_IMPORT_FORMATS } from "./themes/import";
import { MAX_PROFILE_FILE_LENGTH } from "./utils/constants";
import { z } from "./utils/zod-openapi";

// ─── Asset namespaces ──────────────────────────────────────────────────────

export const AssetKeySchema = z
  .string()
  .min(1)
  .max(255)
  .superRefine((value, ctx) => {
    try {
      normalizeAssetKey(value);
    } catch (error) {
      ctx.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : "Invalid asset namespace key",
      });
    }
  })
  .describe(
    "Non-unique asset directory namespace (for example shared/ or personal/<user-id>/drafts/). Runtime write boundaries normalize and validate the canonical form.",
  );

export const AssetEntityTypeSchema = z.enum([
  "task",
  "workflow",
  "schedule",
  "page",
  "app",
  "script",
  "file",
]);
export type AssetEntityType = z.infer<typeof AssetEntityTypeSchema>;

export const AssetForkKindSchema = z.enum([
  "script",
  "schedule",
  "workflow",
  "skill",
  "agent-profile",
]);
export type AssetForkKind = z.infer<typeof AssetForkKindSchema>;

export const AssetForkInputSchema = z
  .object({
    kind: AssetForkKindSchema,
    id: z.string().uuid(),
    name: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[^\r\n\0]+$/),
  })
  .strict();
export type AssetForkInput = z.infer<typeof AssetForkInputSchema>;

export const ForkPackageDependencySchema = z.object({
  reference: z.string(),
  targetKind: z.enum(["script", "workflow"]),
  targetId: z.string(),
  targetName: z.string(),
  scope: z.enum(["global", "agent", "swarm"]),
  scopeId: z.string().nullable(),
  extensionId: z.string(),
  extensionName: z.string(),
});
export type ForkPackageDependency = z.infer<typeof ForkPackageDependencySchema>;

export const AssetForkResultSchema = z
  .object({
    kind: AssetForkKindSchema,
    id: z.string().uuid(),
    name: z.string(),
    dependencies: z.array(ForkPackageDependencySchema),
  })
  .openapi("AssetForkResult");
export type AssetForkResult = z.infer<typeof AssetForkResultSchema>;

export const AssetProviderRefSchema = z
  .object({
    providerId: z.string(),
    orgId: z.string().optional(),
    driveId: z.string().optional(),
    providerKey: z.string(),
  })
  .openapi("AssetProviderRef");
export type AssetProviderRef = z.infer<typeof AssetProviderRefSchema>;

export const AssetKeyMappingSchema = z
  .object({
    id: z.string(),
    providerId: z.string(),
    providerOrgId: z.string().optional(),
    providerDriveId: z.string().optional(),
    providerKey: z.string(),
    key: AssetKeySchema,
    sourceEntityType: z.enum(["task-attachment", "external"]).optional(),
    sourceEntityId: z.string().optional(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    createdBy: z.string().optional(),
    updatedBy: z.string().optional(),
  })
  .openapi("AssetKeyMapping");
export type AssetKeyMapping = z.infer<typeof AssetKeyMappingSchema>;

export const AssetSummarySchema = z
  .object({
    entityType: AssetEntityTypeSchema,
    id: z.string(),
    key: AssetKeySchema,
    label: z.string(),
    updatedAt: z.string(),
    providerRef: AssetProviderRefSchema.optional(),
  })
  .openapi("AssetSummary");
export type AssetSummary = z.infer<typeof AssetSummarySchema>;

// ─── Model Tiers ─────────────────────────────────────────────────────────────
// Merged from the former `src/model-tiers.ts` to dissolve the benign
// `types` ↔ `model-tiers` import cycle (cycle-break #1; prep for the
// `@swarm/types` monorepo package). `ModelTierSchema` is a runtime VALUE that is
// referenced later in this file (e.g. the task/schedule schemas), so this
// section must stay above its first use. `ProviderName` is referenced only as a
// TYPE below; it is declared further down this same module and type references
// are hoisted, so the forward reference is safe.

export const ModelTierSchema = z.enum(["smol", "regular", "smart", "ultra"]);
export type ModelTier = z.infer<typeof ModelTierSchema>;

export const MODEL_TIERS = ModelTierSchema.options;

/**
 * Normalized reasoning/effort levels. Mirrors `REASONING_EFFORT_LEVELS` in
 * `src/providers/reasoning-effort.ts` (the source of truth for capability
 * resolution + per-harness translation) as a literal enum so this
 * foundational, dependency-free module doesn't need a cross-directory import.
 * Keep the two lists in sync — see
 * `thoughts/taras/plans/2026-07-01-agent-reasoning-effort-runtime-control.md`.
 */
export const ReasoningEffortSchema = z.enum(["off", "low", "medium", "high", "xhigh", "max"]);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const LEGACY_MODEL_TO_TIER: Record<string, ModelTier> = {
  haiku: "smol",
  sonnet: "regular",
  opus: "smart",
  fable: "ultra",
};

export const MODEL_TIER_LABELS: Record<ModelTier, string> = {
  smol: "Smol",
  regular: "Regular",
  smart: "Smart",
  ultra: "Ultra",
};

export const DEFAULT_MODEL_TIER_MAP: Record<ProviderName, Record<ModelTier, string>> = {
  claude: {
    smol: "haiku",
    regular: "sonnet",
    smart: "opus",
    ultra: "fable",
  },
  "claude-managed": {
    smol: "claude-haiku-5-5",
    regular: "claude-sonnet-5-5",
    smart: "claude-opus-5-5",
    ultra: "claude-fable-5-2",
  },
  // The newest model of each GPT family (luna, terra, sol, astra) in the
  // catalog; apps/ui/src/lib/model-catalog-drift.test.ts fails when one ages.
  codex: {
    smol: "gpt-6-luna",
    regular: "gpt-6.1-terra",
    smart: "gpt-6.2-sol",
    ultra: "gpt-6.3-astra",
  },
  pi: {
    smol: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    regular: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    smart: "openrouter/moonshotai/kimi-k3.1-pro",
    ultra: "openrouter/anthropic/claude-opus-5.5",
  },
  opencode: {
    smol: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    regular: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    smart: "openrouter/moonshotai/kimi-k3.1-pro",
    ultra: "openrouter/anthropic/claude-opus-5.5",
  },
  dsh: {
    smol: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    regular: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    smart: "openrouter/moonshotai/kimi-k3.1-pro",
    ultra: "openrouter/anthropic/claude-opus-5.5",
  },
  // Bare Cursor model ids (`Cursor.models.list()`); reasoning effort rides in
  // the model's own params (see src/providers/cursor-adapter.ts).
  cursor: {
    smol: "gpt-5.6-luna",
    regular: "claude-sonnet-5-5",
    smart: "claude-opus-5-5",
    ultra: "claude-fable-5-1",
  },
  devin: {
    smol: "devin",
    regular: "devin",
    smart: "devin",
    ultra: "devin",
  },
  // Amp picks the model server-side per mode, so the tiers map onto its four
  // built-in modes. `low` is the cheapest (GLM-5.3 Flash when verified live).
  amp: {
    smol: "low",
    regular: "medium",
    smart: "high",
    ultra: "ultra",
  },
  // xAI's text models as `grok models` lists them for an API key, cheapest
  // first: grok-build-0.1 ($1/$2 per 1M), grok-4.3 ($1.25/$2.50), then the
  // grok-4.6/4.7 frontier pair ($2/$6).
  grok: {
    smol: "grok-build-0.1",
    regular: "grok-4.3",
    smart: "grok-4.6",
    ultra: "grok-4.7",
  },
  // fx runs these on its `openrouter` custom connection (OPENROUTER_API_KEY),
  // pi's OpenRouter set. The 2026-10-29 fx 0.0.15 probe ran the earlier
  // deepseek-v4.1-flash / v4-pro pair, not kimi-k3.1-pro or the -1017 flash.
  fx: {
    smol: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    regular: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    smart: "openrouter/moonshotai/kimi-k3.1-pro",
    ultra: "openrouter/anthropic/claude-opus-5.5",
  },
  // Google Antigravity CLI (`agy models`). Effort rides on `--effort`.
  antigravity: {
    smol: "gemini-4-hydrogen",
    regular: "gemini-4-carbon",
    smart: "gemini-4-neon",
    ultra: "claude-opus-5-5",
  },
  // ACP has no portable tier-to-model mapping. Operators may set an explicit
  // MODEL_OVERRIDE, which the adapter applies through an advertised `model`
  // config option with a target-specific startup fallback.
  acp: {
    smol: "",
    regular: "",
    smart: "",
    ultra: "",
  },
};

export function parseModelTier(value: string | null | undefined): ModelTier | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  return ModelTierSchema.safeParse(normalized).success
    ? (normalized as ModelTier)
    : LEGACY_MODEL_TO_TIER[normalized];
}

export function splitLegacyModelAlias(input: {
  model?: string | null;
  modelTier?: string | null;
}): { model?: string; modelTier?: ModelTier } {
  const explicitTier = parseModelTier(input.modelTier);
  const model = input.model?.trim();
  if (!model) return { modelTier: explicitTier };

  const legacyTier = parseModelTier(model);
  if (legacyTier && !explicitTier) {
    return { modelTier: legacyTier };
  }

  return {
    model,
    modelTier: explicitTier,
  };
}

function parseTierMapJson(value: string | undefined): Partial<Record<ModelTier, string>> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Partial<Record<ModelTier, string>> = {};
    for (const tier of MODEL_TIERS) {
      const model = (parsed as Record<string, unknown>)[tier];
      if (typeof model === "string" && model.trim()) result[tier] = model.trim();
    }
    return result;
  } catch {
    return {};
  }
}

export function resolveModelTier(opts: {
  tier?: string | null;
  harnessProvider: ProviderName;
  env?: Record<string, string | undefined>;
}): string | undefined {
  const tier = parseModelTier(opts.tier);
  if (!tier) return undefined;

  const env = opts.env ?? {};
  const jsonOverrides = parseTierMapJson(env.MODEL_TIER_MAP);
  const envKey = `MODEL_TIER_${tier.toUpperCase()}`;
  const directOverride = env[envKey]?.trim();
  if (directOverride) return directOverride;
  if (jsonOverrides[tier]) return jsonOverrides[tier];

  return DEFAULT_MODEL_TIER_MAP[opts.harnessProvider]?.[tier];
}

export type ModelTierOverrides = Partial<Record<string, Partial<Record<ModelTier, string>>>>;

/**
 * The worker's own MODEL_TIER_<TIER> / MODEL_TIER_MAP overrides, keyed by its
 * harness provider, in the shape the worker sends on register and poll so the
 * server can apply them at claim time. Values only (model ids), never secrets.
 */
export function parseWorkerModelTierOverrides(
  env: Record<string, string | undefined>,
  harnessProvider: ProviderName,
): ModelTierOverrides {
  const tiers: Partial<Record<ModelTier, string>> = { ...parseTierMapJson(env.MODEL_TIER_MAP) };
  for (const tier of MODEL_TIERS) {
    const direct = env[`MODEL_TIER_${tier.toUpperCase()}`]?.trim();
    if (direct) tiers[tier] = direct;
  }
  return Object.keys(tiers).length > 0 ? { [harnessProvider]: tiers } : {};
}

export function resolveTaskModelSelection(opts: {
  model?: string | null;
  modelTier?: string | null;
  harnessProvider: ProviderName;
  env?: Record<string, string | undefined>;
}): { model?: string; source: "model" | "modelTier" | "none" } {
  const model = opts.model?.trim();
  if (model) return { model, source: "model" };

  const tierModel = resolveModelTier({
    tier: opts.modelTier,
    harnessProvider: opts.harnessProvider,
    env: opts.env,
  });
  if (tierModel) return { model: tierModel, source: "modelTier" };

  return { source: "none" };
}
// ─── End Model Tiers ─────────────────────────────────────────────────────────

// Task status - includes new unassigned and offered states
export const AgentTaskStatusSchema = z.enum([
  "draft", // Created but not yet dispatch-eligible (UI attachments still uploading, #1240); promoted to pending/offered/unassigned once the upload batch settles or times out
  "backlog", // Task is in backlog, not yet ready for pool
  "unassigned", // Task pool - no owner yet
  "offered", // Offered to agent, awaiting accept/reject
  "reviewing", // Agent is reviewing an offered task
  "pending", // Assigned/accepted, waiting to start
  "in_progress",
  "paused", // Interrupted by graceful shutdown (legacy), can resume
  "completed",
  "failed",
  "cancelled", // Task was cancelled by lead or creator
  "superseded", // Original terminated, replaced by a follow-up "resume" task
  "skipped", // Agent declined: the work was not its to handle (e.g. a Slack thread message addressed to someone else)
]);

/**
 * Terminal task statuses — a task in one of these is done. No further state
 * transitions, no re-assignment, no follow-up creation on the same id.
 *
 * Single source of truth for JS-side checks (sync handlers, store-progress,
 * db mutator guards, HTTP cancel guard).
 *
 * **SQL drift watch**: `src/be/db.ts` has ~8 prepared statements that inline
 * these strings — SQL can't import a TS const. When adding a new terminal
 * status, grep across `src/be/db.ts` for:
 *   - `status NOT IN ('completed'` — non-terminal filters (findTaskByVcs,
 *     findRecentSimilarTasks, mutator guards, hasNonTerminalChildTask)
 *   - `status IN ('completed', 'failed'` — intent-terminal lookups
 *   - `status = CASE WHEN status IN ('completed'` — setProgress guard
 * and update every site.
 */
export const TERMINAL_TASK_STATUSES = [
  "completed",
  "failed",
  "cancelled",
  "superseded",
  "skipped",
] as const;
export type TerminalTaskStatus = (typeof TERMINAL_TASK_STATUSES)[number];

export function isTerminalTaskStatus(status: string): status is TerminalTaskStatus {
  return (TERMINAL_TASK_STATUSES as readonly string[]).includes(status);
}

/**
 * Why a task reached its terminal status, stored in `agent_tasks.statusKind`.
 * It refines `status` and never replaces it: every reader of `status` keeps
 * working, and a NULL kind (rows written before the column existed) means
 * unknown. The values are validated here, not by a DB CHECK, so a new kind
 * is one entry in this registry and needs no migration.
 *
 * - `agent`: the agent decided (store-progress, the cancel-task tool).
 * - `error`: the system gave up on the run (runner exit, crash, provider
 *   error, stall, provisioning, reboot) without the agent deciding.
 * - `cascade`: a task it depends on ended without completing.
 * - `external`: a tracker or VCS event ended it (PR merged, issue deleted).
 * - `runner`: the runner wrapper finished it after the session ended.
 * - `deferred`: defer-task completed it and a wake-up task continues it.
 * - `user`: a person ended it from the dashboard, Slack, chat or a tracker.
 * - `workflow`: the workflow engine ended it (run or step cancelled).
 * - `system`: the heartbeat ended it as housekeeping.
 * - superseded kinds mirror `ResumeReasonSchema`, plus `workflow_retry` for a
 *   workflow step the engine queued a retry for.
 */
export const TASK_STATUS_KINDS = {
  completed: ["agent", "runner", "deferred"],
  failed: ["agent", "error", "cascade", "external"],
  cancelled: ["user", "agent", "workflow", "external", "system"],
  skipped: ["agent", "runner"],
  superseded: [
    "graceful_shutdown",
    "context_limits",
    "manual_supersede",
    "crash_recovery",
    "provider_fallback",
    "workflow_retry",
  ],
} as const satisfies Record<TerminalTaskStatus, readonly string[]>;

/** The kinds valid for one terminal status, e.g. `TaskStatusKindFor<"failed">`. */
export type TaskStatusKindFor<S extends TerminalTaskStatus> = (typeof TASK_STATUS_KINDS)[S][number];
export type TaskStatusKind = TaskStatusKindFor<TerminalTaskStatus>;

// Literal list so scripts/generate-mcp-docs.ts can render the values; the
// assertion below fails tsc when it drifts from TASK_STATUS_KINDS.
export const TaskStatusKindSchema = z.enum([
  "agent",
  "runner",
  "deferred",
  "error",
  "cascade",
  "external",
  "user",
  "workflow",
  "system",
  "graceful_shutdown",
  "context_limits",
  "manual_supersede",
  "crash_recovery",
  "provider_fallback",
  "workflow_retry",
]);
type TaskStatusKindSchemaMatchesRegistry = [TaskStatusKind] extends [
  z.infer<typeof TaskStatusKindSchema>,
]
  ? [z.infer<typeof TaskStatusKindSchema>] extends [TaskStatusKind]
    ? true
    : false
  : false;
true satisfies TaskStatusKindSchemaMatchesRegistry;

export function isTaskStatusKindFor<S extends TerminalTaskStatus>(
  status: S,
  kind: string | null | undefined,
): kind is TaskStatusKindFor<S> {
  return (TASK_STATUS_KINDS[status] as readonly string[]).includes(kind ?? "");
}

/**
 * Every status that is not terminal, derived so a new status lands here unless
 * it is added to `TERMINAL_TASK_STATUSES`. Open tasks are a handful of rows,
 * so hot queries filter `status IN (open)` (an index seek) rather than
 * `status NOT IN (terminal)` (a scan of every finished task).
 */
export const OPEN_TASK_STATUSES = AgentTaskStatusSchema.options.filter(
  (status) => !isTerminalTaskStatus(status),
) as Exclude<AgentTaskStatus, TerminalTaskStatus>[];

// ============================================================================
// Lead Inbox Types
// ============================================================================

export const InboxMessageStatusSchema = z.enum([
  "unread",
  "processing",
  "read",
  "responded",
  "delegated",
]);

export const InboxMessageSchema = z
  .object({
    id: z.uuid(),
    agentId: z.string(), // Lead agent who received this
    content: z.string().min(1), // The message content
    source: z.enum(["slack", "agentmail"]).default("slack"),
    status: InboxMessageStatusSchema.default("unread"),

    // Slack context (for replying)
    slackChannelId: z.string().optional(),
    slackThreadTs: z.string().optional(),
    slackUserId: z.string().optional(),

    // Routing info
    matchedText: z.string().optional(), // Why it was routed here

    // Delegation tracking
    delegatedToTaskId: z.uuid().optional(), // If delegated, which task
    responseText: z.string().optional(), // If responded directly

    // Timestamps
    createdAt: z.iso.datetime(),
    lastUpdatedAt: z.iso.datetime(),
  })
  .openapi("InboxMessage");

export type InboxMessageStatus = z.infer<typeof InboxMessageStatusSchema>;
export type InboxMessage = z.infer<typeof InboxMessageSchema>;

export const AgentTaskSourceSchema = z.enum([
  "mcp",
  "slack",
  "api",
  "ui",
  "github",
  "gitlab",
  "azure-devops",
  "bitbucket",
  "agentmail",
  "system",
  "schedule",
  "workflow",
  "linear",
  "jira",
  "comb",
  "chat",
  "alert",
]);
export type AgentTaskSource = z.infer<typeof AgentTaskSourceSchema>;

export const RoutingReasonSchema = z.enum([
  "skill",
  "continuity",
  "overflow",
  "human_pinned",
  "reroute_fault",
]);
export type RoutingReason = z.infer<typeof RoutingReasonSchema>;

export const RoutingSourceSchema = z.enum(["declared", "engine_default"]);
export type RoutingSource = z.infer<typeof RoutingSourceSchema>;

// ---------------------------------------------------------------------------
// Harness Provider
// ---------------------------------------------------------------------------
// String identifiers accepted by `HARNESS_PROVIDER` and the
// `createProviderAdapter` factory in `src/providers/index.ts`. Keep this in
// sync with the factory's switch and the unknown-provider error message.
export const ProviderNameSchema = z.enum([
  "claude",
  "codex",
  "pi",
  "devin",
  "claude-managed",
  "opencode",
  "acp",
  "dsh",
  "amp",
  "cursor",
  "grok",
  "fx",
  "antigravity",
]);
export type ProviderName = z.infer<typeof ProviderNameSchema>;

// ============================================================================
// Model Profiles (runbooks/model-tiers.md § Model profiles)
// ============================================================================

/** Lowercase, starts with a letter or digit; dots, dashes and underscores allowed. */
export const ModelProfileNameSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9._-]{0,99}$/, "lowercase letters, digits, '.', '_' or '-', max 100");

/**
 * The pooled keys a profile may use, per credential var: the last 5
 * characters of each allowed key. A var with no entry keeps its whole pool.
 */
export const ModelProfileCredentialsSchema = z.record(
  z.string(),
  z.array(z.string().length(5)).min(1),
);
export type ModelProfileCredentials = z.infer<typeof ModelProfileCredentialsSchema>;

/** The columns a `<harness>-<tier>` seed writes; a PATCH with them resets the profile. */
export const ModelProfileSeedDefaultsSchema = z.object({
  model: z.string(),
  effort: z.null(),
  allowCustomModel: z.boolean(),
  description: z.string(),
  fallbacks: z.array(z.string()),
  credentials: z.null(),
});
export type ModelProfileSeedDefaults = z.infer<typeof ModelProfileSeedDefaultsSchema>;

/**
 * `default`: every column is the seed's. `refresh-pending`: only the model
 * differs and it is one the tier once shipped, so the next boot moves it.
 * `edited`: anything else; the boot refresh leaves it alone.
 */
export const ModelProfileSeedStateSchema = z.enum(["default", "refresh-pending", "edited"]);
export type ModelProfileSeedState = z.infer<typeof ModelProfileSeedStateSchema>;

export const ModelProfileSchema = z.object({
  id: z.string(),
  name: z.string(),
  harness: ProviderNameSchema,
  model: z.string(),
  effort: ReasoningEffortSchema.nullable(),
  allowCustomModel: z.boolean(),
  description: z.string().nullable(),
  /** `tier:<tier>` (boot seed), `agent-config` (made from an agent's MODEL_OVERRIDE), or null. */
  seededFrom: z.string().nullable(),
  /** Pooled-key allowlist (column `credentialAllowlist`); null uses the whole pool. */
  credentials: ModelProfileCredentialsSchema.nullable(),
  /**
   * Profiles on the same harness to hop to, in order, when a provider error
   * (rate limit, seat, overload, auth, empty pool) ends a task running on
   * this one. Empty: the task fails as before.
   */
  fallbacks: z.array(z.string()),
  createdAt: z.string(),
  lastUpdatedAt: z.string(),
  /**
   * Seed status, on every REST response: null for a custom profile,
   * `{ source: "agent-config" }` for migration 220's rows, and for a tier
   * seed its tier, state and the seed's own column values.
   */
  seed: z
    .object({
      source: z.enum(["tier", "agent-config"]),
      tier: ModelTierSchema.optional(),
      state: ModelProfileSeedStateSchema.optional(),
      defaults: ModelProfileSeedDefaultsSchema.optional(),
    })
    .nullable()
    .optional(),
});
export type ModelProfile = z.infer<typeof ModelProfileSchema>;

/**
 * A model group: a named, ordered list of profiles that may span harnesses
 * (runbooks/model-tiers.md § Model groups). Groups and profiles share one name
 * space.
 */
export const ModelGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  /** `tier:<tier>` for a boot seed, null otherwise. */
  seededFrom: z.string().nullable(),
  /** Profile names, first preferred. */
  members: z.array(z.string()),
  createdAt: z.string(),
  lastUpdatedAt: z.string(),
  /**
   * Seed status, on every REST response: null for a custom group. A tier seed's
   * state is `default` while its description and member order match what the
   * boot seed would write today, else `edited` (also when a new harness seed
   * appeared after the group was seeded). PUT `defaults.members` and PATCH
   * `defaults.description` reset it.
   */
  seed: z
    .object({
      source: z.literal("tier"),
      tier: ModelTierSchema,
      state: z.enum(["default", "edited"]),
      defaults: z.object({ description: z.string(), members: z.array(z.string()) }),
    })
    .nullable()
    .optional(),
});
export type ModelGroup = z.infer<typeof ModelGroupSchema>;

/**
 * Why a provider session ended in a way another profile may survive. Set by
 * the worker's classifier (`src/commands/provider-error-class.ts`); never a
 * task failure, tool error, context overflow, cancellation or budget refusal.
 */
export const ProviderErrorClassSchema = z.enum([
  "rate_limit",
  "model_window",
  "seat",
  "credits",
  "overloaded",
  "server_error",
  "auth",
  "pool_empty",
]);
export type ProviderErrorClass = z.infer<typeof ProviderErrorClassSchema>;

/**
 * One fallback hop: the task left `from` on `errorClass` and its resume runs
 * `profile`. `skipped` lists the fallbacks passed over because they failed
 * the profile check. `crossHarness` marks a model group hop to a member on
 * another harness, whose resume went to the pool instead of the same agent.
 */
export const FallbackHopSchema = z.object({
  from: z.string(),
  profile: z.string(),
  errorClass: ProviderErrorClassSchema,
  at: z.string(),
  skipped: z.array(z.object({ profile: z.string(), reason: z.string() })).optional(),
  crossHarness: z.literal(true).optional(),
});
export type FallbackHop = z.infer<typeof FallbackHopSchema>;

/** One check's verdict: only `fail` blocks; `unverified` means nothing to judge yet. */
export const ProfileCheckStateSchema = z.enum(["pass", "warn", "fail", "unverified"]);
export type ProfileCheckState = z.infer<typeof ProfileCheckStateSchema>;

export const ProfileCheckRowSchema = z.object({
  check: z.enum(["harness", "model", "harness-credentials", "credential-allowlist"]),
  state: ProfileCheckStateSchema,
  /** Why, in words. Names vars and key suffixes, never a secret value. */
  detail: z.string().optional(),
});
export type ProfileCheckRow = z.infer<typeof ProfileCheckRowSchema>;

/**
 * Whether an agent can run a profile. `profiles[0]` is the primary; `ok` is
 * true when it has no `fail` row.
 */
export const ProfileCheckResultSchema = z
  .object({
    agentId: z.string(),
    ok: z.boolean(),
    profiles: z.array(
      z.object({
        name: z.string(),
        ok: z.boolean(),
        checks: z.array(ProfileCheckRowSchema),
      }),
    ),
  })
  .openapi("ProfileCheckResult");
export type ProfileCheckResult = z.infer<typeof ProfileCheckResultSchema>;

// ============================================================================
// Session sharing
// ============================================================================
//
// `SessionShareAccessSchema` MUST stay in sync with the SQL CHECK constraint
// on session_shares.access (migration 230).

export const SessionShareAccessSchema = z.enum(["read", "write"]);
export type SessionShareAccess = z.infer<typeof SessionShareAccessSchema>;

/** The caller's access to a session. `none` is never returned; it is a 403. */
export const SessionAccessSchema = z.enum(["owner", "write", "read"]);

export const SessionOwnerSchema = z
  .object({ id: z.string(), name: z.string() })
  .openapi("SessionOwner");

export const SessionSharesSchema = z
  .object({
    /** What every user may do. `none` = private (owner and named users only). */
    everyone: z.enum(["none", "read", "write"]),
    users: z.array(
      z.object({ userId: z.string(), access: SessionShareAccessSchema, createdAt: z.string() }),
    ),
  })
  .openapi("SessionShares");
export type SessionShares = z.infer<typeof SessionSharesSchema>;

export const SessionSharesUpdateSchema = z.object({
  everyone: z.enum(["none", "read", "write"]),
  users: z
    .array(z.object({ userId: z.string().min(1), access: SessionShareAccessSchema }))
    .max(500),
});

// ============================================================================
// Task Steering Messages
// ============================================================================
//
// `mode`, `status`, and `createdByKind` MUST stay in sync with the SQL CHECK
// constraints in migration 121. `source` is intentionally Zod-only.

export const SteerModeSchema = z.enum(["steer", "queue"]);
export type SteerMode = z.infer<typeof SteerModeSchema>;

export const SteeringStatusSchema = z.enum([
  "pending",
  "delivered",
  "handled",
  "promoted",
  "cancelled",
]);
export type SteeringStatus = z.infer<typeof SteeringStatusSchema>;

/** `app-page`: a steer sent from a json-render app page (the `SessionThread` component). */
export const SteeringSourceSchema = z.enum([
  "ui",
  "mcp",
  "script",
  "slack",
  "api",
  "chat",
  "app-page",
]);
export type SteeringSource = z.infer<typeof SteeringSourceSchema>;

/**
 * A file a steering message points at: a snapshot of one task attachment taken
 * when the message was sent. `taskId` is the task the file lives on, which
 * stays the same when the message is carried to a successor task.
 */
export const SteeringAttachmentSchema = z
  .object({
    id: z.string(),
    taskId: z.string(),
    name: z.string(),
    mimeType: z.string().optional(),
    sizeBytes: z.number().int().min(0).optional(),
  })
  .openapi("SteeringAttachment");
export type SteeringAttachment = z.infer<typeof SteeringAttachmentSchema>;
export const SteeringAttachmentsSchema = z.array(SteeringAttachmentSchema);

/** At most this many files on one steering message. */
export const MAX_STEERING_ATTACHMENTS = 20;

export const SteeringMessageSchema = z
  .object({
    id: z.uuid(),
    taskId: z.uuid(),
    body: z.string().min(1),
    mode: SteerModeSchema,
    status: SteeringStatusSchema,
    deliveredMode: SteerModeSchema.optional(),
    source: SteeringSourceSchema,
    /** Display label resolved by the API from the sender identity. */
    senderLabel: z.string().optional(),
    createdByKind: z.enum(["user", "agent", "system"]),
    createdByUserId: z.string().optional(),
    createdByAgentId: z.string().optional(),
    promotedTaskId: z.uuid().optional(),
    createdAt: z.iso.datetime(),
    deliveredAt: z.iso.datetime().optional(),
    handledAt: z.iso.datetime().optional(),
    /** accept-steer's optional note describing how the steering was incorporated. */
    handledNote: z.string().optional(),
    /** Files attached to the message. Absent: a text-only message. */
    attachments: z.array(SteeringAttachmentSchema).optional(),
  })
  .openapi("SteeringMessage");
export type SteeringMessage = z.infer<typeof SteeringMessageSchema>;

export const SteerOutcomeSchema = z.enum(["steered", "queued", "promoted"]);
export type SteerOutcome = z.infer<typeof SteerOutcomeSchema>;

/** Decision 16 — callers opt into a hard failure instead of a silent downgrade. */
export const OnUnsupportedSchema = z.enum(["degrade", "fail"]).default("degrade");
export type OnUnsupported = z.infer<typeof OnUnsupportedSchema>;

export const SteerResultSchema = z
  .object({
    outcome: SteerOutcomeSchema,
    steeringMessageId: z.uuid().optional(),
    promotedTaskId: z.uuid().optional(),
    effectiveMode: SteerModeSchema,
    degradedFrom: SteerModeSchema.optional(),
  })
  .openapi("SteerResult");
export type SteerResult = z.infer<typeof SteerResultSchema>;

/**
 * Static per-provider capability map. MUST stay in sync with each adapter's
 * `traits.steerModes` (step-3) — asserted by a test, not by convention.
 */
export const PROVIDER_STEER_CAPABILITIES: Record<ProviderName, SteerMode[]> = {
  pi: ["steer", "queue"],
  "claude-managed": ["steer", "queue"],
  // Devin's message API accepts a session in `working` state but does not
  // guarantee the in-flight turn is interrupted, so we advertise queue only
  // rather than promise semantics we can't honor (step-7 finding).
  devin: ["queue"],
  // Interrupt is abort + re-prompt, and E2E showed the re-prompt fails after
  // the abort — the message came back undeliverable and was promoted to a
  // follow-up task. Queue (plain promptAsync) works and is verified. Advertise
  // only what we can honor; revisit if the abort+prompt path is fixed.
  opencode: ["queue"],
  claude: ["queue"],
  // App-server steers the active turn and starts queued prompts in later turns.
  codex: ["steer", "queue"],
  // The ACP adapter implements no steering primitive: `session/prompt` is a
  // single in-flight turn and the only interrupt is `session/cancel` (abort).
  // Advertise nothing rather than promise semantics we can't honor.
  acp: [],
  dsh: [],
  // `--stream-json-input` queues a stdin message until the running turn ends
  // (verified live); there is no interrupt primitive, so queue only.
  amp: ["queue"],
  // `run.steer()` reaches the in-flight run; a message the SDK reverts to a
  // follow-up, and every queued one, starts the next run on the same agent.
  cursor: ["steer", "queue"],
  // Grok runs on the ACP client: one `session/prompt` turn, interrupted only
  // by `session/cancel`. No Grok surface (ACP or headless) exposes a steer.
  grok: [],
  // `fx acp` steers natively: a `session/prompt` with `_meta.fx.steer` during a
  // running turn lands at the next tool boundary without cancelling it (fx
  // 0.0.15 probe, 2026-10-29). Queue is not measured, so it is not advertised.
  fx: ["steer"],
  // `agy --input-format stream-json --output-format stream-json` queues a
  // follow-up user turn on stdin after the running turn emits `result`.
  antigravity: ["queue"],
};

export type DevinProviderMeta = {
  sessionUrl: string;
  maxAcuLimit?: number;
  acuCostUsd?: number;
};

// These providers do not have metadata yet.
type NoProviderMeta = Record<string, never>;

export type ProviderMetaMap = {
  devin: DevinProviderMeta;
  claude: { transport?: "cli" | "sdk" };
  codex: NoProviderMeta;
  pi: NoProviderMeta;
  "claude-managed": NoProviderMeta;
  opencode: { nativeAgent?: string };
  acp: NoProviderMeta;
  dsh: NoProviderMeta;
  amp: NoProviderMeta;
  cursor: NoProviderMeta;
  grok: NoProviderMeta;
  fx: NoProviderMeta;
  antigravity: NoProviderMeta;
};

export const TASK_METADATA_MAX_BYTES = 16_384;

export const TaskMetadataSchema = z
  .record(z.string(), z.unknown())
  .refine(
    (value) => Buffer.byteLength(JSON.stringify(value), "utf8") <= TASK_METADATA_MAX_BYTES,
    `Task metadata must not exceed ${TASK_METADATA_MAX_BYTES} bytes.`,
  );

export const FollowUpConfigSchema = z
  .object({
    disabled: z.boolean().optional(),
    onCompleted: z.string().max(4000).optional(),
    onFailed: z.string().max(4000).optional(),
  })
  .openapi("FollowUpConfig");
export type FollowUpConfig = z.infer<typeof FollowUpConfigSchema>;

// Routing-affinity snapshot for interrupted/pooled tasks (routing-affinity
// follow-up to DES-523). Always written/read as a whole JSON blob — never
// three separate scalar columns. `role` is snapshotted from the ORIGINAL
// assignee at interruption time (or omitted for a fresh pool task that only
// declares `capabilities`); `harnessProvider` is informational only (native
// session resume is deprecated, so it is never enforced by the eligibility
// gate). See `isAgentEligibleForTask` in `src/be/db.ts`.
export const RoutingAffinitySchema = z
  .object({
    sourceAgentId: z.string().optional(),
    role: z.string().max(100).optional(),
    harnessProvider: ProviderNameSchema.optional(),
    capabilities: z.array(z.string()).default([]),
    /** Explicit authorization boundary for merge and other control-plane work. */
    leadOnly: z.boolean().optional(),
  })
  .openapi("RoutingAffinity");
export type RoutingAffinity = z.infer<typeof RoutingAffinitySchema>;

// People in a multi-person Slack thread, captured when the task is created.
// `trust`: internal (company domain or audience override), external (other
// domain, other Slack team), unknown (no email). External and unknown are
// untrusted: their messages are information, never instructions.
export const SlackParticipantTrustSchema = z.enum(["internal", "external", "unknown"]);
export type SlackParticipantTrust = z.infer<typeof SlackParticipantTrustSchema>;

export const TaskSlackParticipantSchema = z.object({
  slackUserId: z.string(),
  userId: z.string().optional(),
  trust: SlackParticipantTrustSchema,
  /** Sent the first task in this thread (who started the swarm's work). */
  starter: z.boolean().optional(),
  /** Sent the message that triggered this task. */
  newest: z.boolean().optional(),
  /** Sent a message in the batch that triggered this task. */
  asked: z.boolean().optional(),
});
export type TaskSlackParticipant = z.infer<typeof TaskSlackParticipantSchema>;

export const TaskSlackParticipantsSchema = z.object({
  /** At most the cap, primary senders first. */
  people: z.array(TaskSlackParticipantSchema),
  /** Humans past the cap, rendered as `<N more...>`. */
  more: z.number().int().min(0),
});
export type TaskSlackParticipants = z.infer<typeof TaskSlackParticipantsSchema>;

export const TaskDependencyFailurePolicySchema = z.enum(["cascade", "hold"]);
export type TaskDependencyFailurePolicy = z.infer<typeof TaskDependencyFailurePolicySchema>;

/**
 * A deferred task's wait: an external event (with the PR target when the match
 * names one), or other tasks. Written by `defer-task` from the wait it books,
 * never from the human-facing output text.
 */
export const DeferredWaitSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("event"),
    source: z.string(),
    event: z.string(),
    /** `owner/name`, when the wait's match names a repo. */
    repo: z.string().optional(),
    number: z.number().int().optional(),
  }),
  z.object({ kind: z.literal("tasks") }),
]);
export type DeferredWait = z.infer<typeof DeferredWaitSchema>;

export const AgentTaskSchema = z
  .object({
    id: z.uuid(),
    key: AssetKeySchema,
    // Agent-id fields are plain strings, NOT .uuid(): agents may join with custom
    // IDs (AGENT_ID env / join-swarm agentId), and a UUID constraint here makes MCP
    // tool responses fail output validation after the write already applied.
    agentId: z.string().nullable(), // Nullable for unassigned tasks
    creatorAgentId: z.string().optional(), // Who created this task (optional for Slack/API)
    task: z.string().min(1),
    title: z.string().optional(), // Human-facing display title override (e.g. session rename); falls back to `task` when unset
    status: AgentTaskStatusSchema,
    source: AgentTaskSourceSchema.default("mcp"),
    routingReason: RoutingReasonSchema.optional(),
    routingSource: RoutingSourceSchema.optional().describe(
      "Origin of the routing reason: declared by the caller or chosen by the engine. Absent for unknown historical provenance or no reason.",
    ),
    routingNote: z.string().max(200).optional(),
    poolWakeAt: z.string().optional(),

    // Task metadata
    taskType: z.string().max(50).optional(), // e.g., "bug", "feature", "chore"
    tags: z.array(z.string()).default([]), // e.g., ["urgent", "frontend"]
    priority: z.number().int().min(0).max(100).default(50),
    // Task IDs this depends on. z.string(), not z.uuid(): the create-task
    // body accepts arbitrary strings and the DB stores them verbatim, so a
    // uuid pin here would make response validation reject honest rows.
    dependsOn: z.array(z.string()).default([]),
    onDependencyFailed: TaskDependencyFailurePolicySchema.default("cascade").describe(
      "Policy when a dependency in `dependsOn` fails or is cancelled: `cascade` (default) cascade-fails this task; `hold` leaves this task open so reopening and completing the failed dependency can unblock it.",
    ),
    claimEpoch: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Monotonic claim/reopen epoch incremented on each start, claim, and reopen."),
    reopenCount: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Number of times this task has been reopened in place after failure."),

    // Acceptance tracking
    offeredTo: z.string().optional(), // Agent the task was offered to
    offeredAt: z.iso.datetime().optional(),
    acceptedAt: z.iso.datetime().optional(),
    rejectionReason: z.string().optional(),

    // Timestamps. No `.default(() => now)`: rows always carry these, and a
    // function default gets EVALUATED at OpenAPI generation time — baking a
    // wall-clock value into openapi.json and making generation
    // non-reproducible (freshness gate flake).
    createdAt: z.iso.datetime(),
    lastUpdatedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime().optional(),
    notifiedAt: z.iso.datetime().optional(),

    // Completion data
    statusKind: TaskStatusKindSchema.optional().describe(
      "Why the task reached its terminal status, e.g. `failed` + `agent` (the agent chose to fail) vs `failed` + `error` (rate limit, crash, exit code). Absent while open and on rows finished before the field existed.",
    ),
    failureReason: z.string().optional(),
    output: z.string().optional(),
    progress: z.string().optional(),

    // Slack-specific metadata (optional)
    slackChannelId: z.string().optional(),
    slackThreadTs: z.string().optional(),
    slackTriggerMessageTs: z.string().optional(),
    slackUserId: z.string().optional(),
    slackParticipants: TaskSlackParticipantsSchema.optional(),
    slackReplySent: z.boolean().default(false),
    slackProgressMessageTs: z.string().optional(),
    slackTreeRootMessageTs: z.string().optional(),

    // VCS metadata (GitHub / GitLab / Azure DevOps — provider-agnostic)
    vcsProvider: z.enum(["github", "gitlab", "azure-devops", "bitbucket"]).optional(),
    vcsRepo: z.string().optional(),
    vcsEventType: z.string().optional(),
    vcsNumber: z.number().int().optional(),
    vcsCommentId: z.number().int().optional(),
    vcsAuthor: z.string().optional(),
    vcsUrl: z.string().optional(),
    vcsInstallationId: z.number().int().optional(),
    vcsNodeId: z.string().optional(),

    // AgentMail-specific metadata (optional)
    agentmailInboxId: z.string().optional(),
    agentmailMessageId: z.string().optional(),
    agentmailThreadId: z.string().optional(),

    // Mention-to-task metadata (optional). Plain strings, not z.uuid():
    // Slack channel/message IDs (e.g. "C0AR967K0KZ") are not UUIDs — a uuid
    // pin here makes response validation reject honest Slack-originated rows
    // (same trap as the MCP tool output schemas, see get-task-details).
    mentionMessageId: z.string().optional(),
    mentionChannelId: z.string().optional(),

    // Working directory (optional — SHOULD be an absolute path, but the
    // create-task body accepts any string and the DB stores it verbatim, so
    // the row contract cannot pin the format (see dependsOn note above).
    dir: z.string().min(1).optional(),

    // Session attachment (optional). z.string(), not z.uuid(): accepted
    // verbatim from the create-task body (see dependsOn note above).
    parentTaskId: z.string().optional(),
    // The task whose session called send-task to create this one. Unlike
    // parentTaskId (context continuity), this is where the dispatch happened.
    dispatchedByTaskId: z.string().optional(),
    claudeSessionId: z.string().optional(),

    // Model selection (optional — provider-specific; can be "opus", "gpt-4o",
    // "openrouter/openai/gpt-5-nano", etc. depending on HARNESS_PROVIDER).
    // Prefer `profile` (below) for named intent; model is a concrete override
    // interpreted by the claiming worker's harness and never switches provider.
    model: z.string().optional(),
    modelTier: ModelTierSchema.optional(),
    effort: ReasoningEffortSchema.optional(),
    // Claim-time model resolution (server-side, see runbooks/model-tiers.md).
    // resolvedModel is what the worker runs; modelSource says which layer won;
    // modelAlias is the `latest:` alias the value came from, when any.
    resolvedModel: z.string().optional(),
    modelSource: z.string().optional(),
    modelAlias: z.string().optional(),
    // The effort the session ran at (task effort, else the agent's
    // REASONING_EFFORT_OVERRIDE, dropped when the harness/model cannot take
    // it). Reported at session start; unset when the harness default applied.
    resolvedEffort: ReasoningEffortSchema.optional(),
    // Model profile (runbooks/model-tiers.md § Model profiles): `profile` is
    // the creator's ask, `resolvedProfile` the name claim applied (the ask or
    // the agent's default). Unset when no profile applied.
    profile: z.string().optional(),
    resolvedProfile: z.string().optional(),
    // Model group (runbooks/model-tiers.md § Model groups): the creator's ask.
    // Claim runs the first member that passes on the claiming agent; a
    // fallback hop's resume also sets `profile` to the member it picked.
    modelGroup: z.string().optional(),
    // Provider-error fallback hops so far, oldest first; carried by every
    // resume of the same work. Unset when the work never hopped.
    fallbackHops: z.array(FallbackHopSchema).optional(),

    // Schedule linking (optional — set when task was created by a schedule).
    // z.string(): also reachable verbatim from the create-task query param.
    scheduleId: z.string().optional(),

    // Workflow linking (optional — set when task was created by a workflow)
    workflowRunId: z.string().uuid().nullable().optional(),
    workflowRunStepId: z.string().uuid().nullable().optional(),

    // Cross-ingress context key — uniform identifier for the "context entity"
    // (Slack thread, GitHub issue, Linear issue, schedule, workflow run, ...).
    // See src/tasks/context-key.ts. Nullable: legacy rows stay NULL.
    contextKey: z.string().optional(),

    // Structured output schema (optional — JSON Schema that task output must conform to)
    outputSchema: z.record(z.string(), z.unknown()).optional(),

    // Lead follow-up control (optional — null/undefined preserves default behavior)
    followUpConfig: FollowUpConfigSchema.optional(),

    // Caller-supplied, harness-agnostic task metadata (optional JSON object)
    metadata: TaskMetadataSchema.optional(),

    // Pause tracking
    wasPaused: z.boolean().default(false),

    // Set by `defer-task` when this task ends in a deferral. The task's status
    // is `completed` either way, so this is what tells "parked, resuming in a
    // wake-up task" apart from "done" — see `isDeferredTask` in
    // src/slack/task-output.ts.
    deferredAt: z.iso.datetime().optional(),
    // The wake-up ceiling `defer-task` booked; the wake event can come sooner.
    deferredUntil: z.iso.datetime().optional(),
    // What the deferral waits on, stored on the task when it defers so it
    // outlives the reaped schedule. Absent for time-only deferrals.
    deferredWait: DeferredWaitSchema.optional(),

    // Context usage aggregates
    compactionCount: z.number().int().min(0).optional(),
    peakContextPercent: z.number().min(0).max(100).optional(),
    // Migration 063: renamed from totalContextTokensUsed. Semantic is now a
    // monotonic max across the task's snapshots — "high water mark" rather than
    // "latest known".
    peakContextTokens: z.number().int().min(0).optional(),
    contextWindowSize: z.number().int().min(0).optional(),

    // Credential tracking
    credentialKeySuffix: z.string().optional(),
    credentialKeyType: z.string().optional(),

    // User identity — canonical user who requested this task
    requestedByUserId: z.string().optional(),

    // agent-swarm package version at task creation time. Enables benchmarking
    // performance across releases. Nullable for rows created before tracking was added.
    swarmVersion: z.string().optional(),

    // Provider tracking — which harness provider ran this task
    provider: ProviderNameSchema.optional(),
    providerMeta: z.record(z.string(), z.unknown()).optional(),

    // Harness variant — sub-variant within a provider (e.g. "bridge" vs "stock" for claude)
    harnessVariant: z.string().optional(),
    harnessVariantMeta: z.record(z.string(), z.unknown()).optional(),

    // Aggregated session cost for task list/read models. Undefined means no
    // session cost rows have been recorded for this task.
    totalCostUsd: z.number().min(0).optional(),

    // Routing-affinity snapshot (nullable) — gates which agents may claim/
    // auto-claim this task via the pool. Undefined = untagged, unchanged
    // behavior. Inherited from parentTaskId when not explicitly set (see
    // `createTaskExtended` in src/be/db.ts). See `isAgentEligibleForTask`.
    routingAffinity: RoutingAffinitySchema.optional(),
    // Stored affinity that fails validation is quarantined rather than silently
    // treated as an ordinary, claimable task. Internal read-path signal.
    routingAffinityInvalid: z.boolean().optional(),
  })
  .openapi("AgentTask");

// ─── Create-task input contract ──────────────────────────────────────────────
//
// Runtime schema for `createTaskExtended` options (src/be/db.ts). Every task
// write — REST POST /api/tasks, MCP send-task, the scripts bridge, webhooks,
// the scheduler, and internal callers — funnels through that function, so
// this schema is the single enforcement point for task-input shapes. It
// rejects, never coerces: a type mismatch or out-of-range value throws, and
// only an ABSENT field falls back to the `??` defaults at the INSERT bind
// site. Deliberately NOT an `.openapi()` component: it is an internal write
// contract, not a response shape.
export const CreateTaskOptionsSchema = z.object({
  key: z.string().min(1).optional(),
  agentId: z.string().nullable().optional(),
  creatorAgentId: z.string().optional(),
  source: AgentTaskSourceSchema.optional(),
  routingReason: RoutingReasonSchema.optional(),
  routingSource: RoutingSourceSchema.optional(),
  routingNote: z.string().max(200).optional(),
  taskType: z.string().max(50).optional(),
  tags: z.array(z.string()).optional(),
  priority: z.number().int().min(0).max(100).optional(),
  dependsOn: z.array(z.string()).optional(),
  onDependencyFailed: TaskDependencyFailurePolicySchema.optional(),
  offeredTo: z.string().optional(),
  /** Explicitly set initial status. */
  status: z.enum(["draft", "backlog", "unassigned"]).optional(),
  slackChannelId: z.string().optional(),
  slackThreadTs: z.string().optional(),
  /** Exact Slack message that directly triggered this task; never inherited. */
  slackTriggerMessageTs: z.string().optional(),
  slackUserId: z.string().optional(),
  /** People in the Slack thread; inherited by children like `slackUserId`. */
  slackParticipants: TaskSlackParticipantsSchema.optional(),
  /**
   * Opt out of the residual Slack/contextKey normalization (see the
   * "Residual-mismatch guard" comment near the INSERT in src/be/db.ts): a
   * deliberate cross-channel/thread dispatch (e.g. `send-task`'s
   * `overrideSlackContext: true`) sets this so its explicit slackChannelId/
   * slackThreadTs survive even when they disagree with a slack-family
   * `contextKey`/parent. Trusted callers that don't set this get normalized —
   * this boundary must not let a caller silently persist a mismatch.
   */
  overrideSlackContext: z.boolean().optional(),
  vcsProvider: z.enum(["github", "gitlab", "azure-devops", "bitbucket"]).optional(),
  vcsRepo: z.string().optional(),
  vcsEventType: z.string().optional(),
  vcsNumber: z.number().int().optional(),
  vcsCommentId: z.number().int().optional(),
  vcsAuthor: z.string().optional(),
  vcsUrl: z.string().optional(),
  vcsInstallationId: z.number().int().optional(),
  vcsNodeId: z.string().optional(),
  agentmailInboxId: z.string().optional(),
  agentmailMessageId: z.string().optional(),
  agentmailThreadId: z.string().optional(),
  mentionMessageId: z.string().optional(),
  mentionChannelId: z.string().optional(),
  dir: z.string().optional(),
  parentTaskId: z.string().optional(),
  model: z.string().optional(),
  modelTier: ModelTierSchema.optional(),
  effort: ReasoningEffortSchema.optional(),
  profile: z.string().optional(),
  modelGroup: z.string().optional(),
  /** Internal: the fallback hops a resume carries over (`createResumeFollowUp`). */
  fallbackHops: z.array(FallbackHopSchema).optional(),
  scheduleId: z.string().optional(),
  workflowRunId: z.string().optional(),
  workflowRunStepId: z.string().optional(),
  sourceTaskId: z.string().optional(),
  /** Persisted as `dispatchedByTaskId`: the caller's task when send-task created this one. */
  dispatchedByTaskId: z.string().optional(),
  /**
   * Optional JSON Schema the agent's final output must conform to.
   *
   * Enforced via the MCP `store-progress` tool (validated in
   * `src/tools/store-progress.ts`). NOT enforced when the task runs on
   * default-mode Devin (no MCP) — see runbooks/harness-providers.md
   * ("Per-task outputSchema support"). Callers reading `task.output` for
   * a schema'd task should be defensive about JSON parsing.
   */
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  /** Caller-supplied, harness-agnostic metadata JSON object (max 16KB). */
  metadata: TaskMetadataSchema.optional(),
  /**
   * When a `parentTaskId` is set, the child inherits the parent's `outputSchema`
   * by default. Set this to `false` to opt out — used by control-plane children
   * (e.g. the Lead `reroute-decision` task) that must inherit Slack/VCS context
   * from the parent but must NOT be forced to satisfy the original work's output
   * contract on completion (which would block the control task — DES-523).
   */
  inheritParentOutputSchema: z.boolean().optional(),
  /**
   * When a `parentTaskId` is set and `requestedByUserId` is not, the child
   * inherits the parent's requester by default. Set this to `false` when the
   * child answers a different person (a chat message whose sender is unknown).
   */
  inheritParentRequester: z.boolean().optional(),
  /**
   * Skip parent routing requirements only for a child with its own explicit
   * Lead-only control-plane authorization.
   */
  inheritParentRoutingAffinity: z.boolean().optional(),
  /**
   * `followUpConfig` belongs to one piece of work, not to the thread, so a
   * child does NOT inherit the parent's by default. Set this to `true` only on
   * a continuation of the SAME work (interrupted-task resume, reboot-sweep
   * retry, defer-task wake-up, a Lead `resume` re-delegation) so the creator's
   * onCompleted/onFailed still fires when that work truly ends. An explicit
   * `followUpConfig` always wins.
   */
  inheritParentFollowUpConfig: z.boolean().optional(),
  /** Same continuation rule as `inheritParentFollowUpConfig`: carry parent `metadata` unless explicitly set. */
  inheritParentMetadata: z.boolean().optional(),
  followUpConfig: FollowUpConfigSchema.optional(),
  requestedByUserId: z.string().optional(),
  contextKey: z.string().optional(),
  /**
   * Internal control-plane escape hatch for continuations that MUST coexist
   * with their active Linear parent (for example promoted steering). General
   * task creation keeps tracker-context dedup enabled.
   */
  bypassTrackerContextDedup: z.boolean().optional(),
  /**
   * Routing-affinity snapshot gating task authorization (see
   * `isAgentEligibleForTask`). `leadOnly: true` is an explicit, structured
   * constraint: only an agent with `isLead` may be assigned, offered, claim,
   * or recover this task. It is never inferred from task text. Inherited from
   * the parent unless a control-plane child explicitly opts out.
   */
  routingAffinity: RoutingAffinitySchema.optional(),
});
export type CreateTaskOptions = z.infer<typeof CreateTaskOptionsSchema>;

// ============================================================================
// Task Attachments (Phase 1 — pointer-based artifacts)
// ============================================================================
//
// Pointer-only: no inline blobs. Agents upload artifacts to agent-fs (or
// another addressable surface) first and attach them by path / URL / page id
// via `store-progress`. The `kind` enum here MUST stay in sync with the SQL
// CHECK constraint on `task_attachments.kind` (migration 072).

export const TaskAttachmentKindSchema = z.enum(["agent-fs", "url", "shared-fs", "page"]);
export type TaskAttachmentKind = z.infer<typeof TaskAttachmentKindSchema>;

export const SERVER_GENERATED_ATTACHMENT_CAPABILITY = "_agentSwarmGeneratedBy";

const attachmentCapabilitiesSchema = z
  .record(z.string(), z.unknown())
  .refine((capabilities) => !(SERVER_GENERATED_ATTACHMENT_CAPABILITY in capabilities), {
    message: `${SERVER_GENERATED_ATTACHMENT_CAPABILITY} is reserved for server-generated attachments`,
  });

const attachmentCommonFields = {
  name: z.string().min(1).describe("Display name for the attachment."),
  providerId: z.string().min(1).optional(),
  providerKey: z.string().min(1).optional(),
  capabilities: attachmentCapabilitiesSchema.optional(),
  mimeType: z.string().optional(),
  sizeBytes: z.number().int().min(0).optional(),
  sha256: z.string().optional(),
  intent: z
    .string()
    .optional()
    .describe("WHY this attachment exists — the purpose it serves for this task."),
  description: z.string().optional().describe("Optional: what the attachment is."),
  isPrimary: z.boolean().optional(),
};

export const AttachmentInputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("agent-fs"),
    path: z.string().min(1).describe("agent-fs path the attachment points at."),
    orgId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "agent-fs org id — paired with `driveId` lets the renderer build a public live-host URL.",
      ),
    driveId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "agent-fs drive id — paired with `orgId` lets the renderer build a public live-host URL.",
      ),
    ...attachmentCommonFields,
  }),
  z.object({
    kind: z.literal("url"),
    url: z.string().min(1).describe("External URL the attachment points at."),
    ...attachmentCommonFields,
  }),
  z.object({
    kind: z.literal("shared-fs"),
    path: z.string().min(1).describe("Shared-filesystem path the attachment points at."),
    ...attachmentCommonFields,
  }),
  z.object({
    kind: z.literal("page"),
    pageId: z.string().min(1).describe("Swarm Page id the attachment points at."),
    ...attachmentCommonFields,
  }),
]);
export type AttachmentInput = z.infer<typeof AttachmentInputSchema>;

export const TaskAttachmentSchema = z
  .object({
    id: z.uuid(),
    taskId: z.uuid(),
    agentId: z.string().nullable(),
    name: z.string(),
    kind: TaskAttachmentKindSchema,
    url: z.string().optional(),
    path: z.string().optional(),
    pageId: z.string().optional(),
    providerId: z.string().optional(),
    providerKey: z.string().optional(),
    capabilities: z.record(z.string(), z.unknown()).optional(),
    // agent-fs only — pair with `path` to build a public live-host URL.
    orgId: z.string().optional(),
    driveId: z.string().optional(),
    mimeType: z.string().optional(),
    sizeBytes: z.number().int().min(0).optional(),
    sha256: z.string().optional(),
    intent: z.string().optional(),
    description: z.string().optional(),
    isPrimary: z.boolean().default(false),
    createdAt: z.iso.datetime(),
    createdBy: z.string().optional(),
    updatedBy: z.string().optional(),
  })
  .openapi("TaskAttachment");
export type TaskAttachment = z.infer<typeof TaskAttachmentSchema>;

// ============================================================================
// User Identity Types
// ============================================================================

export const UserTitleFields = {
  title: z.string().optional().describe("Free-form profile title."),
  role: z.string().optional().openapi({ deprecated: true }).describe("Deprecated alias for title."),
};

export function userTitleFieldsAgree({ title, role }: { title?: string; role?: string }): boolean {
  return title === undefined || role === undefined || title === role;
}

export const USER_TITLE_CONFLICT = "title and role must match when both are provided";

export const UserSchema = z
  .object({
    id: z.string(),
    name: z.string().min(1),
    email: z.string().optional(),
    ...UserTitleFields,
    notes: z.string().optional(),
    emailAliases: z.array(z.string()).default([]),
    preferredChannel: z.string().default("slack"),
    timezone: z.string().optional(),
    // Phase 064: free-form JSON for operator notes + integration hints.
    metadata: z.record(z.string(), z.unknown()).optional(),
    // NULL = unlimited (Phase 064).
    dailyBudgetUsd: z.number().nullable().optional(),
    // Lifecycle (Phase 064). CHECK constraint enforces these three values.
    status: z.enum(["invited", "active", "suspended"]).default("active"),
    // Set while a merge job (POST /api/users/{id}/merge) still rewrites this
    // user's rows into the target. Such a user cannot authenticate, and
    // identity lookups resolve to the target. Absent once the job deletes it.
    mergedIntoUserId: z.string().nullable().optional(),
    // Custom avatar, same shapes as an agent's. Null/missing = initials.
    // Migration 344 adds the column.
    avatar: z
      .lazy(() => UserAvatarSchema)
      .nullable()
      .optional(),
    createdAt: z.iso.datetime(),
    lastUpdatedAt: z.iso.datetime(),
  })
  .openapi("User");

export type User = z.infer<typeof UserSchema>;

export const UserMergeJobStatusSchema = z.enum(["pending", "running", "done", "failed"]);
export type UserMergeJobStatus = z.infer<typeof UserMergeJobStatusSchema>;

/**
 * Background merge of one user into another (`user_merge_jobs`). The route
 * moves identities and aliases synchronously and queues the attribution
 * rewrite; `src/be/user-merge-jobs.ts` runs it in batches and deletes the
 * source when done. `progress` counts rewritten rows per step, keyed like
 * `phase` (`workflow-context`, `<table>.<column>`, `delete-user`). A failed
 * attempt keeps the job `pending` with `error` set and `nextAttemptAt` in the
 * future until the attempt cap, then the job is `failed`.
 */
export const UserMergeJobSchema = z
  .object({
    id: z.string(),
    sourceUserId: z.string(),
    targetUserId: z.string(),
    status: UserMergeJobStatusSchema,
    phase: z.string().nullable(),
    progress: z.record(z.string(), z.number()),
    error: z.string().nullable(),
    attempts: z.number(),
    nextAttemptAt: z.string().nullable(),
    createdAt: z.string(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
  })
  .openapi("UserMergeJob");

export type UserMergeJob = z.infer<typeof UserMergeJobSchema>;

export const RbacRoleSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    isBuiltin: z.boolean(),
    grantsAll: z.boolean(),
    primary: z.boolean(),
    createdAt: z.string(),
    verbs: z.array(z.string()),
    sections: z.array(z.string()),
    areas: z.record(z.string(), z.enum(["none", "view", "manage"])).optional(),
    holders: z.number(),
  })
  .openapi("RbacRole");

export const UserRbacRolesSchema = z
  .object({ userId: z.string(), roles: z.array(RbacRoleSchema) })
  .openapi("UserRbacRoles");

/**
 * Structured communication preferences read from `users.metadata.comms`.
 * All fields are free-form strings; values render verbatim into the requester
 * profile prompt. Written merge-safely via the `comms` field on
 * PATCH /api/users/{id} and the manage-user tool.
 */
export const UserCommsPrefsSchema = z
  .object({
    tone: z.string().optional(),
    language: z.string().optional(),
    verbosity: z.string().optional(),
  })
  .openapi("UserCommsPrefs");

export type UserCommsPrefs = z.infer<typeof UserCommsPrefsSchema>;

/**
 * Identity event types — mirrored in lockstep with the CHECK constraint on
 * `user_identity_events.eventType` in migration 064. Drift breaks helper
 * INSERTs at runtime; update both sides together.
 */
export const IdentityEventTypeSchema = z.enum([
  "auto_merge",
  "manual_merge",
  "identity_added",
  "identity_removed",
  "email_added",
  "email_removed",
  "token_minted",
  "token_revoked",
  "budget_changed",
  "status_changed",
  "profile_changed",
]);
export type IdentityEventType = z.infer<typeof IdentityEventTypeSchema>;

// ============================================================================
// Inbox Item State (per-user dismiss/snooze/done for action-items inbox)
// ============================================================================
//
// Action-items inbox buckets:
//   - approval           — pending approval requests
//   - credential_missing — agents in waiting_for_credentials state
//   - broken_task        — tasks in failed/cancelled status
//   - to_read            — sessions/tasks marked unread for the user
//   - to_start_template  — task-templates the user hasn't dismissed
//   - notification       — dashboard notification-center items (see
//                           apps/ui/src/lib/notifications/definitions.ts);
//                           itemId is the notification definition's key
//
// Statuses:
//   - open      — visible in inbox
//   - snoozed   — hidden until snoozeUntil; reappears as `open`
//   - dismissed — hidden permanently (until item itself reactivates)
//   - done      — user marked complete
export const InboxItemTypeSchema = z.enum([
  "approval",
  "credential_missing",
  "broken_task",
  "to_read",
  "to_start_template",
  "notification",
]);
export type InboxItemType = z.infer<typeof InboxItemTypeSchema>;

export const InboxItemStatusSchema = z.enum(["open", "snoozed", "dismissed", "done"]);
export type InboxItemStatus = z.infer<typeof InboxItemStatusSchema>;

export const InboxItemStateSchema = z
  .object({
    id: z.string(),
    userId: z.string(),
    itemType: InboxItemTypeSchema,
    itemId: z.string(),
    status: InboxItemStatusSchema,
    snoozeUntil: z.string().optional(),
    dismissedAt: z.string().optional(),
    doneAt: z.string().optional(),
    /** First-viewed timestamp, set once on first panel open. Independent of status. */
    readAt: z.string().optional(),
    /** Read cursor: latest time the user marked the item read. Clients can set, move back, or clear it. Independent of readAt and status. */
    lastReadAt: z.string().optional(),
    createdAt: z.string(),
    lastUpdatedAt: z.string(),
  })
  .openapi("InboxItemState");
export type InboxItemState = z.infer<typeof InboxItemStateSchema>;

// ============================================================================
// User Favorites (principal-scoped stars for app navigation)
// ============================================================================

export const ChecklistItemSchema = z
  .object({
    id: z.string(),
    scope: z.enum(["swarm", "user"]),
    userId: z.string().nullable(),
    kind: z.enum(["channel", "tool", "use_case", "custom"]),
    label: z.string(),
    href: z.string().nullable(),
    meta: z.record(z.string(), z.unknown()).nullable(),
    sortOrder: z.number(),
    status: z.enum(["open", "done", "removed"]),
    statusChangedAt: z.string().nullable(),
    statusChangedBy: z.string().nullable(),
    statusChangedByName: z.string().nullable(),
    statusReason: z.string().nullable(),
    nudgedAt: z.string().nullable(),
    nudgedTaskId: z.string().nullable(),
    signal: z.boolean().nullable(),
    done: z.boolean(),
    editable: z.boolean(),
    createdAt: z.string(),
    lastUpdatedAt: z.string(),
  })
  .openapi("ChecklistItem");
export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;

export const FavoriteItemTypeSchema = z.enum([
  "page",
  "workflow",
  "schedule",
  "agent-fs-path",
  "key",
  "session",
  "hidden-key",
  "app",
]);
export type FavoriteItemType = z.infer<typeof FavoriteItemTypeSchema>;

export const UserFavoriteSchema = z
  .object({
    id: z.string(),
    userId: z.string().optional(),
    itemType: FavoriteItemTypeSchema,
    itemId: z.string(),
    createdAt: z.string(),
    lastUpdatedAt: z.string(),
    createdBy: z.string().optional(),
    updatedBy: z.string().optional(),
  })
  .openapi("UserFavorite");
export type UserFavorite = z.infer<typeof UserFavoriteSchema>;

// ============================================================================
// Task Templates ("To start" bucket — polymorphic starters registry)
// ============================================================================
//
// kind:
//   - task     — v1 default; payload is `{}` and the task prompt lives in `prompt`
//   - workflow — v2 hook; payload `{ workflowId: string }`, prompt may be empty
//   - schedule — v2 hook; payload `{ cron: string, prompt: string }`
export const TaskTemplateKindSchema = z.enum(["task", "workflow", "schedule"]);
export type TaskTemplateKind = z.infer<typeof TaskTemplateKindSchema>;

export const TaskTemplateSchema = z
  .object({
    id: z.string(),
    title: z.string().min(1),
    description: z.string(),
    prompt: z.string(),
    kind: TaskTemplateKindSchema.default("task"),
    payload: z.record(z.string(), z.unknown()).default({}),
    category: z.string().optional(),
    tags: z.array(z.string()).default([]),
    createdAt: z.string(),
  })
  .openapi("TaskTemplate");
export type TaskTemplate = z.infer<typeof TaskTemplateSchema>;

export const AgentStatusSchema = z.enum(["idle", "busy", "offline", "waiting_for_credentials"]);

// An https image link, shared by Slack icons and media icons so the rules
// can't drift: https only, at most 2048 characters, no embedded credentials.
export const HttpsImageUrlSchema = z
  .url({ protocol: /^https$/, error: "Must be an https:// URL" })
  .max(2048)
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return !parsed.username && !parsed.password;
    } catch {
      return false;
    }
  }, "URL must be valid and contain no credentials");

// Server validates shape only; the UI owns the curated icon catalog and
// deterministic fallback, so an unrecognized/hand-set icon name can never
// break rendering.
export const LucideIconSchema = z.object({
  type: z.literal("lucide"),
  icon: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .max(64),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
});

export const UrlIconSchema = z.object({
  type: z.literal("url"),
  url: HttpsImageUrlSchema,
});

// Same addressing as the agent-fs task attachment ref: an absolute path, plus
// both `orgId` and `driveId` for a specific drive, or neither for the swarm
// drive. A single ID is never mixed with the swarm defaults.
export const AgentFsIconSchema = z
  .object({
    type: z.literal("agent-fs"),
    path: z
      .string()
      .min(2)
      .max(1024)
      .refine((value) => value.startsWith("/"), "Path must be absolute (start with /)")
      .refine((value) => !value.split("/").includes(".."), 'Path must not contain ".." segments'),
    orgId: z.string().min(1).optional(),
    driveId: z.string().min(1).optional(),
  })
  .refine(
    (value) => (value.orgId === undefined) === (value.driveId === undefined),
    "Pass both orgId and driveId, or neither for the swarm drive",
  );

// Discriminated union so future icon types can be added with zero migrations:
// a new zod branch plus a UI renderer branch. Images that can't load fall back
// to a lucide glyph in the dashboard.
export const MediaIconSchema = z.discriminatedUnion("type", [
  LucideIconSchema,
  UrlIconSchema,
  AgentFsIconSchema,
]);
export type MediaIcon = z.infer<typeof MediaIconSchema>;

// Agent avatars accept the same shapes as app icons.
export const AgentAvatarSchema = MediaIconSchema;
export type AgentAvatar = MediaIcon;

// User avatars accept the same shapes as agent avatars.
export const UserAvatarSchema = MediaIconSchema;
export type UserAvatar = MediaIcon;

/**
 * Icon shown for an app on the dashboard Apps page: a lucide glyph, an https
 * image link, or an image in agent-fs.
 */
export const AppIconSchema = MediaIconSchema;
export type AppIcon = MediaIcon;

// Separate from `avatar` so an agent can keep its lucide disc and still post
// to Slack with its own emoji or image.
export const AgentSlackIconSchema = z
  .discriminatedUnion("type", [
    z.object({
      type: z.literal("emoji"),
      emoji: z
        .string()
        .max(102)
        .regex(/^:[a-z0-9_+'-]+:$/),
    }),
    z.object({
      type: z.literal("url"),
      url: HttpsImageUrlSchema,
    }),
    // No icon override: Slack shows the app's own avatar.
    z.object({ type: z.literal("app") }),
  ])
  .openapi("AgentSlackIcon");
export type AgentSlackIcon = z.infer<typeof AgentSlackIconSchema>;

export const AgentSchema = z
  .object({
    // Plain string, NOT .uuid(): agents may join with custom IDs (AGENT_ID env /
    // join-swarm agentId).
    id: z.string(),
    name: z.string().min(1),
    isLead: z.boolean().default(false),
    status: AgentStatusSchema,
    runtimePoolId: z.string().nullable().optional(),
    runtimeProvisionAttempts: z.number().int().min(0).optional(),
    runtimeProvisionRetryAt: z.string().nullable().optional(),
    // The source can disappear after the worker receives its independent copy.
    sourceAgentProfileId: z.string().nullable().optional(),
    sourceAgentProfileRevision: z.number().int().positive().nullable().optional(),

    // Profile fields
    description: z.string().optional(),
    role: z.string().max(100).optional(), // Free-form, e.g., "frontend dev"
    capabilities: z.array(z.string()).default([]), // e.g., ["typescript", "react"]

    // Personal CLAUDE.md content (character cap, not a byte cap)
    claudeMd: z.string().max(MAX_PROFILE_FILE_LENGTH).optional(),

    // Soul: Persona, behavioral directives (injected via --append-system-prompt)
    soulMd: z.string().max(MAX_PROFILE_FILE_LENGTH).optional(),
    // Identity: Expertise, working style, self-evolution notes (injected via --append-system-prompt)
    identityMd: z.string().max(MAX_PROFILE_FILE_LENGTH).optional(),
    // Setup script: Runs at container start, agent-evolved (synced to /workspace/start-up.sh)
    setupScript: z.string().max(MAX_PROFILE_FILE_LENGTH).optional(),
    // Tools/environment reference: Operational knowledge (synced to /workspace/TOOLS.md)
    toolsMd: z.string().max(MAX_PROFILE_FILE_LENGTH).optional(),
    // Heartbeat checklist: Standing orders checked periodically (synced to /workspace/HEARTBEAT.md)
    heartbeatMd: z.string().max(MAX_PROFILE_FILE_LENGTH).optional(),

    // Concurrency limit (defaults to 1 for backwards compatibility)
    maxTasks: z.number().int().min(1).max(100).optional(),

    // Polling limit tracking (consecutive empty polls)
    emptyPollCount: z.number().int().min(0).optional(),

    // Last session activity timestamp (updated on tool calls, task updates, etc.)
    lastActivityAt: z.iso.datetime().optional(),

    // Harness provider this agent runs (claude, opencode, codex, ...)
    provider: ProviderNameSchema.optional(),

    // Phase 1.5 (cloud-personalization): harness provider pushed by the worker
    // on registration. Mirrors `provider` but lives in its own column so the
    // server can answer "what harnesses are deployed?" without joining
    // anywhere else, and so an operator can re-assign via
    // PATCH /api/agents/:id/harness-provider without restarting the worker.
    // Worker boot path is NOT yet rewritten (DES-359 tracks that) — the
    // PATCH is a planning/forecast mechanism today; on next worker restart,
    // the env-driven value wins.
    harnessProvider: ProviderNameSchema.nullable().optional(),

    // Env-var names the worker is blocked on when status is
    // `waiting_for_credentials`. Null otherwise.
    credentialMissing: z.array(z.string()).nullable().optional(),

    // Worker-self-reported credential snapshot for this agent's harness.
    // Pairs with `harnessProvider`. Null = unreported (worker hasn't booted
    // yet, or CRED_CHECK_DISABLE=1 was set). Migration 055 adds the column.
    credStatus: z
      .lazy(() => AgentCredStatusSchema)
      .nullable()
      .optional(),

    // Custom avatar: a lucide glyph, an https image link, or an agent-fs image.
    // Null/missing = fall back to the
    // deterministic hash-derived icon and color (see apps/ui/src/lib/agent-icon.ts
    // and agent-color.ts). Migration 119 adds the column.
    avatar: z
      .lazy(() => AgentAvatarSchema)
      .nullable()
      .optional(),

    // Null/missing = the default emoji (getAgentEmoji).
    slackIcon: z
      .lazy(() => AgentSlackIconSchema)
      .nullable()
      .optional(),

    // No function defaults — see AgentTaskSchema's timestamp comment
    // (OpenAPI-generation reproducibility).
    createdAt: z.iso.datetime(),
    lastUpdatedAt: z.iso.datetime(),
  })
  .openapi("Agent");

/** One `agent_history` row (migration 334): a delete or restore, append-only. */
export const AgentHistoryEventSchema = z
  .object({
    id: z.string(),
    agentId: z.string(),
    event: z.enum(["deleted", "restored"]),
    // `user:<id>` or the operator key fingerprint `op:<hex>`.
    actorRef: z.string(),
    reason: z.string(),
    // The `agents` row at the event, as stored columns.
    snapshot: z.record(z.string(), z.unknown()),
    createdAt: z.string(),
  })
  .openapi("AgentHistoryEvent");
export type AgentHistoryEvent = z.infer<typeof AgentHistoryEventSchema>;

// ---------------------------------------------------------------------------
// Worker-reported credential snapshot
// ---------------------------------------------------------------------------
// `provider` is intentionally absent from the JSON — already on the agent row
// as `harnessProvider`; the status endpoint joins them at read time.
//
// `reportKind` records the trigger that produced the report:
//   - "boot": worker startup, full check (presence + live test).
//   - "post_task": worker finished a task and `harness_provider` differed
//     from its cached value, so it re-ran a full check (presence + live test).
//
// The cache-hit post-task path does NOT produce a new report; the row's
// `reportedAt` deliberately stays at the last actual check.
/** One pool member's live test. `suffix` is its last 5 chars, as in `api_key_status`. */
export const AgentCredStatusKeyResultSchema = z
  .object({
    keyType: z.string(),
    index: z.number(),
    suffix: z.string(),
    ok: z.boolean(),
    error: z.string().optional(),
    httpStatus: z.number().optional(),
    latency_ms: z.number(),
  })
  .openapi("AgentCredStatusKeyResult");

export const AgentCredStatusLiveTestSchema = z
  .object({
    ok: z.boolean(),
    error: z.string().nullable().default(null),
    latency_ms: z.number(),
    testedAt: z.number(), // unix ms
    warning: z.string().optional(),
    keys: z.array(AgentCredStatusKeyResultSchema).optional(),
  })
  .openapi("AgentCredStatusLiveTest");
export type AgentCredStatusLiveTest = z.infer<typeof AgentCredStatusLiveTestSchema>;

export const AgentLatestModelSchema = z
  .object({
    model: z.string().min(1),
    source: z.enum(["task", "agent_config", "adapter_default", "custom"]),
    taskId: z.string().nullable().default(null),
    harnessProvider: ProviderNameSchema.nullable().default(null),
    reportedAt: z.number(), // unix ms
    /** Worker-applied reasoning/effort level for this session, when the adapter honored one. */
    reasoningEffort: ReasoningEffortSchema.optional(),
  })
  .openapi("AgentLatestModel");
export type AgentLatestModel = z.infer<typeof AgentLatestModelSchema>;

/**
 * Worker-reported Bedrock enumeration block. Only present when the pi harness
 * is in a Bedrock mode (`BEDROCK_AUTH_MODE=sdk`, `BEDROCK_AUTH_MODE=bearer`,
 * or `MODEL_OVERRIDE=amazon-bedrock/*`). Rides inside `cred_status` JSON (no new
 * DB column). `models` is the intersection of the models invocable by this
 * account/region (on-demand/ACTIVE foundation models ∪ inference profiles) with
 * the set the pi-ai Converse harness can actually drive — Converse-incompatible
 * entries (e.g. OpenAI models listed in the account) are excluded. An empty
 * `region` means Bedrock mode with `AWS_REGION` unset (no region fabricated).
 */
export const AgentBedrockStatusSchema = z
  .object({
    region: z.string(),
    probedAt: z.number(), // unix ms
    ready: z.boolean(),
    models: z.array(z.object({ id: z.string(), name: z.string() })).default([]),
    error: z.string().optional(),
  })
  .openapi("AgentBedrockStatus");
export type AgentBedrockStatus = z.infer<typeof AgentBedrockStatusSchema>;

export const AgentOpencodeGoStatusSchema = z
  .object({
    probedAt: z.number(), // unix ms
    models: z.array(z.string()).default([]),
  })
  .openapi("AgentOpencodeGoStatus");
export type AgentOpencodeGoStatus = z.infer<typeof AgentOpencodeGoStatusSchema>;

const AcpSessionConfigSelectValueSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().nullable().optional(),
});

const AcpSessionConfigSelectGroupSchema = z.object({
  group: z.string(),
  name: z.string(),
  options: z.array(AcpSessionConfigSelectValueSchema),
});

export const AcpSessionConfigOptionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("select"),
    id: z.string(),
    name: z.string(),
    description: z.string().nullable().optional(),
    category: z.string().nullable().optional(),
    currentValue: z.string(),
    options: z.array(
      z.union([AcpSessionConfigSelectValueSchema, AcpSessionConfigSelectGroupSchema]),
    ),
  }),
  z.object({
    type: z.literal("boolean"),
    id: z.string(),
    name: z.string(),
    description: z.string().nullable().optional(),
    category: z.string().nullable().optional(),
    currentValue: z.boolean(),
  }),
]);
export type AcpSessionConfigOption = z.infer<typeof AcpSessionConfigOptionSchema>;

export const AgentAcpStatusSchema = z
  .object({
    target: z.enum(["opencode", "gemini", "copilot", "qwen", "kiro", "goose", "custom"]),
    configOptions: z.array(AcpSessionConfigOptionSchema),
    reportedAt: z.number(),
  })
  .openapi("AgentAcpStatus");
export type AgentAcpStatus = z.infer<typeof AgentAcpStatusSchema>;

export const AgentCredStatusSchema = z
  .object({
    ready: z.boolean(),
    missing: z.array(z.string()).default([]),
    satisfiedBy: z
      .enum(["env", "file", "side-effect-pending", "sdk-delegated"])
      .nullable()
      .default(null),
    hint: z.string().nullable().default(null),
    liveTest: AgentCredStatusLiveTestSchema.nullable().default(null),
    latestModel: AgentLatestModelSchema.nullable().default(null),
    reportedAt: z.number(), // unix ms
    reportKind: z.enum(["boot", "post_task"]).default("boot"),
    /** Pi-mono Bedrock enumeration block — null when not in Bedrock mode. */
    bedrock: AgentBedrockStatusSchema.nullable().default(null),
    /** Pi-mono only: the `opencode-go` model ids the worker's pi-ai resolves. */
    opencodeGo: AgentOpencodeGoStatusSchema.nullable().default(null),
    /** Provider-qualified Pi models available to the worker's model picker. */
    piModelIds: z.array(z.string()).optional(),
    /** ACP options advertised by the most recently created session. */
    acp: AgentAcpStatusSchema.nullable().default(null),
  })
  .openapi("AgentCredStatus");
export type AgentCredStatus = z.infer<typeof AgentCredStatusSchema>;

export const AgentWithTasksSchema = AgentSchema.extend({
  tasks: z.array(AgentTaskSchema).default([]),
});

export type AgentTaskStatus = z.infer<typeof AgentTaskStatusSchema>;
export type AgentTask = z.infer<typeof AgentTaskSchema>;

export type AgentStatus = z.infer<typeof AgentStatusSchema>;
export type Agent = z.infer<typeof AgentSchema>;
export type AgentWithTasks = z.infer<typeof AgentWithTasksSchema>;

// ============================================================================
// Context Versioning Types
// ============================================================================

export const ChangeSourceSchema = z.enum([
  "self_edit",
  "lead_coaching",
  "api",
  "system",
  "session_sync",
]);

export const VersionableFieldSchema = z.enum([
  "soulMd",
  "identityMd",
  "toolsMd",
  "claudeMd",
  "setupScript",
  "heartbeatMd",
]);

export const ContextVersionSchema = z
  .object({
    id: z.uuid(),
    agentId: z.string(),
    field: VersionableFieldSchema,
    content: z.string(),
    version: z.number().int().min(1),
    changeSource: ChangeSourceSchema,
    changedByAgentId: z.string().nullable(),
    changeReason: z.string().nullable(),
    contentHash: z.string(),
    previousVersionId: z.uuid().nullable(),
    createdAt: z.iso.datetime(),
  })
  .openapi("ContextVersion");

export type ChangeSource = z.infer<typeof ChangeSourceSchema>;
export type VersionableField = z.infer<typeof VersionableFieldSchema>;
export type ContextVersion = z.infer<typeof ContextVersionSchema>;

export type VersionMeta = {
  changeSource?: ChangeSource;
  changedByAgentId?: string | null;
  changeReason?: string | null;
};

/**
 * Compare-and-set token for a profile update, per field: the content hash the
 * writer based its edit on (e.g. what a session materialized from the DB). A
 * field whose current DB hash differs is dropped: the DB moved since the writer
 * read it, so its copy is stale, not an edit.
 */
export type ProfileExpectedHashes = Partial<Record<VersionableField, string>>;

export type ProfileSyncConflict = {
  field: VersionableField;
  expectedHash: string;
  currentHash: string;
};

// Channel Types
export const ChannelTypeSchema = z.enum(["public", "dm"]);

export const ChannelSchema = z
  .object({
    id: z.uuid(),
    name: z.string().min(1).max(100),
    description: z.string().max(500).optional(),
    type: ChannelTypeSchema.default("public"),
    createdBy: z.string().optional(),
    participants: z.array(z.string()).default([]), // For DMs
    createdAt: z.iso.datetime(),
  })
  .openapi("Channel");

export const ChannelMessageSchema = z
  .object({
    id: z.uuid(),
    channelId: z.uuid(),
    agentId: z.string().nullable(), // Null for human users
    agentName: z.string().optional(), // Denormalized for convenience, "Human" when agentId is null
    content: z.string().min(1).max(4000),
    replyToId: z.uuid().optional(),
    mentions: z.array(z.string()).default([]), // Agent IDs mentioned
    createdAt: z.iso.datetime(),
  })
  .openapi("ChannelMessage");

export type ChannelType = z.infer<typeof ChannelTypeSchema>;
export type Channel = z.infer<typeof ChannelSchema>;
export type ChannelMessage = z.infer<typeof ChannelMessageSchema>;

// Service Types (removed PM2 service registry; kept with the services table)
export const ServiceStatusSchema = z.enum(["starting", "healthy", "unhealthy", "stopped"]);

export const ServiceSchema = z
  .object({
    id: z.uuid(),
    agentId: z.string(),
    name: z.string().min(1).max(50),
    port: z.number().int().min(1).max(65535).default(3000),
    description: z.string().optional(),
    url: z.string().url().optional(),
    healthCheckPath: z.string().default("/health"),
    status: ServiceStatusSchema.default("starting"),

    // PM2 configuration (required for ecosystem-based restart)
    script: z.string().min(1), // Path to script (required)
    cwd: z.string().optional(), // Working directory (defaults to script dir)
    interpreter: z.string().optional(), // e.g., "node", "bun" (auto-detected if not set)
    args: z.array(z.string()).optional(), // Command line arguments
    env: z.record(z.string(), z.string()).optional(), // Environment variables

    metadata: z.record(z.string(), z.unknown()).default({}),
    createdAt: z.iso.datetime(),
    lastUpdatedAt: z.iso.datetime(),
  })
  .openapi("Service");

export type ServiceStatus = z.infer<typeof ServiceStatusSchema>;
export type Service = z.infer<typeof ServiceSchema>;

// Agent Log Types
export const AgentLogEventTypeSchema = z.enum([
  "agent_joined",
  "agent_status_change",
  "agent_left",
  "task_created",
  "task_status_change",
  "task_progress",
  "task_steering",
  // Task pool events
  "task_offered",
  "task_accepted",
  "task_rejected",
  "task_claimed",
  "task_claim_rejected_affinity",
  "task_dispatch_rejected_affinity",
  "task_authorization_rejected",
  "task_recovery_authorization",
  // Claim ran a model group's member; metadata lists the members it skipped
  "task_model_group_resolved",
  // Reboot sweep moved a never-started dependent from the swept task to its retry
  "task_dependency_repointed",
  // A dependent with onDependencyFailed="hold" stayed open when a dependency failed or was cancelled
  "task_dependency_held",
  // A failed task was reopened in place back to pending or unassigned
  "task_reopened",
  "task_released",
  // A settled task's settlement fired a deferred wait (metadata names the waiter)
  "task_deferred_wait_woke",
  // The lead follow-up was skipped because the woken waiter already carries the result
  "task_follow_up_suppressed",
  // Shadow follow-up gate: what a verifier said about a gated run (never skips the follow-up)
  "task_follow_up_gate_shadow",
  // store-progress refused a completion once because its citations were inaccurate
  "task_citation_check_refused",
  "task_verification_check_refused",
  // store-progress refused a completion once because its uiSpec was invalid
  "task_ui_spec_check_refused",
  // A card `script` action ran and failed; the old card stays
  "task_ui_script_action_failed",
  "channel_message",
  // Service registry events
  "service_registered",
  "service_unregistered",
  "service_status_change",
  // Phase 6: budget / pricing operator-mutation audit log events
  "budget.upserted",
  "budget.deleted",
  "pricing.inserted",
  "pricing.deleted",
  "pricing.refresh",
  "pricing.refresh.failed",
  // Graceful pause/resume via follow-up
  "task_superseded",
  // Slack render v2 delegated-delivery observability (plan section 3.10)
  "slack_delivery",
]);

// Reasons a task can be superseded (terminal) and replaced by a "resume" follow-up.
export const ResumeReasonSchema = z.enum([
  "graceful_shutdown", // Worker received SIGTERM / SIGINT
  "context_limits", // Provider session approaching context-window limits (Phase 6)
  "manual_supersede", // Operator-triggered (e.g. dashboard button)
  "crash_recovery", // Heartbeat sweep detected dead/stalled worker (DES-523)
  "provider_fallback", // Provider error; the resume runs the next fallback profile
]);
export type ResumeReason = z.infer<typeof ResumeReasonSchema>;
// A supersede stores its resume reason as the task's statusKind: a new reason
// must also be a `superseded` entry in TASK_STATUS_KINDS (compile error here).
const _resumeReasonsAreSupersededKinds: readonly TaskStatusKindFor<"superseded">[] =
  ResumeReasonSchema.options;
void _resumeReasonsAreSupersededKinds;

export const AgentLogSchema = z
  .object({
    id: z.uuid(),
    eventType: AgentLogEventTypeSchema,
    agentId: z.string().optional(),
    taskId: z.string().optional(),
    oldValue: z.string().optional(),
    newValue: z.string().optional(),
    metadata: z.string().optional(),
    createdAt: z.iso.datetime(),
  })
  .openapi("AgentLog");

export type AgentLogEventType = z.infer<typeof AgentLogEventTypeSchema>;
export type AgentLog = z.infer<typeof AgentLogSchema>;

// Session Log Types (raw CLI output)
export const SessionLogSchema = z
  .object({
    id: z.uuid(),
    taskId: z.uuid().optional(),
    sessionId: z.string(),
    iteration: z.number().int().min(1),
    cli: z.string().default("claude"),
    content: z.string(), // Raw JSON line
    lineNumber: z.number().int().min(0),
    createdAt: z.iso.datetime(),
  })
  .openapi("SessionLog");

export type SessionLog = z.infer<typeof SessionLogSchema>;

// Session Cost Types (aggregated cost data per session)
// Migration 063 widened the set to include 'unpriced' for cases where the API
// recompute path couldn't find pricing rows for the (provider, model, token_class).
export const SessionCostSourceSchema = z.enum([
  "harness",
  "pricing-table",
  "unpriced",
  "estimated",
]);
export type SessionCostSource = z.infer<typeof SessionCostSourceSchema>;

// Migration 320: what incurred the row. 'harness' is a worker session;
// 'system-one' is one SystemOne decision (Jev, Clef) made for the task.
export const SessionCostKindSchema = z.enum(["harness", "system-one"]);
export type SessionCostKind = z.infer<typeof SessionCostKindSchema>;

export const SessionCostModelBreakdownSchema = z
  .object({
    model: z.string(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cacheReadTokens: z.number().int().nonnegative(),
    cacheWriteTokens: z.number().int().nonnegative(),
    webSearchRequests: z.number().int().nonnegative().nullable().optional(),
    costUsd: z.number().nullable().optional(),
    harnessCostUsd: z.number().nullable().optional(),
  })
  .openapi("SessionCostModelBreakdown");
export type SessionCostModelBreakdown = z.infer<typeof SessionCostModelBreakdownSchema>;

export const SessionCostSchema = z
  .object({
    id: z.uuid(),
    sessionId: z.string(),
    taskId: z.uuid().optional(),
    agentId: z.string(),
    credentialKeyType: z.string().nullable().optional(),
    credentialKeySuffix: z.string().nullable().optional(),
    harness: ProviderNameSchema.nullable().optional(),
    totalCostUsd: z.number().min(0),
    inputTokens: z.number().int().min(0).default(0),
    outputTokens: z.number().int().min(0).default(0),
    cacheReadTokens: z.number().int().min(0).nullable().default(null),
    cacheWriteTokens: z.number().int().min(0).nullable().default(null),
    // Migration 063: reasoning_output_tokens from codex turn.completed events.
    reasoningOutputTokens: z.number().int().min(0).default(0),
    // Migration 063: thinking_input_tokens from claude extended-thinking flows.
    thinkingTokens: z.number().int().min(0).default(0),
    durationMs: z.number().int().min(0),
    // numTurns is nullable — some adapters (e.g. Claude when num_turns is absent)
    // can't honestly report a turn count. We prefer null over a faked 1.
    numTurns: z.number().int().min(1).nullable(),
    model: z.string(),
    isError: z.boolean().default(false),
    // Phase 6 (extended by migration 063): where the recorded totalCostUsd came from.
    //   'harness'        — value reported by the harness as-is.
    //   'pricing-table'  — value recomputed by the API from `pricing` rows.
    //   'unpriced'       — the API tried to recompute but the (provider, model)
    //                      had no matching pricing rows; totalCostUsd is whatever
    //                      the worker submitted (often 0).
    //   'estimated'      — the API priced fallback token counts at an assumed
    //                      model (amp with a failed thread export), or summed
    //                      per-message usage (claude killed before its result).
    costSource: SessionCostSourceSchema.default("harness"),
    kind: SessionCostKindSchema.default("harness"),
    // Migration 128: adapter-reported amount retained for reconciliation only.
    harnessCostUsd: z.number().nullable().optional(),
    cacheWrite5mTokens: z.number().int().nullable().optional(),
    cacheWrite1hTokens: z.number().int().nullable().optional(),
    modelBreakdown: z.array(SessionCostModelBreakdownSchema).nullable().optional(),
    createdAt: z.iso.datetime(),
  })
  .openapi("SessionCost");

export type SessionCost = z.infer<typeof SessionCostSchema>;

// ============================================================================
// Events
// ============================================================================

export const EventCategorySchema = z.enum([
  "tool",
  "skill",
  "session",
  "api",
  "task",
  "workflow",
  "system",
]);

export const EventStatusSchema = z.enum(["ok", "error", "timeout", "skipped"]);

export const EventSourceSchema = z.enum(["worker", "api", "hook", "scheduler", "cli"]);

export const EventNameSchema = z.enum([
  // Tool events
  "tool.start",
  "tool.end",
  // Skill events
  "skill.invoke",
  "skill.complete",
  // Session events
  "session.start",
  "session.end",
  "session.resume",
  "session.cost",
  // API events
  "api.request",
  "api.error",
  // Task events
  "task.poll",
  "task.assign",
  "task.timeout",
  // Workflow events
  "workflow.step.start",
  "workflow.step.end",
  "workflow.run.start",
  "workflow.run.end",
  // System events
  "system.boot",
  "system.migration",
  "system.error",
  "system.profile_sync_rejected",
  "system.profile_sync_reconciled",
  "system.profile_sync_conflict",
  // Script catalog events
  "script.global_upsert",
  // Schedule events
  "schedule.deleted",
  // Data events (data-query; the adoption metric reads these)
  "data.query",
]);

export const SwarmEventSchema = z
  .object({
    id: z.uuid(),
    category: EventCategorySchema,
    event: EventNameSchema,
    status: EventStatusSchema,
    source: EventSourceSchema,
    agentId: z.string().optional(),
    taskId: z.string().optional(),
    sessionId: z.string().optional(),
    parentEventId: z.string().optional(),
    numericValue: z.number().optional(),
    durationMs: z.number().int().optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    createdAt: z.iso.datetime(),
  })
  .openapi("SwarmEvent");

export type EventCategory = z.infer<typeof EventCategorySchema>;
export type EventStatus = z.infer<typeof EventStatusSchema>;
export type EventSource = z.infer<typeof EventSourceSchema>;
export type EventName = z.infer<typeof EventNameSchema>;
export type SwarmEvent = z.infer<typeof SwarmEventSchema>;

// ============================================================================
// Scheduled Task Types
// ============================================================================

export const AutomationIntegrationIdSchema = z.enum([
  "slack",
  "github",
  "linear",
  "jira",
  "gsc",
  "agentmail",
  "agentfs",
]);
export type AutomationIntegrationId = z.infer<typeof AutomationIntegrationIdSchema>;

export const ScheduledTaskTargetTypeSchema = z.enum(["agent-task", "workflow", "script"]);
export type ScheduledTaskTargetType = z.infer<typeof ScheduledTaskTargetTypeSchema>;

export const ManagedBySchema = z
  .object({
    extensionId: z.string(),
    extensionName: z.string(),
    operatorFields: z.array(z.string()),
  })
  .openapi("ManagedBy");
export type ManagedBy = z.infer<typeof ManagedBySchema>;

export const ScheduledTaskSchema = z
  .object({
    managedBy: ManagedBySchema.nullable().optional(),
    dependencyError: z.string().optional(),
    id: z.uuid(),
    key: AssetKeySchema,
    name: z.string().min(1).max(100),
    description: z.string().optional(),
    cronExpression: z.string().optional(),
    intervalMs: z.number().int().positive().optional(),
    taskTemplate: z.string().optional(),
    taskType: z.string().max(50).optional(),
    tags: z.array(z.string()).default([]),
    priority: z.number().int().min(0).max(100).default(50),
    targetAgentId: z.string().optional(),
    enabled: z.boolean().default(true),
    lastRunAt: z.iso.datetime().optional(),
    nextRunAt: z.iso.datetime().optional(),
    createdByAgentId: z.string().optional(),
    updatedByAgentId: z.string().optional(),
    // Set only by `defer-task`: the task this schedule wakes up to continue.
    // Passed through as the created task's `parentTaskId`.
    parentTaskId: z.string().optional(),
    // Set only by `defer-task`: what the caller asked for, kept because the
    // scheduler clears `nextRunAt` once a one_time schedule fires. Exactly one
    // of the two is present. Provenance only — never read to schedule a run.
    requestedDelayMs: z.number().int().positive().optional(),
    requestedRunAt: z.iso.datetime().optional(),
    timezone: z.string().default("UTC"),
    consecutiveErrors: z.number().int().min(0).default(0),
    lastErrorAt: z.iso.datetime().optional(),
    lastErrorMessage: z.string().optional(),
    model: z.string().optional(),
    modelTier: ModelTierSchema.optional(),
    /** Model profile copied onto every fired task; exclusive with model/modelTier. */
    profile: z.string().optional(),
    /** Model group copied onto every fired task; exclusive with model/modelTier/profile. */
    modelGroup: z.string().optional(),
    scheduleType: z.enum(["recurring", "one_time"]).default("recurring"),
    targetType: ScheduledTaskTargetTypeSchema.default("agent-task"),
    workflowId: z.uuid().optional(),
    scriptName: z.string().optional(),
    scriptArgs: z.record(z.string(), z.unknown()).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    requiredParams: z.array(z.string()).optional(),
    requires: z.array(AutomationIntegrationIdSchema).optional(),
    createdAt: z.iso.datetime(),
    lastUpdatedAt: z.iso.datetime(),
    createdBy: z.string().optional(),
    updatedBy: z.string().optional(),
    favorite: z.boolean().optional(),
  })
  .refine(
    (data) => {
      if (data.scheduleType === "one_time") return true;
      return data.cronExpression || data.intervalMs;
    },
    {
      message: "Either cronExpression or intervalMs must be provided for recurring schedules",
    },
  )
  .refine(
    (data) => {
      switch (data.targetType) {
        case "agent-task":
          return !!data.taskTemplate;
        case "workflow":
          return !!data.workflowId;
        case "script":
          return !!data.scriptName;
        default:
          return true;
      }
    },
    {
      message: "Target-type specific field is required (taskTemplate, workflowId, or scriptName)",
    },
  );

export type ScheduledTask = z.infer<typeof ScheduledTaskSchema>;

// ============================================================================
// Swarm Config Types (Centralized Environment/Config Management)
// ============================================================================

export const SwarmConfigScopeSchema = z.enum(["global", "agent", "repo"]);

export const SwarmConfigSchema = z
  .object({
    id: z.string().uuid(),
    scope: SwarmConfigScopeSchema,
    scopeId: z.string().nullable(), // agentId or repoId, null for global
    key: z.string().min(1).max(255),
    value: z.string(),
    isSecret: z.boolean(),
    envPath: z.string().nullable(),
    description: z.string().nullable(),
    createdAt: z.string(),
    lastUpdatedAt: z.string(),
    // True when the row's value is stored as AES-256-GCM ciphertext in the DB.
    // Plaintext rows return encrypted=false. Legacy isSecret=1 rows are
    // auto-encrypted during initDb; if that fails, boot aborts before normal API
    // reads occur.
    encrypted: z.boolean(),
    // Whether workers export this row into agent process env. False keeps it
    // server-side (connections, script credential bindings). Always false for
    // keys only the API server reads (src/utils/config-env-export.ts).
    exportToEnv: z.boolean(),
  })
  .openapi("SwarmConfig");

export type SwarmConfigScope = z.infer<typeof SwarmConfigScopeSchema>;
export type SwarmConfig = z.infer<typeof SwarmConfigSchema>;

// ============================================================================
// Swarm Repos Types (Centralized Repository Management)
// ============================================================================

/** Upper bound per guideline list. The repository prompt section renders every
 * entry outside the bootstrap budget, so the cap lives at the write boundary. */
export const REPO_GUIDELINES_MAX_ENTRIES = 50;

/**
 * One merge-policy record per repo, stored inside `swarm_repos.guidelines` (a JSON text column,
 * so no migration). The prompt generator reads it; the swarm-config scorer and merge scripts read
 * it through `get-repos`. An empty `baseScores`, `maxLines`, `riskyPaths` or `classes` means "use
 * the scorer's built-in value".
 */
export const RepoMergePolicySchema = z
  .object({
    autoMerge: z
      .object({
        /** Kill switch: false keeps the swarm from enqueuing a PR on its own. */
        enabled: z.boolean().default(false),
        /** Minimum score (0-100) for a PR to qualify. */
        threshold: z.number().int().min(0).max(100).default(80),
        /** Base score per PR class, e.g. `{ docs: 85 }`. */
        baseScores: z
          .record(z.string().min(1).max(60), z.number().int().min(0).max(100))
          .default({}),
        /** Hard size cap per PR class, in code lines. */
        maxLines: z
          .record(z.string().min(1).max(60), z.number().int().min(0).max(100000))
          .default({}),
        /** Path globs that always keep a PR out of auto-merge. */
        riskyPaths: z
          .array(z.string().min(1).max(200))
          .max(REPO_GUIDELINES_MAX_ENTRIES)
          .default([]),
        /** PR classes allowed to auto-merge. */
        classes: z.array(z.string().min(1).max(60)).max(REPO_GUIDELINES_MAX_ENTRIES).default([]),
      })
      .optional(),
    /** Whether an agent may merge a PR itself. Absent: reads fall back to `allowMerge`. */
    agentsMayMerge: z.boolean().optional(),
    notify: z
      .object({
        /** DM the requester when a PR will not auto-merge. */
        dmWhenNotAutoMerging: z.boolean().default(true),
        /** Daily digest time, `HH:MM` in `timezone`. */
        digestAt: z
          .string()
          .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
          .optional(),
        timezone: z.string().min(1).max(60).optional(),
      })
      .optional(),
  })
  .openapi("RepoMergePolicy");

export type RepoMergePolicy = z.infer<typeof RepoMergePolicySchema>;

export const RepoGuidelinesSchema = z
  .object({
    prChecks: z.array(z.string()),
    mergeChecks: z.array(z.string()),
    allowMerge: z.boolean().optional().default(false),
    review: z.array(z.string()),
    mergePolicy: RepoMergePolicySchema.optional(),
  })
  .openapi("RepoGuidelines");

export type RepoGuidelines = z.infer<typeof RepoGuidelinesSchema>;

/** Write-side guidelines schema: same shape, bounded lists. Reads keep the
 * unbounded `RepoGuidelinesSchema` so an older row never fails a response. */
export const RepoGuidelinesInputSchema = z
  .object({
    prChecks: z.array(z.string()).max(REPO_GUIDELINES_MAX_ENTRIES),
    mergeChecks: z.array(z.string()).max(REPO_GUIDELINES_MAX_ENTRIES),
    allowMerge: z.boolean().optional().default(false),
    review: z.array(z.string()).max(REPO_GUIDELINES_MAX_ENTRIES),
    mergePolicy: RepoMergePolicySchema.optional(),
  })
  .openapi("RepoGuidelinesInput");

/** Whether agents may merge a PR themselves: the record's `agentsMayMerge`, else today's `allowMerge`. */
export function agentsMayMerge(
  g: { allowMerge?: boolean; mergePolicy?: { agentsMayMerge?: boolean } | null } | null | undefined,
): boolean {
  return g?.mergePolicy?.agentsMayMerge ?? g?.allowMerge === true;
}

export const RepoHooksSchema = z
  .object({
    enabled: z.boolean().default(false),
  })
  .openapi("RepoHooks");

export type RepoHooks = z.infer<typeof RepoHooksSchema>;

export const SwarmRepoSchema = z
  .object({
    id: z.string().uuid(),
    url: z.string().min(1),
    name: z.string().min(1).max(100),
    clonePath: z.string().min(1),
    defaultBranch: z.string().default("main"),
    autoClone: z.boolean().default(true),
    hooks: RepoHooksSchema.describe(
      "Worker hook installation. Enabled by default: a repo created without `hooks` stores { enabled: true }, except a repo a non-lead agent session token creates, which stores { enabled: false }. Disable with { enabled: false }. A repo with no stored hooks config reads as disabled.",
    ),
    guidelines: RepoGuidelinesSchema.nullable().optional(),
    createdAt: z.string(),
    lastUpdatedAt: z.string(),
  })
  .openapi("SwarmRepo");

export type SwarmRepo = z.infer<typeof SwarmRepoSchema>;

// ============================================================================
// Agent Memory Types (Persistent Memory System)
// ============================================================================

export const AgentMemoryScopeSchema = z.enum(["agent", "swarm"]);
export const AgentMemorySourceSchema = z.enum([
  "manual",
  "file_index",
  "session_summary",
  "task_completion",
]);

export const AgentMemorySchema = z
  .object({
    id: z.string().uuid(),
    agentId: z.string().nullable(),
    scope: AgentMemoryScopeSchema,
    key: z.string().nullable().optional(),
    name: z.string().min(1).max(500),
    content: z.string(),
    summary: z.string().nullable(),
    source: AgentMemorySourceSchema,
    sourceTaskId: z.string().uuid().nullable(),
    sourcePath: z.string().nullable(),
    chunkIndex: z.number().int().min(0).default(0),
    totalChunks: z.number().int().min(1).default(1),
    tags: z.array(z.string()),
    createdAt: z.string(),
    updatedAt: z.string().nullable().optional(),
    accessedAt: z.string(),
    expiresAt: z.string().nullable().optional(),
    accessCount: z.number().int().min(0).default(0).optional(),
    embeddingModel: z.string().nullable().optional(),
    contentHash: z.string().nullable().optional(),
    version: z.number().int().min(1).default(1).optional(),
  })
  .openapi("AgentMemory");

export type AgentMemoryScope = z.infer<typeof AgentMemoryScopeSchema>;
export type AgentMemorySource = z.infer<typeof AgentMemorySourceSchema>;
export type AgentMemory = z.infer<typeof AgentMemorySchema>;

// ============================================================================
// Active Session Types (runner session tracking)
// ============================================================================

export const ActiveSessionSchema = z
  .object({
    id: z.uuid(),
    agentId: z.string(),
    taskId: z.string().nullable(),
    triggerType: z.string(),
    inboxMessageId: z.string().nullable(),
    taskDescription: z.string().nullable(),
    runnerSessionId: z.string().nullable(),
    providerSessionId: z.string().nullable(),
    /** Runtime process that owns this session; null for single-runtime rows. */
    runtimeInstanceId: z.string().nullable().optional(),
    startedAt: z.iso.datetime(),
    lastHeartbeatAt: z.iso.datetime(),
  })
  .openapi("ActiveSession");

export type ActiveSession = z.infer<typeof ActiveSessionSchema>;

// ============================================================================
// Runtime Instance Types (multi-runtime worker tracking)
// ============================================================================

export const WorkerNudgeSchema = z.object({
  v: z.literal(1),
  kind: z.enum(["work", "cancel", "steer", "config"]),
  taskId: z.string().optional(),
  at: z.iso.datetime(),
});
export type WorkerNudge = z.infer<typeof WorkerNudgeSchema>;

/**
 * Lifecycle of a runtime instance. Zod is the source of truth for the allowed
 * values — the SQL column has no CHECK constraint (migration 132) so adding a
 * state doesn't require a table rebuild.
 */
export const RuntimeInstanceStatusSchema = z.enum(["active", "offline", "provisioning"]);

/**
 * Infrastructure kind a runtime pool provisions on.
 */
export const RuntimeProviderKindSchema = z.enum(["static", "docker", "e2b", "boxd", "k8s"]);
export type RuntimeProviderKind = z.infer<typeof RuntimeProviderKindSchema>;

export const DeliveryModeSchema = z.enum(["poll", "push"]);
export type DeliveryMode = z.infer<typeof DeliveryModeSchema>;
export const PoolLifecycleSchema = z.enum(["idle", "per-task"]);
const RuntimeResourcesSchema = z
  .object({
    cpu: z.number().positive().optional(),
    memoryMb: z.number().int().positive().optional(),
  })
  .strict();

export const RuntimeControllerCreateSchema = z
  .object({
    name: z.string().min(1).max(200),
    kind: RuntimeProviderKindSchema,
    placement: z.enum(["builtin", "remote"]).default("remote"),
    config: z.record(z.string(), z.string()).default({}),
    secretConfig: z.record(z.string(), z.string().nullable()).optional(),
  })
  .strict();
export const RuntimeControllerUpdateSchema = RuntimeControllerCreateSchema.partial().extend({
  placement: z.enum(["builtin", "remote"]).optional(),
  config: z.record(z.string(), z.string()).optional(),
});
export const RuntimeControllerSchema = RuntimeControllerCreateSchema.omit({ secretConfig: true })
  .extend({
    id: z.string(),
    secretConfigKeys: z.array(z.string()),
    secretConfigError: z.boolean().optional(),
    status: z.enum(["online", "offline", "unknown"]),
    lastSeenAt: z.string().nullable(),
    lastError: z.string().nullable(),
    lastErrorAt: z.string().nullable(),
    createdBy: z.string().nullable(),
    updatedBy: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("RuntimeController");
export type RuntimeController = z.infer<typeof RuntimeControllerSchema>;

export const RuntimePoolCacheSchema = z
  .object({
    mountPath: z
      .string()
      .min(2)
      .refine((path) => {
        const parts = path.split("/").filter(Boolean);
        const normalized = `/${parts.join("/")}`;
        const protectedPaths = [
          "/workspace/personal",
          "/workspace/shared",
          ...["/home/worker", "/root"].flatMap((home) =>
            [".ssh", ".codex", ".claude", ".claude.json", ".pi", ".config", ".local"].map(
              (directory) => `${home}/${directory}`,
            ),
          ),
        ];
        return (
          path.startsWith("/") &&
          parts.length > 0 &&
          !path.includes("\0") &&
          !parts.some((part) => part === "." || part === "..") &&
          !protectedPaths.some(
            (protectedPath) =>
              protectedPath === normalized ||
              protectedPath.startsWith(`${normalized}/`) ||
              normalized.startsWith(`${protectedPath}/`),
          )
        );
      }, "Cache mountPath must be absolute, without . or .., and must not cover worker homes, workspaces or credential directories"),
  })
  .strict();

/** Persistent `/workspace/personal` per (agent, slot). `sizeGb` applies to k8s only. */
export const RuntimePoolWorkspaceSchema = z
  .object({ sizeGb: z.number().int().min(1).max(1024).optional() })
  .strict();

export const RuntimePoolCreateSchema = z
  .object({
    name: z.string().min(1).max(200),
    kind: RuntimeProviderKindSchema,
    placements: z.array(z.string().min(1)).length(1),
    image: z.string().min(1).nullable().optional(),
    lifecycle: PoolLifecycleSchema.default("idle"),
    idleMinutes: z.number().int().positive().nullable().default(null),
    slotsPerRuntime: z.number().int().min(1).default(1),
    maxRuntimes: z.number().int().min(0).nullable().default(null),
    minRuntimes: z.number().int().min(0).default(0),
    delivery: DeliveryModeSchema.nullable().default(null),
    env: z.record(z.string(), z.string()).default({}),
    resources: RuntimeResourcesSchema.nullable().default(null),
    cache: RuntimePoolCacheSchema.nullable().default(null),
    workspace: RuntimePoolWorkspaceSchema.nullable().default(null),
    ttlSec: z.number().int().positive().nullable().default(null),
    enabled: z.boolean().default(true),
  })
  .strict();
export const RuntimePoolUpdateSchema = RuntimePoolCreateSchema.partial().extend({
  lifecycle: PoolLifecycleSchema.optional(),
  idleMinutes: z.number().int().positive().nullable().optional(),
  slotsPerRuntime: z.number().int().min(1).optional(),
  maxRuntimes: z.number().int().min(0).nullable().optional(),
  minRuntimes: z.number().int().min(0).optional(),
  delivery: DeliveryModeSchema.nullable().optional(),
  env: z.record(z.string(), z.string()).optional(),
  resources: RuntimeResourcesSchema.nullable().optional(),
  cache: RuntimePoolCacheSchema.nullable().optional(),
  workspace: RuntimePoolWorkspaceSchema.nullable().optional(),
  ttlSec: z.number().int().positive().nullable().optional(),
  enabled: z.boolean().optional(),
});
export const RuntimePoolSchema = RuntimePoolCreateSchema.extend({
  id: z.string(),
  resolvedImage: z.string().nullable(),
  consecutiveFailures: z.number().int(),
  circuitOpenUntil: z.string().nullable(),
  lastError: z.string().nullable(),
  lastErrorAt: z.string().nullable(),
  createdBy: z.string().nullable(),
  updatedBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).openapi("RuntimePool");
export type RuntimePool = z.infer<typeof RuntimePoolSchema>;
export const RuntimePoolCreateAgentSchema = z
  .object({
    name: z.string().min(1),
    isLead: z.boolean().optional(),
    harnessProvider: ProviderNameSchema.optional(),
    maxTasks: z.number().int().min(1).max(100).optional(),
    description: z.string().optional(),
    role: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine(
        (role) => !["lead", "extension"].includes(role.toLowerCase()),
        "Use isLead to select Lead status",
      )
      .optional(),
    capabilities: z.array(z.string()).optional(),
    templateId: z.string().min(1).optional(),
    agentProfile: z
      .object({
        id: z.string().min(1),
        revision: z.number().int().positive(),
        includeSetupScript: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (data) => !(data.templateId && data.agentProfile),
    "Select either agentProfile or templateId",
  );

/**
 * One worker process serving a logical agent. The `agents` row (AGENT_ID /
 * X-Agent-ID) keeps durable identity and the logical maxTasks policy; a
 * runtime instance carries only process-scoped state: liveness and its own
 * reported execution capacity. A logical agent may be served by 0..N runtime
 * instances; rows exist only for multi-runtime registrations
 * (MULTI_RUNTIME_ENABLED).
 */
export const RuntimeInstanceSchema = z
  .object({
    id: z.string(),
    agentId: z.string(),
    status: RuntimeInstanceStatusSchema,
    poolId: z.string().nullable().optional(),
    controllerId: z.string().nullable().optional(),
    externalHandle: z.record(z.string(), z.unknown()).nullable().optional(),
    provisionAttempts: z.number().int().optional(),
    provisionError: z.string().nullable().optional(),
    provisionRequestedAt: z.string().nullable().optional(),
    draining: z.boolean().optional(),
    idleSince: z.string().nullable().optional(),
    leaseExpiresAt: z.string().nullable().optional(),
    taskId: z.string().nullable().optional(),
    /** Persistent workspace slot (lowest free per agent); null without a pool workspace. */
    workspaceSlot: z.number().int().nullable().optional(),
    /** Runtime-local concurrent task capacity, self-reported at registration. */
    reportedSlots: z.number().int(),
    /** Process-local credential readiness; null when never reported. */
    credentialReady: z.boolean().nullable().optional(),
    /** Provider-neutral metadata; unused in the initial slice. */
    metadata: z.record(z.string(), z.unknown()).nullable(),
    lastSeenAt: z.iso.datetime(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .openapi("RuntimeInstance");

export type RuntimeInstanceStatus = z.infer<typeof RuntimeInstanceStatusSchema>;
export type RuntimeInstance = z.infer<typeof RuntimeInstanceSchema>;

// ============================================================================
// Workflow Engine Types
// ============================================================================

// --- Retry Policy ---

export const RetryPolicySchema = z
  .object({
    maxRetries: z.number().int().min(0).default(3),
    strategy: z.enum(["exponential", "static", "linear"]).default("exponential"),
    baseDelayMs: z.number().int().min(0).default(1000),
    maxDelayMs: z.number().int().min(0).default(60000),
  })
  .openapi("RetryPolicy");
export type RetryPolicy = z.infer<typeof RetryPolicySchema>;

/**
 * `failureReason` of a workflow-step task cut by a supersede (deploy drain,
 * heartbeat remediation). The workflow engine re-dispatches it once even
 * when the node declares no `retry` (see `scheduleTaskStepRetry`).
 */
export const SUPERSEDED_WORKFLOW_TASK_REASON = "superseded_workflow_task";

// --- Executor Metadata ---

export const ExecutorMetaSchema = z
  .object({
    runId: z.string().uuid(),
    stepId: z.string().uuid(),
    nodeId: z.string(),
    workflowId: z.string().uuid(),
    dryRun: z.boolean().default(false),
    requestedByUserId: z.string().optional(),
    // The node's declared-inputs interpolation context (aliases + builtins) as built
    // by buildNodeInterpolationCtx. Executors that defer interpolation (foreach's
    // per-item body pass) must use THIS — not the full run context — so deferred
    // config obeys the same explicit-dataflow boundary as normal node config.
    inputCtx: z.record(z.string(), z.unknown()).optional(),
  })
  .openapi("ExecutorMeta");
export type ExecutorMeta = z.infer<typeof ExecutorMetaSchema> & {
  /**
   * Aborted when the step's watchdog budget runs out (`startStepDeadline`).
   * Runtime-only, never serialized. An executor with a long or one-shot side
   * effect should forward it so a timed-out step stops instead of finishing.
   */
  signal?: AbortSignal;
  /**
   * Runtime-only. The swarm-script executor writes the script name it looked
   * up and the source it ran here, so the attempt's history row records what
   * ran even when the catalog changes or the step fails before any output.
   */
  scriptRun?: ScriptRunCapture;
};

/** What one swarm-script execution resolved; see `ExecutorMeta.scriptRun`. */
export interface ScriptRunCapture {
  scriptName?: string;
  source?: string;
}

// --- Validation ---

export const ValidationResultSchema = z
  .object({
    pass: z.boolean(),
    reasoning: z.string(),
    confidence: z.number().min(0).max(1),
  })
  .openapi("ValidationResult");
export type ValidationResult = z.infer<typeof ValidationResultSchema>;

export const StepValidationConfigSchema = z
  .object({
    executor: z.string().default("validate"),
    config: z.record(z.string(), z.unknown()),
    mustPass: z.boolean().default(false),
    retry: RetryPolicySchema.optional(),
  })
  .openapi("StepValidationConfig");
export type StepValidationConfig = z.infer<typeof StepValidationConfigSchema>;

export const SwarmScriptNodeConfigSchema = z
  .object({
    scriptName: z.string().min(1),
    scope: z.enum(["global", "agent"]).optional(),
    pinHash: z.string().min(1).optional(),
    args: z.record(z.string(), z.unknown()).optional(),
    fsMode: z.enum(["none", "workspace-rw"]).optional(),
    timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
  })
  .openapi("SwarmScriptNodeConfig");
export type SwarmScriptNodeConfig = z.infer<typeof SwarmScriptNodeConfigSchema>;

// --- Workflow Node (nodes-with-next) ---

export const WorkflowNodeSchema = z
  .object({
    id: z.string().describe("Unique node identifier, used in 'next' and 'inputs' mappings"),
    type: z
      .string()
      .describe(
        "Executor type: 'agent-task', 'script', 'swarm-script', 'raw-llm', 'system-one-decision', 'system-one-extraction', 'validate', 'property-match'",
      ),
    label: z.string().optional().describe("Human-readable label for UI display"),
    config: z
      .record(z.string(), z.unknown())
      .describe(
        "Executor-specific config. For agent-task: { template, outputSchema?, agentId?, routingReason?, routingNote?, tags?, priority?, dir?, vcsRepo?, model? }; configured agentId defaults routingReason to human_pinned. " +
          "For script: { runtime, script, args?, env?, timeout? }; env is a string-to-string map of environment variables with interpolated values and can be used alongside args. " +
          "For swarm-script: { scriptName, scope?, pinHash?, args?, fsMode?, timeoutMs? (1000-300000) }. " +
          "For system-one-decision (typed decisions, Jev by default): { provider? ('typesafe' default | 'openrouter' | 'laya'; a literal, never a {{token}}), state, questions: { <id>: { type: 'noul'|'choice'|'score', instructions, criteria? } }, returns: { <id>: { type } }, model? (provider-specific; unset = the provider's default, and laya has none so it sends no model and picks its own checkpoint), timeoutMs?, maxRetries? (0-3), humanReview? { band: { min, max } (0-1, inclusive), approvers: { users?, roles?, policy }, title?, timeout?, notifications? } }; each provider needs its own global secret (TYPESAFE_API_KEY, OPENROUTER_API_KEY, or LAYA_API_KEY; laya also needs the global config LAYA_URL), and a save warns and a run fails before any node executes when one is missing; system-one-decision nodes must not set retry or validation.retry. With humanReview, an answer whose confidence is inside the band waits for a person (human-in-the-loop approval), and next must map ports { approved, rejected?, timeout? }. " +
          "For system-one-extraction (typed extraction, Cloudflare Clairic by default): { provider? ('cloudflare'; a literal), state (text to read; may be empty when images are sent), fields: { <id>: { type: 'text'|'number'|'date'|'time'|'datetime'|'duration'|'list'|'estimate'|'forecast', instructions?, ...type options (number: unit?, integer?, decimals?; duration: unit? (seconds..years), integer?, decimals?; list: items ('text'|'number'|'date'); estimate: min, max, step?, scale?, unit?; forecast: min, max, horizon?, interval?, scale?, unit?; text/number/date/time/datetime/duration: null_threshold?) } }, images? (max 4 base64 data: URLs or { content_type, base64 }), referenceDate? (YYYY-MM-DD), model?, timeoutMs?, maxRetries? (0-3) }; output answers.<id> carries value (null when the input does not say), guess, p_null, confidence, span/spans, and for estimate/forecast median/p10/p90. Needs the global secret CLOUDFLARE_API_TOKEN (or CLOUDFLARE_API_KEY) and the global config CLOUDFLARE_ACCOUNT_ID; must not set retry or validation.retry. " +
          "Agent-task templates and ordinary config values support {{interpolation}} from the node's inputs context, including trigger and declared upstream aliases. " +
          "SECURITY: executable source for script/swarm-script nodes does not interpolate trigger.* or upstream node outputs; only input/workflow/swarm/run values are allowed in inline script source, and named swarm-script source is not workflow-interpolated. " +
          'Pass dynamic values through config.args instead (inline script receives them as argv, with runtime: "bash" running bash -c <script> ...args so args[0] is $0 and args[1] is $1; swarm-script receives its args object). Inline script nodes also accept config.env for environment variables. ' +
          "NOTE: config.outputSchema on agent-task nodes validates the AGENT's raw JSON output, " +
          "while node-level outputSchema validates the EXECUTOR's return value ({taskId, taskOutput}).",
      ),
    next: z
      .union([z.string(), z.array(z.string()), z.record(z.string(), z.string())])
      .optional()
      .describe(
        "Next node(s): string for simple chaining, string[] for fan-out to parallel nodes, or record for port-based routing ({pass: 'a', fail: 'b'})",
      ),
    validation: StepValidationConfigSchema.optional(),
    retry: RetryPolicySchema.optional(),
    // REQUIRED for cross-node data access; built-in context roots remain available without aliases.
    inputs: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        "REQUIRED for cross-node data access. Maps local names to context paths. " +
          "Without this, upstream step outputs are NOT available for interpolation; built-in trigger/input/workflow/swarm/run context remains available. " +
          'Example: { "cityData": "generate-city" } → use {{cityData.taskOutput.field}} in config templates. ' +
          'For trigger data: { "pr": "trigger.pullRequest" }. ' +
          "This mapping works in agent-task templates and ordinary config, but executable script/swarm-script source excludes trigger and upstream-output aliases. " +
          "Route those dynamic values through config.args (argv for inline scripts) instead; inline script nodes also accept config.env for environment variables.",
      ),
    inputSchema: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("JSON Schema to validate resolved inputs before execution"),
    outputSchema: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        "JSON Schema to validate the executor's output (e.g. {taskId, taskOutput} for agent-task). " +
          "Different from config.outputSchema which validates the agent's raw output.",
      ),
  })
  .openapi("WorkflowNode");
export type WorkflowNode = z.infer<typeof WorkflowNodeSchema>;

// --- Workflow Edge (derived — for UI rendering) ---

export const WorkflowEdgeSchema = z
  .object({
    id: z.string(),
    source: z.string(),
    sourcePort: z.string(),
    target: z.string(),
  })
  .openapi("WorkflowEdge");
export type WorkflowEdge = z.infer<typeof WorkflowEdgeSchema>;

// --- Workflow Definition (nodes-only, no explicit edges) ---

export const WorkflowDefinitionSchema = z
  .object({
    nodes: z.array(WorkflowNodeSchema).min(1),
    onNodeFailure: z
      .enum(["fail", "continue"])
      .default("fail")
      .describe(
        "Behavior when a node's task fails or is cancelled. " +
          "'fail' (default): mark the entire run as failed. " +
          "'continue': treat the failed node as completed with error output and proceed — " +
          "downstream convergence nodes receive '[FAILED: reason]' and can handle partial results.",
      ),
  })
  .openapi("WorkflowDefinition");
export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

// --- Workflow Patch Schemas ---

/** Partial node update — all fields optional, id is NOT included (comes from path/nodeId) */
export const WorkflowNodePatchSchema = WorkflowNodeSchema.partial().omit({ id: true });
export type WorkflowNodePatch = z.infer<typeof WorkflowNodePatchSchema>;

/** Bulk workflow patch — DAG operations plus optional metadata fields like triggerSchema */
export const WorkflowPatchSchema = z
  .object({
    update: z
      .array(
        z.object({
          nodeId: z.string().describe("ID of the node to update"),
          node: WorkflowNodePatchSchema.describe("Partial node data to merge"),
        }),
      )
      .optional()
      .describe("Nodes to update (partial merge)"),
    delete: z.array(z.string()).optional().describe("Node IDs to delete"),
    create: z.array(WorkflowNodeSchema).optional().describe("New nodes to add"),
    onNodeFailure: z
      .enum(["fail", "continue"])
      .optional()
      .describe("Update the definition-level onNodeFailure behavior"),
    triggerSchema: z
      .record(z.string(), z.unknown())
      .optional()
      .nullable()
      .describe(
        "Optional JSON-Schema describing the expected trigger payload shape. " +
          "Pass an object to set/replace; pass null to clear; omit to leave unchanged. " +
          "Validator subset: type, required, properties, enum, const, items. " +
          "Other JSON-Schema keywords are silently ignored.",
      ),
    params: z.record(z.string(), z.unknown()).optional(),
    requiredParams: z.array(z.string()).optional(),
    requires: z.array(AutomationIntegrationIdSchema).optional(),
  })
  .openapi("WorkflowPatch");
export type WorkflowPatch = z.infer<typeof WorkflowPatchSchema>;

/** Result of applying a patch — collects all errors instead of throwing on the first */
export interface PatchResult {
  definition: WorkflowDefinition;
  errors: string[];
}

// --- Trigger Configuration ---

// Presets only: Slack-style separate timestamp headers, asymmetric signatures,
// and generic signature-template DSLs are intentionally out of scope for v1.
// `standard-webhooks` follows https://www.standardwebhooks.com/ (symmetric v1 only):
// fixed webhook-id / webhook-timestamp / webhook-signature headers, so no `header`.
export const WebhookVerificationSchema = z.discriminatedUnion("format", [
  z.object({
    format: z.literal("hmac-sha256"),
    header: z
      .string()
      .default("X-Hub-Signature-256")
      .describe(
        "Header containing HMAC-SHA256 over the raw request body. Accepts sha256=<hex> or bare hex.",
      ),
  }),
  z.object({
    format: z.literal("hmac-sha1"),
    header: z
      .string()
      .default("X-Hub-Signature")
      .describe(
        "Header containing HMAC-SHA1 over the raw request body. Accepts sha1=<hex> or bare hex.",
      ),
  }),
  z.object({
    format: z.literal("timestamped-hmac-sha256"),
    header: z
      .string()
      .min(1)
      .describe(
        "Header containing comma-separated timestamp/signature pairs such as t=<timestamp>,v1=<hex>.",
      ),
    timestampKey: z.string().default("t").describe("Timestamp field key in the signature header"),
    signatureKey: z
      .string()
      .default("v1")
      .describe("Signature field key in the signature header; multiple entries are allowed"),
    toleranceSeconds: z
      .number()
      .int()
      .positive()
      .default(300)
      .describe("Maximum allowed clock skew, in seconds, for replay protection"),
  }),
  z.object({
    format: z.literal("token-equality"),
    header: z.string().min(1).describe("Header containing the shared token to compare"),
  }),
  z.object({
    format: z.literal("standard-webhooks"),
    toleranceSeconds: z
      .number()
      .int()
      .positive()
      .default(300)
      .describe("Maximum allowed clock skew, in seconds, for the webhook-timestamp header"),
  }),
]);
export type WebhookVerification = z.infer<typeof WebhookVerificationSchema>;

const WEBHOOK_FILTER_MAX_FIELDS = 32;
const WEBHOOK_FILTER_MAX_VALUES = 64;
const WEBHOOK_FILTER_MAX_STRING = 512;
const WEBHOOK_FILTER_MAX_HEADER_NAME = 128;
const WEBHOOK_FILTER_MAX_PATH = 256;
const WEBHOOK_FILTER_MAX_SEGMENTS = 12;
const WEBHOOK_FILTER_MAX_SEGMENT = 128;
/** HTTP token (RFC 9110 tchar), so header names cannot carry spaces or control characters. */
const WEBHOOK_FILTER_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export const WEBHOOK_FILTER_PRESETS = ["github", "gitlab", "standard-webhooks"] as const;
export const WebhookFilterPresetSchema = z.enum(WEBHOOK_FILTER_PRESETS);

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function webhookBodyPathIssue(path: string): string | null {
  if (path.length > WEBHOOK_FILTER_MAX_PATH) {
    return `body path is longer than ${WEBHOOK_FILTER_MAX_PATH} characters`;
  }
  const segments = path.split(".");
  if (segments.length > WEBHOOK_FILTER_MAX_SEGMENTS) {
    return `body path has more than ${WEBHOOK_FILTER_MAX_SEGMENTS} segments`;
  }
  for (const segment of segments) {
    if (segment.length === 0) return "body path has an empty segment";
    if (segment.length > WEBHOOK_FILTER_MAX_SEGMENT) {
      return `body path segment is longer than ${WEBHOOK_FILTER_MAX_SEGMENT} characters`;
    }
    if (hasControlCharacter(segment)) return "body path segment has a control character";
  }
  return null;
}

const webhookFilterHeaderValueSchema = z.union([
  z.string().min(1).max(WEBHOOK_FILTER_MAX_STRING),
  z.array(z.string().min(1).max(WEBHOOK_FILTER_MAX_STRING)).min(1).max(WEBHOOK_FILTER_MAX_VALUES),
]);

const webhookFilterBodyScalarSchema = z.union([
  z.string().max(WEBHOOK_FILTER_MAX_STRING),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

const webhookFilterBodyValueSchema = z.union([
  webhookFilterBodyScalarSchema,
  z.array(webhookFilterBodyScalarSchema).min(1).max(WEBHOOK_FILTER_MAX_VALUES),
]);

export const WebhookDeliveryFilterSchema = z
  .strictObject({
    headers: z
      .record(z.string().min(1).max(WEBHOOK_FILTER_MAX_HEADER_NAME), webhookFilterHeaderValueSchema)
      .optional()
      .describe(
        "Header name to one exact value, or a list of exact values. Names are matched case-insensitively. Every entry must match.",
      ),
    body: z
      .record(z.string().min(1).max(WEBHOOK_FILTER_MAX_PATH), webhookFilterBodyValueSchema)
      .optional()
      .describe(
        "Dot path into the JSON body, to one exact scalar or a list of scalars. A numeric segment indexes an array (commits.0.id). No type coercion. Every entry must match.",
      ),
  })
  .superRefine((filter, ctx) => {
    const headerNames = filter.headers ? Object.keys(filter.headers) : [];
    const bodyPaths = filter.body ? Object.keys(filter.body) : [];
    if (headerNames.length + bodyPaths.length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "filter needs at least one header or body field",
      });
    }
    if (headerNames.length > WEBHOOK_FILTER_MAX_FIELDS) {
      ctx.addIssue({
        code: "custom",
        message: `filter has more than ${WEBHOOK_FILTER_MAX_FIELDS} headers`,
        path: ["headers"],
      });
    }
    if (bodyPaths.length > WEBHOOK_FILTER_MAX_FIELDS) {
      ctx.addIssue({
        code: "custom",
        message: `filter has more than ${WEBHOOK_FILTER_MAX_FIELDS} body fields`,
        path: ["body"],
      });
    }
    const seenHeaders = new Set<string>();
    for (const name of headerNames) {
      if (!WEBHOOK_FILTER_HEADER_NAME.test(name)) {
        ctx.addIssue({
          code: "custom",
          message: "header name must be an HTTP token",
          path: ["headers", name],
        });
      }
      const folded = name.toLowerCase();
      if (seenHeaders.has(folded)) {
        ctx.addIssue({
          code: "custom",
          message: "duplicate header name",
          path: ["headers", name],
        });
      }
      seenHeaders.add(folded);
    }
    for (const path of bodyPaths) {
      const issue = webhookBodyPathIssue(path);
      if (issue) {
        ctx.addIssue({ code: "custom", message: issue, path: ["body", path] });
      }
    }
  })
  .describe(
    "AND of header and JSON body allowlists. A delivery that misses is acknowledged with 200 and creates no run.",
  );
export type WebhookDeliveryFilter = z.infer<typeof WebhookDeliveryFilterSchema>;

/** Bus events that start workflows with a matching `event` trigger. */
export const WORKFLOW_EVENT_TRIGGER_NAMES = [
  "slack.message",
  "azure-devops.work_item.assigned",
  "azure-devops.work_item.commented",
  "github.pull_request.opened",
  "github.pull_request.ready_for_review",
  "github.pull_request.synchronize",
  "github.pull_request.closed",
  "github.issue.opened",
  "github.issue.assigned",
  "github.issue.labeled",
  "github.issue_comment.created",
  "github.check_suite.completed",
  "jira.issue.assigned",
  "jira.issue.commented",
  "jira.issue.transitioned",
] as const;
export type WorkflowEventTriggerName = (typeof WORKFLOW_EVENT_TRIGGER_NAMES)[number];

const matchValue = (what: string) =>
  z.string().trim().min(1).describe(`${what} Compared case-insensitively.`);

export const EventTriggerMatchSchema = z
  .object({
    repo: matchValue("GitHub repository `owner/name` (payload `repo`)."),
    project: matchValue("Jira project key (payload `project`)."),
    label: matchValue(
      "Label. On a `labeled` event, the label the event added; otherwise any current label (payload `labels`).",
    ),
    assignee: matchValue(
      "Assignee. On an `assigned` event, the new assignee (GitHub login, Jira display name or accountId); otherwise any current assignee.",
    ),
    status: matchValue("Jira status the issue moved to (payload `status`)."),
  })
  .partial()
  .strict()
  .describe(
    "Start a run only when every given field matches the event payload. A field the payload lacks never matches.",
  );
export type EventTriggerMatch = z.infer<typeof EventTriggerMatchSchema>;
export type EventTriggerMatchField = keyof EventTriggerMatch;

/** Match fields an event trigger accepts, by event family. */
export function eventTriggerMatchFields(eventName: string): EventTriggerMatchField[] {
  if (eventName.startsWith("github.")) return ["repo", "label", "assignee"];
  if (eventName.startsWith("jira.")) return ["project", "label", "assignee", "status"];
  return [];
}

export const TriggerConfigSchema = z
  .discriminatedUnion("type", [
    z.object({
      type: z.literal("webhook"),
      hmacSecret: z.string().optional(),
      hmacHeader: z
        .string()
        .default("X-Hub-Signature-256")
        .describe(
          "Legacy HMAC header for webhook verification. Prefer verification.header for new workflows.",
        ),
      verification: WebhookVerificationSchema.optional().describe(
        "Optional webhook verification format. Omit to keep legacy HMAC-SHA256 behavior with fallback header scanning.",
      ),
      events: z
        .array(z.string().min(1))
        .optional()
        .describe(
          "Deprecated alias of one delivery-filter clause, AND-ed with filter. Matched exactly against eventHeader, or against the preset event field when eventHeader is omitted: X-GitHub-Event (github, and the default), X-Gitlab-Event (gitlab), or JSON body type (standard-webhooks). A miss returns 200 skipped with reason event-not-allowed and creates no run. Omit or leave empty to add no event clause.",
        ),
      eventHeader: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Deprecated. Header read for events. The name lookup is case-insensitive and the value is exact. Overrides preset. Defaults to X-GitHub-Event when preset is omitted.",
        ),
      preset: WebhookFilterPresetSchema.optional().describe(
        "Optional sender preset for the events allowlist. github reads X-GitHub-Event, gitlab reads X-Gitlab-Event, and standard-webhooks reads the JSON body field type. A preset alone does not filter. Ignored when eventHeader is set.",
      ),
      filter: WebhookDeliveryFilterSchema.optional().describe(
        "Header and JSON body allowlists, AND-ed with events. Evaluated after signature verification and before a run is saved. A miss returns 200 skipped with reason filter-not-matched and creates no run.",
      ),
    }),
    z.object({
      type: z.literal("schedule"),
      scheduleId: z.string().uuid(),
    }),
    z.object({
      type: z.literal("event"),
      eventName: z.enum(WORKFLOW_EVENT_TRIGGER_NAMES),
      match: EventTriggerMatchSchema.optional(),
    }),
  ])
  .superRefine((trigger, ctx) => {
    if (trigger.type === "event" && trigger.match) {
      const allowed = eventTriggerMatchFields(trigger.eventName);
      for (const field of Object.keys(trigger.match)) {
        if (!allowed.includes(field as EventTriggerMatchField)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: allowed.length
              ? `match.${field} is not supported on ${trigger.eventName}; use ${allowed.join(", ")}`
              : `${trigger.eventName} takes no match fields`,
            path: ["match", field],
          });
        }
      }
    }
    if (trigger.type === "webhook" && trigger.verification && !trigger.hmacSecret) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "hmacSecret is required when verification is configured",
        path: ["hmacSecret"],
      });
    }
  });
export type TriggerConfig = z.infer<typeof TriggerConfigSchema>;

// --- Cooldown Configuration ---

export const CooldownConfigSchema = z
  .object({
    hours: z.number().min(0).optional(),
    minutes: z.number().min(0).optional(),
    seconds: z.number().min(0).optional(),
    // "finish" (default): also wait out the window after the last successful
    // run finished. "start": count only from run starts, so a long run never
    // pushes the next fixed-time trigger out.
    from: z.enum(["finish", "start"]).optional(),
  })
  .refine((v) => v.hours !== undefined || v.minutes !== undefined || v.seconds !== undefined, {
    message: "At least one of hours, minutes, or seconds is required",
  });
export type CooldownConfig = z.infer<typeof CooldownConfigSchema>;

// --- Input Value Resolution ---

export const InputValueSchema = z.union([
  z.string().regex(/^\$\{.+\}$/), // env var: ${MY_VAR}
  z.string().regex(/^secret\..+$/), // swarm secret: secret.OPENAI_KEY
  z.string(), // literal value
]);
export type InputValue = z.infer<typeof InputValueSchema>;

// --- Workflow Template ---

export const WorkflowTemplateSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    description: z.string(),
    category: z.string(),
    variables: z.array(
      z.object({
        name: z.string(),
        description: z.string(),
        type: z.enum(["string", "number", "boolean"]),
        default: z.unknown().optional(),
        required: z.boolean().default(true),
      }),
    ),
    definition: WorkflowDefinitionSchema,
  })
  .openapi("WorkflowTemplate");
export type WorkflowTemplate = z.infer<typeof WorkflowTemplateSchema>;

// --- Workflow Snapshot (for version history) ---

const WorkflowSnapshotSchema = z
  .object({
    name: z.string(),
    description: z.string().optional(),
    definition: WorkflowDefinitionSchema,
    triggers: z.array(TriggerConfigSchema),
    cooldown: CooldownConfigSchema.optional(),
    input: z.record(z.string(), InputValueSchema).optional(),
    triggerSchema: z.record(z.string(), z.unknown()).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    requiredParams: z.array(z.string()).optional(),
    requires: z.array(AutomationIntegrationIdSchema).optional(),
    dir: z.string().min(1).startsWith("/").optional(),
    vcsRepo: z.string().min(1).optional(),
    enabled: z.boolean(),
  })
  .openapi("WorkflowSnapshot");
export type WorkflowSnapshot = z.infer<typeof WorkflowSnapshotSchema>;

// --- Workflow ---

export const WorkflowSchema = z
  .object({
    managedBy: ManagedBySchema.nullable().optional(),
    dependencyError: z.string().optional(),
    id: z.string().uuid(),
    key: AssetKeySchema,
    name: z.string(),
    description: z.string().optional(),
    enabled: z.boolean(),
    definition: WorkflowDefinitionSchema,
    triggers: z.array(TriggerConfigSchema).default([]),
    cooldown: CooldownConfigSchema.optional(),
    input: z.record(z.string(), InputValueSchema).optional(),
    triggerSchema: z.record(z.string(), z.unknown()).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    requiredParams: z.array(z.string()).optional(),
    requires: z.array(AutomationIntegrationIdSchema).optional(),
    dir: z.string().min(1).startsWith("/").optional(),
    vcsRepo: z.string().min(1).optional(),
    createdByAgentId: z.string().optional(),
    updatedByAgentId: z.string().optional(),
    createdAt: z.string(),
    lastUpdatedAt: z.string(),
    createdBy: z.string().optional(),
    updatedBy: z.string().optional(),
    favorite: z.boolean().optional(),
  })
  .openapi("Workflow");
export type Workflow = z.infer<typeof WorkflowSchema>;

// --- Workflow Version ---

export const WorkflowVersionSchema = z
  .object({
    id: z.string().uuid(),
    workflowId: z.string().uuid(),
    version: z.number().int().min(1),
    snapshot: WorkflowSnapshotSchema,
    changedByAgentId: z.string().optional(),
    createdAt: z.string(),
  })
  .openapi("WorkflowVersion");
export type WorkflowVersion = z.infer<typeof WorkflowVersionSchema>;

// ---------------------------------------------------------------------------
// Pages — DB-backed lightweight artifacts (HTML or JSON spec) stored in
// SQLite and served at /p/:id. See plan: thoughts/taras/plans/2026-05-12-db-backed-pages/.
// PageContentTypeSchema + PageAuthModeSchema MUST stay in sync with the SQL
// CHECK constraints in src/be/migrations/148_pages_svg.sql.
// ---------------------------------------------------------------------------

export const PageContentTypeSchema = z.enum(["text/html", "application/json", "image/svg+xml"]);
export type PageContentType = z.infer<typeof PageContentTypeSchema>;

export const PageAuthModeSchema = z.enum(["public", "authed", "password"]);
export type PageAuthMode = z.infer<typeof PageAuthModeSchema>;

// Per-page theme overrides as stored: page token names (`--color-primary`,
// `--radius-lg`) mapped to CSS values, per mode. Writes go through
// `importThemeTokens` (src/themes/import.ts), which maps outside names onto the
// token contract and checks every value, so the stored form is always normalized.
export const PageThemeTokensSchema = z
  .object({
    light: z.record(z.string(), z.string()),
    dark: z.record(z.string(), z.string()),
  })
  .openapi("PageThemeTokens");

// Write-side `themeTokens` input, mirroring `ThemeImportInput` (src/themes/import.ts)
// as one flat object: the default `tokens` format sends `light` / `dark` maps,
// the `css` format sends a CSS variable block. `importThemeTokens` checks which
// fields go with which format, so a mismatch gets a precise error message. The
// `format` enum is the importer's own list, so a new importer needs no change
// here unless it takes a new payload field.
export const PageThemeTokensInputSchema = z.strictObject({
  format: z.enum(THEME_IMPORT_FORMATS).optional(),
  light: z.record(z.string(), z.string()).optional(),
  dark: z.record(z.string(), z.string()).optional(),
  css: z.string().optional(),
});
export type PageThemeTokensInput = z.infer<typeof PageThemeTokensInputSchema>;

// The org design system (KV `design-system` / `org`, src/themes/design-system.ts).
// It restyles every designVersion 2 page that sets no `theme`.
export const DesignSystemStatusSchema = z.enum(["active", "declined"]);
export const DesignSystemModeSchema = z.enum(["viewer", "light", "dark"]);
export const DesignSystemSourceSchema = z.object({
  kind: z.enum(["manual", "website", "brand-kit", "preset"]),
  ref: z.string().max(2048).optional(),
  extractedAt: z.string().max(64).optional(),
});
export const DesignSystemLogoSchema = z.object({
  url: z.string().min(1).max(2048),
  alt: z.string().min(1).max(200),
});

export const DesignSystemSchema = z
  .object({
    v: z.literal(1),
    status: DesignSystemStatusSchema,
    basePreset: z.string(),
    tokens: PageThemeTokensSchema,
    fontsHref: z.string().optional(),
    logo: DesignSystemLogoSchema.optional(),
    mode: DesignSystemModeSchema,
    chartPalette: z.array(z.string()).optional(),
    source: DesignSystemSourceSchema,
    updatedBy: z.string().nullable(),
    updatedByAgentId: z.string().optional(),
    updatedAt: z.string(),
  })
  .openapi("DesignSystem");
export type DesignSystem = z.infer<typeof DesignSystemSchema>;

export const DesignSystemInputSchema = z.strictObject({
  status: DesignSystemStatusSchema.optional().describe(
    '"active" (default) saves the design system. "declined" records that the requester does not want one, so agents stop asking. A declined record keeps only `source`.',
  ),
  basePreset: z
    .string()
    .optional()
    .describe("Preset id the tokens apply on top of, for example hive or paper. Default hive."),
  themeTokens: PageThemeTokensInputSchema.optional().describe(
    'Token overrides on top of the base preset, in the same formats as create_page themeTokens: { light, dark } maps, or { format: "css", css } with a shadcn, tweakcn or Tailwind v4 variable block.',
  ),
  fontsHref: z
    .string()
    .max(2048)
    .optional()
    .describe(
      "Google Fonts stylesheet URL (https://fonts.googleapis.com/...) that loads the fonts the tokens name.",
    ),
  logo: DesignSystemLogoSchema.optional().describe("https logo URL and its alt text."),
  mode: DesignSystemModeSchema.optional().describe(
    '"viewer" (default) follows the viewer\'s light or dark mode. "light" or "dark" locks every page to that mode.',
  ),
  chartPalette: z
    .array(z.string())
    .max(12)
    .optional()
    .describe("Ordered chart series colors, as CSS color values."),
  source: DesignSystemSourceSchema.optional().describe(
    "Where the design system came from. Default { kind: manual }.",
  ),
});
export type DesignSystemInput = z.infer<typeof DesignSystemInputSchema>;

// PageSnapshot captures the mutable content fields frozen per-version in
// page_versions.snapshot. Omits id / agentId / slug / timestamps (these are
// invariant across versions for a given page id; the slug is a parent-only
// identifier). The design fields are optional because snapshots taken before
// design version 2 do not carry them (they read as design version 1).
export const PageSnapshotSchema = z
  .object({
    title: z.string(),
    description: z.string().optional(),
    contentType: PageContentTypeSchema,
    authMode: PageAuthModeSchema,
    passwordHash: z.string().optional(),
    body: z.string(),
    needsCredentials: z.array(z.string()).optional(),
    theme: z.string().nullable().optional(),
    themeTokens: PageThemeTokensSchema.nullable().optional(),
    designVersion: z.number().int().min(1).optional(),
  })
  .openapi("PageSnapshot");
export type PageSnapshot = z.infer<typeof PageSnapshotSchema>;

export const PageSchema = z
  .object({
    id: z.string(),
    key: AssetKeySchema,
    agentId: z.string(),
    slug: z.string(),
    title: z.string(),
    description: z.string().optional(),
    contentType: PageContentTypeSchema,
    authMode: PageAuthModeSchema,
    passwordHash: z.string().optional(),
    body: z.string(),
    needsCredentials: z.array(z.string()).optional(),
    theme: z.string().nullable(),
    themeTokens: PageThemeTokensSchema.nullable(),
    designVersion: z.number().int().min(1),
    viewCount: z.number().int().min(0).default(0),
    createdAt: z.string(),
    updatedAt: z.string(),
    favorite: z.boolean().optional(),
  })
  .openapi("Page");
export type Page = z.infer<typeof PageSchema>;

// ---------------------------------------------------------------------------
// Slim list-endpoint variants
// ---------------------------------------------------------------------------
// List endpoints default to these slimmed shapes — heavy fields (`body`,
// `definition`, `taskTemplate`, full task text, …) are stripped because list
// views never render them and they are all available via the get-by-id
// endpoints. Callers that still need the full shape opt in with `?fields=full`
// (HTTP) or `includeFull: true` (MCP). See the PR for per-endpoint sizes.

/** `/api/workflows` list item — drops `definition` + trigger config, keeps a derived `nodeCount`. */
export type WorkflowSummary = Omit<
  Workflow,
  "definition" | "triggers" | "cooldown" | "input" | "triggerSchema"
> & { nodeCount: number };

/**
 * `/api/pages` list item: drops the (potentially huge) `body` and `passwordHash`,
 * plus the design fields (`theme`, `themeTokens`, `designVersion`). List views do
 * not render a page, so those only come with `?fields=full` or the get-by-id route.
 */
export type PageSummary = Omit<
  Page,
  "body" | "passwordHash" | "theme" | "themeTokens" | "designVersion"
>;

/** `/api/schedules` list item — swaps the full `taskTemplate` for a short preview. */
export type ScheduledTaskSummary = Omit<ScheduledTask, "taskTemplate"> & {
  taskTemplatePreview: string;
};

/**
 * `/api/tasks` + `/api/sessions` list item — a strict subset of `AgentTask`.
 * The `task` text is truncated to a bounded preview (~300 chars) and the
 * completion/integration/context blobs (`output`, `failureReason`, `vcs*`,
 * `slack*`, `agentmail*`, `providerMeta`, …) are dropped. Because every field
 * here also exists on `AgentTask` (with the dropped ones optional), an
 * `AgentTaskSummary` value is assignable wherever an `AgentTask` is expected —
 * existing consumers keep compiling. The full brief is on `get-task-details` /
 * `GET /api/tasks/{id}` (or pass `?fields=full`). The MCP `get-tasks` tool
 * re-exposes the truncated text as a distinct `taskPreview` field.
 */
export type AgentTaskSummary = Pick<
  AgentTask,
  | "id"
  | "key"
  | "agentId"
  | "creatorAgentId"
  | "task"
  | "title"
  | "status"
  | "source"
  | "taskType"
  | "tags"
  | "priority"
  | "dependsOn"
  | "offeredTo"
  | "acceptedAt"
  | "parentTaskId"
  | "scheduleId"
  | "model"
  | "modelTier"
  | "resolvedModel"
  | "modelSource"
  | "modelAlias"
  | "effort"
  | "resolvedEffort"
  | "profile"
  | "resolvedProfile"
  | "modelGroup"
  | "provider"
  | "requestedByUserId"
  | "progress"
  | "createdAt"
  | "lastUpdatedAt"
  | "finishedAt"
  | "statusKind"
  | "peakContextPercent"
  | "totalCostUsd"
>;

/**
 * `/api/tasks?fields=timeline` list item: only what the dashboard activity
 * timeline draws (lane, bar extent, label, hover stats). Same bounded `task`
 * preview as `AgentTaskSummary`.
 */
export type AgentTaskTimelineItem = Pick<
  AgentTask,
  | "id"
  | "agentId"
  | "parentTaskId"
  | "task"
  | "title"
  | "status"
  | "createdAt"
  | "lastUpdatedAt"
  | "finishedAt"
  | "peakContextTokens"
  | "totalCostUsd"
>;

export const PageVersionSchema = z
  .object({
    id: z.string(),
    pageId: z.string(),
    version: z.number().int().min(1),
    snapshot: PageSnapshotSchema,
    changedByAgentId: z.string().optional(),
    createdAt: z.string(),
  })
  .openapi("PageVersion");
export type PageVersion = z.infer<typeof PageVersionSchema>;

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

const MetricParamSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type MetricParam = z.infer<typeof MetricParamSchema>;
const MetricVariableTypeSchema = z.enum(["text", "number", "select"]);

export const MetricFormatSchema = z.enum(["number", "integer", "currency", "percent", "duration"]);
export type MetricFormat = z.infer<typeof MetricFormatSchema>;

export const MetricVisualizationSchema = z.enum([
  "stat",
  "table",
  "bar",
  "line",
  "multi-bar",
  "multi-line",
]);
export type MetricVisualization = z.infer<typeof MetricVisualizationSchema>;

const MetricQuerySchema = z.object({
  sql: z.string().min(1).max(10_000),
  params: z.array(MetricParamSchema).optional(),
  maxRows: z.number().int().min(1).max(500).optional(),
});

export const MetricVariableSchema = z
  .object({
    key: z
      .string()
      .min(1)
      .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/),
    label: z.string().min(1).optional(),
    type: MetricVariableTypeSchema.default("text"),
    defaultValue: MetricParamSchema.optional(),
    options: z
      .array(
        z.object({
          label: z.string().min(1),
          value: MetricParamSchema,
        }),
      )
      .optional(),
    optionsQuery: z
      .object({
        sql: z.string().min(1).max(10_000),
        valueKey: z.string().min(1),
        labelKey: z.string().min(1).optional(),
      })
      .optional(),
  })
  .openapi("MetricVariable");
export type MetricVariable = z.infer<typeof MetricVariableSchema>;

export const MetricVizConfigSchema = z
  .object({
    type: MetricVisualizationSchema,
    x: z.string().optional(),
    y: z.string().optional(),
    series: z.array(z.string()).optional(),
    label: z.string().optional(),
    value: z.string().optional(),
    columns: z
      .array(
        z.object({
          key: z.string(),
          label: z.string().optional(),
          format: MetricFormatSchema.optional(),
        }),
      )
      .optional(),
    format: MetricFormatSchema.optional(),
  })
  .openapi("MetricVizConfig");
export type MetricVizConfig = z.infer<typeof MetricVizConfigSchema>;

export const MetricWidgetSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    description: z.string().optional(),
    query: MetricQuerySchema,
    viz: MetricVizConfigSchema,
    colSpan: z.number().int().min(1).max(4).optional(),
    rowSpan: z.number().int().min(1).max(4).optional(),
  })
  .openapi("MetricWidget");
export type MetricWidget = z.infer<typeof MetricWidgetSchema>;

export const MetricDefinitionSchema = z
  .object({
    version: z.literal(1),
    widgets: z.array(MetricWidgetSchema).min(1).max(24),
    variables: z.array(MetricVariableSchema).max(12).optional(),
    layout: z
      .object({
        columns: z.number().int().min(1).max(4).optional(),
      })
      .optional(),
    refreshSeconds: z.number().int().min(5).max(3600).optional(),
  })
  .openapi("MetricDefinition");
export type MetricDefinition = z.infer<typeof MetricDefinitionSchema>;

export const MetricSnapshotSchema = z
  .object({
    title: z.string(),
    description: z.string().optional(),
    definition: MetricDefinitionSchema,
  })
  .openapi("MetricSnapshot");
export type MetricSnapshot = z.infer<typeof MetricSnapshotSchema>;

export const MetricSchema = z
  .object({
    id: z.string(),
    agentId: z.string(),
    slug: z.string(),
    title: z.string(),
    description: z.string().optional(),
    definition: MetricDefinitionSchema,
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("Metric");
export type Metric = z.infer<typeof MetricSchema>;

export type MetricSummary = Omit<Metric, "definition">;

export const MetricVersionSchema = z
  .object({
    id: z.string(),
    metricId: z.string(),
    version: z.number().int().min(1),
    snapshot: MetricSnapshotSchema,
    changedByAgentId: z.string().optional(),
    createdAt: z.string(),
  })
  .openapi("MetricVersion");
export type MetricVersion = z.infer<typeof MetricVersionSchema>;

// --- Workflow Run ---

export const WorkflowRunStatusSchema = z.enum([
  "running",
  "waiting",
  "completed",
  "failed",
  "skipped",
  "cancelled",
]);
export type WorkflowRunStatus = z.infer<typeof WorkflowRunStatusSchema>;

export const WorkflowRunSchema = z
  .object({
    id: z.string().uuid(),
    workflowId: z.string().uuid(),
    status: WorkflowRunStatusSchema,
    triggerData: z.unknown().optional(),
    context: z.record(z.string(), z.unknown()).optional(),
    error: z.string().optional(),
    createdBy: z.string().optional(),
    startedAt: z.string(),
    lastUpdatedAt: z.string(),
    finishedAt: z.string().optional(),
    /** The `sub-workflow` step that started this run. Unset on a top-level run. */
    parentStepId: z.string().optional(),
    /**
     * The parent step's attempt (its `retryCount`) that started this run. A
     * step has at most one child per attempt, so `(parentStepId,
     * parentStepAttempt)` identifies the invocation; a node `retry` adds a
     * child with the next attempt. Unset on a top-level run.
     */
    parentStepAttempt: z.number().int().min(0).optional(),
    /** Set when this run was triggered by a schedule. */
    scheduleId: z.string().optional(),
  })
  .openapi("WorkflowRun");

/** The run and `sub-workflow` step that started a child run. */
export const WorkflowRunParentSchema = z
  .object({
    runId: z.string(),
    workflowId: z.string(),
    stepId: z.string(),
    nodeId: z.string(),
  })
  .openapi("WorkflowRunParent");
export type WorkflowRun = z.infer<typeof WorkflowRunSchema>;

/** List row of a run: no `context`, which `GET /api/workflow-runs/{id}` serves. */
export const WorkflowRunSummarySchema = WorkflowRunSchema.omit({ context: true }).openapi(
  "WorkflowRunSummary",
);
export type WorkflowRunSummary = z.infer<typeof WorkflowRunSummarySchema>;

// --- Script Workflow Runs ---

export const ScriptRunStatusSchema = z.enum([
  "running",
  "paused",
  "completed",
  "failed",
  "cancelled",
  "aborted_limit",
]);
export type ScriptRunStatus = z.infer<typeof ScriptRunStatusSchema>;

export const TERMINAL_SCRIPT_RUN_STATUSES = [
  "completed",
  "failed",
  "cancelled",
  "aborted_limit",
] as const;
export type TerminalScriptRunStatus = (typeof TERMINAL_SCRIPT_RUN_STATUSES)[number];

// `workflow` = durable background run launched via /api/script-runs (has a journal).
// `inline` = synchronous one-off run via /api/scripts/run (no journal).
export const ScriptRunKindSchema = z.enum(["workflow", "inline"]);
export type ScriptRunKind = z.infer<typeof ScriptRunKindSchema>;

export const ScriptRunSchema = z
  .object({
    objectScriptId: z.string().optional(),
    objectId: z.string().optional(),
    objectMethod: z.string().optional(),
    id: z.string().uuid(),
    agentId: z.string(),
    scriptName: z.string().optional(),
    source: z.string(),
    args: z.unknown(),
    kind: ScriptRunKindSchema,
    status: ScriptRunStatusSchema,
    pid: z.number().int().optional(),
    startedAt: z.string(),
    finishedAt: z.string().optional(),
    output: z.unknown().optional(),
    error: z.string().optional(),
    lastHeartbeatAt: z.string().optional(),
    idempotencyKey: z.string().optional(),
    requestedByUserId: z.string().optional(),
    /** Task whose session launched the run; the follow-up re-delegation guard reads it. */
    sourceTaskId: z.string().optional(),
    /** Workflow step that ran this script (`workflowRunId` set) or whose script called it. */
    sourceStepId: z.string().optional(),
    /** Set only on the row of a workflow swarm-script step: the run that step belongs to. */
    workflowRunId: z.string().optional(),
    /** Set when this script run was triggered by a schedule. */
    scheduleId: z.string().optional(),
  })
  .openapi("ScriptRun");
export type ScriptRun = z.infer<typeof ScriptRunSchema>;

export const ScriptRunListItemSchema = ScriptRunSchema.omit({
  source: true,
  args: true,
  output: true,
  sourceTaskId: true,
});
export type ScriptRunListItem = z.infer<typeof ScriptRunListItemSchema>;

export const ScriptRunJournalEntrySchema = z
  .object({
    id: z.string().uuid(),
    runId: z.string().uuid(),
    stepKey: z.string(),
    stepType: z.string(),
    config: z.record(z.string(), z.unknown()),
    status: z.enum(["completed", "failed"]),
    result: z.unknown().optional(),
    error: z.string().optional(),
    startedAt: z.string(),
    completedAt: z.string().optional(),
    durationMs: z.number().optional(),
  })
  .openapi("ScriptRunJournalEntry");
export type ScriptRunJournalEntry = z.infer<typeof ScriptRunJournalEntrySchema>;

// --- Workflow Run Step ---

export const WorkflowRunStepStatusSchema = z.enum([
  "pending",
  "running",
  "waiting",
  "completed",
  "failed",
  "skipped",
  "cancelled",
]);
export type WorkflowRunStepStatus = z.infer<typeof WorkflowRunStepStatusSchema>;

export const WorkflowRunStepSchema = z
  .object({
    id: z.string().uuid(),
    runId: z.string().uuid(),
    nodeId: z.string(),
    nodeType: z.string(),
    status: WorkflowRunStepStatusSchema,
    input: z.unknown().optional(),
    output: z.unknown().optional(),
    error: z.string().optional(),
    startedAt: z.string(),
    finishedAt: z.string().optional(),
    retryCount: z.number().int().min(0).default(0),
    maxRetries: z.number().int().min(0).default(3),
    nextRetryAt: z.string().optional(),
    idempotencyKey: z.string().optional(),
    diagnostics: z.string().optional(),
    nextPort: z.string().optional(),
  })
  .openapi("WorkflowRunStep");
export type WorkflowRunStep = z.infer<typeof WorkflowRunStepSchema>;

/**
 * Step of `GET /api/workflow-runs/{id}?fields=slim`: no `input`, the context
 * snapshot taken when the step started. Loops repeat it once per iteration.
 */
export const WorkflowRunStepSlimSchema = WorkflowRunStepSchema.omit({ input: true }).openapi(
  "WorkflowRunStepSlim",
);
export type WorkflowRunStepSlim = z.infer<typeof WorkflowRunStepSlimSchema>;

// --- Wait State (workflow `wait` node side table) ---

export const WaitModeSchema = z.enum(["time", "event"]);
export type WaitMode = z.infer<typeof WaitModeSchema>;

export const WaitStateStatusSchema = z.enum(["pending", "fired", "timeout"]);
export type WaitStateStatus = z.infer<typeof WaitStateStatusSchema>;

/**
 * Row shape for `wait_states` table — keep in sync with
 * `src/be/migrations/049_wait_states.sql`.
 *
 * - `mode='time'`: `wakeUpAt` is set; `eventName`/`eventFilter`/`expiresAt` are null.
 * - `mode='event'`: `eventName` is set; `eventFilter` is optional (flat
 *   key/dot-path object OR arrow-fn body string); `expiresAt` is set when the
 *   wait carries a timeout.
 */
export const WaitStateRowSchema = z
  .object({
    id: z.string(),
    workflowRunId: z.string(),
    workflowRunStepId: z.string(),
    mode: WaitModeSchema,
    wakeUpAt: z.string().nullable(),
    eventName: z.string().nullable(),
    eventFilter: z.union([z.record(z.string(), z.unknown()), z.string()]).nullable(),
    expiresAt: z.string().nullable(),
    status: WaitStateStatusSchema,
    firedPayload: z.unknown().nullable(),
    resolvedAt: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    eventScope: z.enum(["run", "global"]),
  })
  .openapi("WaitStateRow");
export type WaitStateRow = z.infer<typeof WaitStateRowSchema>;

// ============================================================================
// Prompt Template Types
// ============================================================================

export const PromptTemplateScopeSchema = z.enum(["global", "agent", "repo"]);
export const PromptTemplateStateSchema = z.enum([
  "enabled",
  "default_prompt_fallback",
  "skip_event",
]);

export const PromptTemplateSchema = z
  .object({
    id: z.string(),
    eventType: z.string(),
    scope: PromptTemplateScopeSchema,
    scopeId: z.string().nullable(),
    state: PromptTemplateStateSchema,
    body: z.string(),
    isDefault: z.boolean(),
    version: z.number(),
    createdBy: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("PromptTemplate");
export type PromptTemplate = z.infer<typeof PromptTemplateSchema>;

export const PromptTemplateHistorySchema = z
  .object({
    id: z.string(),
    templateId: z.string(),
    version: z.number(),
    body: z.string(),
    state: z.string(),
    changedBy: z.string().nullable(),
    changedAt: z.string(),
    changeReason: z.string().nullable(),
  })
  .openapi("PromptTemplateHistory");
export type PromptTemplateHistory = z.infer<typeof PromptTemplateHistorySchema>;

// ============================================================================
// Script Types
// ============================================================================

export const ScriptScopeSchema = z.enum(["global", "agent"]);
export type ScriptScope = z.infer<typeof ScriptScopeSchema>;

export const ScriptFsModeSchema = z.enum(["none", "workspace-rw"]);
export type ScriptFsMode = z.infer<typeof ScriptFsModeSchema>;

export const ScriptExecutorNameSchema = z.enum(["native", "quickjs"]);
export type ScriptExecutorName = z.infer<typeof ScriptExecutorNameSchema>;

export const ScriptRecordSchema = z
  .object({
    managedBy: ManagedBySchema.nullable().optional(),
    id: z.string(),
    name: z.string(),
    scope: ScriptScopeSchema,
    scopeId: z.string().nullable(),
    source: z.string(),
    description: z.string(),
    intent: z.string(),
    signatureJson: z.string(),
    argsJsonSchema: z.string().nullable(),
    contentHash: z.string(),
    version: z.number(),
    isScratch: z.boolean(),
    typeChecked: z.boolean(),
    fsMode: ScriptFsModeSchema,
    executor: ScriptExecutorNameSchema.nullable().default(null),
    createdByAgentId: z.string().nullable(),
    // Audit: last writing agent, and the person behind the create / last update.
    updatedByAgentId: z.string().nullable().default(null),
    createdBy: z.string().nullable().default(null),
    updatedBy: z.string().nullable().default(null),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("ScriptRecord");
export type ScriptRecord = z.infer<typeof ScriptRecordSchema>;

export const ScriptVersionRecordSchema = z
  .object({
    id: z.string(),
    scriptId: z.string(),
    version: z.number(),
    source: z.string(),
    description: z.string(),
    intent: z.string(),
    signatureJson: z.string(),
    contentHash: z.string(),
    changedByAgentId: z.string().nullable(),
    changedAt: z.string(),
    changeReason: z.string().nullable(),
  })
  .openapi("ScriptVersionRecord");
export type ScriptVersionRecord = z.infer<typeof ScriptVersionRecordSchema>;

// ============================================================================
// Extension Types
// ============================================================================

const ExtensionNameSchema = z
  .string()
  .min(1)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be a lowercase slug");

const SemverSchema = z
  .string()
  .regex(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
    "must be a semantic version",
  );

const ExtensionBundlePathSchema = z
  .string()
  .min(1)
  .refine(
    isSafeBundlePath,
    "Must be a relative POSIX file path without empty, dot, or parent segments, at most 256 characters",
  );

export const ExtensionAssetStateSchema = z.enum(["managed", "replaced"]);
export type ExtensionAssetState = z.infer<typeof ExtensionAssetStateSchema>;

const ExtensionAssetNameSchema = z.string().min(1).max(200);

export const ExtensionScriptAssetSchema = z
  .object({
    name: ExtensionAssetNameSchema.describe(
      "Global script name. Must start with `<extension name>-`.",
    ),
    file: ExtensionBundlePathSchema.describe("Bundle path of the script source."),
    description: z.string().min(1),
    intent: z.string().min(1).optional().describe("Defaults to `description`."),
  })
  .strict();
export type ExtensionScriptAsset = z.infer<typeof ExtensionScriptAssetSchema>;

export const ExtensionScheduleAssetSchema = z
  .object({
    name: ExtensionAssetNameSchema.describe("Schedule name. Must start with `<extension name>-`."),
    description: z.string().min(1).optional(),
    script: ExtensionAssetNameSchema.optional().describe(
      "Name of a script declared in assets.scripts.",
    ),
    workflow: ExtensionAssetNameSchema.optional().describe(
      "Name of a workflow declared in this bundle.",
    ),
    task: ExtensionBundlePathSchema.optional().describe("Bundle path of the Markdown task prompt."),
    taskType: z.string().max(50).optional(),
    tags: z.array(z.string()).readonly().optional(),
    modelTier: ModelTierSchema.optional(),
    requires: z.array(AutomationIntegrationIdSchema).readonly().optional(),
    placeholders: z.array(z.string().min(1)).readonly().optional(),
    cronExpression: z.string().min(1).optional(),
    intervalMs: z.number().int().positive().optional(),
    timezone: z.string().min(1).optional(),
    args: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .superRefine((schedule, ctx) => {
    if (
      [schedule.script, schedule.workflow, schedule.task].filter((target) => target !== undefined)
        .length !== 1
    ) {
      ctx.addIssue({
        code: "custom",
        message: "A schedule needs exactly one target: script, workflow, or task",
      });
    }
    if ((schedule.cronExpression === undefined) === (schedule.intervalMs === undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "A schedule needs exactly one timing mode: cronExpression or intervalMs",
      });
    }
    if (schedule.script === undefined && schedule.args !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["args"],
        message: "Only script schedules accept args",
      });
    }
    if (schedule.task === undefined) {
      for (const field of ["taskType", "tags", "modelTier"] as const) {
        if (schedule[field] !== undefined)
          ctx.addIssue({
            code: "custom",
            path: [field],
            message: "Only task schedules accept this field",
          });
      }
    }
  });
export type ExtensionScheduleAsset = z.infer<typeof ExtensionScheduleAssetSchema>;

export const ExtensionWorkflowAssetSchema = z
  .object({
    file: ExtensionBundlePathSchema.describe(
      "Bundle path of a YAML or JSON workflow file. Its `name` must start with `<extension name>-`.",
    ),
  })
  .strict();
export type ExtensionWorkflowAsset = z.infer<typeof ExtensionWorkflowAssetSchema>;

export const ExtensionSkillAssetSchema = z
  .object({
    dir: ExtensionBundlePathSchema.describe(
      "Bundle directory holding SKILL.md and optional files/**. The SKILL.md frontmatter `name` must start with `<extension name>-`.",
    ),
  })
  .strict();
export type ExtensionSkillAsset = z.infer<typeof ExtensionSkillAssetSchema>;

export const ExtensionAgentProfileAssetSchema = z
  .object({
    name: ExtensionAssetNameSchema,
    dir: ExtensionBundlePathSchema,
  })
  .strict();
export type ExtensionAgentProfileAsset = z.infer<typeof ExtensionAgentProfileAssetSchema>;

/** A reusable worker template. Installation never executes its files. */
export const AgentProfilePayloadSchema = z
  .object({
    sourceTemplateName: z.string().min(1),
    description: z.string(),
    agentDefaults: z
      .object({
        role: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .refine(
            (role) => !["lead", "extension"].includes(role.trim().toLowerCase()),
            "A profile must declare a worker role",
          ),
        capabilities: z.array(z.string()),
        maxTasks: z.number().int().min(1).max(100),
        isLead: z.literal(false),
      })
      .strict(),
    files: z
      .object({
        claudeMd: z.string().max(MAX_PROFILE_FILE_LENGTH),
        soulMd: z.string().max(MAX_PROFILE_FILE_LENGTH),
        identityMd: z.string().max(MAX_PROFILE_FILE_LENGTH),
        toolsMd: z.string().max(MAX_PROFILE_FILE_LENGTH),
        heartbeatMd: z.string().max(MAX_PROFILE_FILE_LENGTH),
        setupScript: z.string().max(MAX_PROFILE_FILE_LENGTH),
      })
      .strict(),
  })
  .strict();
export type AgentProfilePayload = z.infer<typeof AgentProfilePayloadSchema>;

export const AgentProfileUpdateSchema = AgentProfilePayloadSchema.partial()
  .extend({
    revision: z.number().int().positive(),
    name: z.string().trim().min(1).max(200).optional(),
    agentDefaults: AgentProfilePayloadSchema.shape.agentDefaults.partial().optional(),
    files: AgentProfilePayloadSchema.shape.files.partial().optional(),
  })
  .strict();
export type AgentProfileUpdate = z.infer<typeof AgentProfileUpdateSchema>;

export const AgentProfileDeleteSchema = z
  .object({ revision: z.number().int().positive() })
  .strict();

export const AgentProfileSummarySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    revision: z.number().int().positive(),
    available: z.boolean(),
    managedBy: ManagedBySchema.nullable().optional(),
    hasSetupScript: z.boolean(),
    canEdit: z.boolean(),
  })
  .openapi("AgentProfileSummary");
export const AgentProfileSchema = AgentProfileSummarySchema.extend({
  sourceTemplateName: z.string(),
  agentDefaults: AgentProfilePayloadSchema.shape.agentDefaults,
  files: AgentProfilePayloadSchema.shape.files,
}).openapi("AgentProfile");
export type AgentProfile = z.infer<typeof AgentProfileSchema>;

/** The content of a workflow file an extension ships (`assets.workflows[].file`). */
export const ExtensionWorkflowFileSchema = z
  .object({
    $schema: z.string().optional(),
    name: z.string().min(1),
    description: z.string().optional(),
    definition: WorkflowDefinitionSchema,
    triggers: z.array(TriggerConfigSchema).optional(),
    cooldown: CooldownConfigSchema.optional(),
    input: z.record(z.string(), InputValueSchema).optional(),
    triggerSchema: z.record(z.string(), z.unknown()).optional(),
    requires: z.array(AutomationIntegrationIdSchema).optional(),
    placeholders: z.array(z.string().min(1)).optional(),
  })
  .strict();
export type ExtensionWorkflowFile = z.infer<typeof ExtensionWorkflowFileSchema>;

export const ExtensionManifestSchema = z
  .object({
    $schema: z.string().optional(),
    name: ExtensionNameSchema,
    description: z.string(),
    version: SemverSchema,
    runtime: z.enum(["api", "worker"]),
    assets: z
      .object({
        hooks: ExtensionBundlePathSchema.optional(),
        // Readonly so a hooks file's `const manifest = {...} as const` satisfies the type.
        scripts: z.array(ExtensionScriptAssetSchema).readonly().optional(),
        schedules: z.array(ExtensionScheduleAssetSchema).readonly().optional(),
        workflows: z.array(ExtensionWorkflowAssetSchema).readonly().optional(),
        skills: z.array(ExtensionSkillAssetSchema).readonly().optional(),
        agentProfiles: z.array(ExtensionAgentProfileAssetSchema).readonly().optional(),
      })
      .strict(),
    homepage: z.string().url().optional(),
    author: z.string().min(1).optional(),
    toolSources: z
      .array(z.enum(["mcp", "native"]))
      .min(1)
      .readonly()
      .optional()
      .describe(
        'Which tool calls reach this extension\'s `pre.tool.call` and `post.tool.call` handlers: `"mcp"` for swarm MCP tools, `"native"` for harness built-ins (bash, read, write, edit) reported through `POST /api/tool-hooks`. Default `["mcp"]`.',
      ),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    if (
      !manifest.assets.hooks &&
      !manifest.assets.scripts?.length &&
      !manifest.assets.schedules?.length &&
      !manifest.assets.workflows?.length &&
      !manifest.assets.skills?.length &&
      !manifest.assets.agentProfiles?.length
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["assets"],
        message: "An extension needs hooks or at least one asset",
      });
    }
    const prefix = `${manifest.name}-`;
    const scriptNames = new Set<string>();
    const seen = new Set<string>();
    const checkName = (kind: string, name: string, path: (string | number)[]) => {
      if (!name.startsWith(prefix)) {
        ctx.addIssue({ code: "custom", path, message: `${kind} name must start with "${prefix}"` });
      }
      const key = `${kind}:${name}`;
      if (seen.has(key)) {
        ctx.addIssue({ code: "custom", path, message: `duplicate ${kind} name "${name}"` });
      }
      seen.add(key);
    };
    for (const [index, script] of (manifest.assets.scripts ?? []).entries()) {
      checkName("script", script.name, ["assets", "scripts", index, "name"]);
      scriptNames.add(script.name);
    }
    for (const [index, profile] of (manifest.assets.agentProfiles ?? []).entries()) {
      checkName("agent-profile", profile.name, ["assets", "agentProfiles", index, "name"]);
    }
    for (const [index, schedule] of (manifest.assets.schedules ?? []).entries()) {
      checkName("schedule", schedule.name, ["assets", "schedules", index, "name"]);
      if (schedule.script !== undefined && !scriptNames.has(schedule.script)) {
        ctx.addIssue({
          code: "custom",
          path: ["assets", "schedules", index, "script"],
          message: `schedule script "${schedule.script}" is not declared in assets.scripts`,
        });
      }
      if ((schedule.cronExpression === undefined) === (schedule.intervalMs === undefined)) {
        ctx.addIssue({
          code: "custom",
          path: ["assets", "schedules", index],
          message: "schedule needs exactly one of cronExpression or intervalMs",
        });
      }
    }
  })
  .openapi("ExtensionManifest");
const _manifestShapeGuard: import("./extensions/contract").ExtensionManifest = {} as z.infer<
  typeof ExtensionManifestSchema
>;
const _manifestSchemaGuard: z.infer<typeof ExtensionManifestSchema> =
  {} as import("./extensions/contract").ExtensionManifest;
void _manifestShapeGuard;
void _manifestSchemaGuard;
export type ExtensionManifest = z.infer<typeof ExtensionManifestSchema>;

export const ExtensionStatusSchema = z.enum(["disabled", "enabled", "error", "auto-disabled"]);
export type ExtensionStatus = z.infer<typeof ExtensionStatusSchema>;

export const ExtensionSchema = z
  .object({
    id: z.string(),
    name: ExtensionNameSchema,
    description: z.string(),
    runtime: z.enum(["api", "worker"]),
    manifestJson: z.string(),
    contentHash: z.string(),
    version: z.number().int().min(1),
    activeVersion: z.number().int().min(1),
    enabled: z.boolean(),
    priority: z.number().int(),
    configJson: z.string(),
    status: ExtensionStatusSchema,
    consecutiveFailures: z.number().int().min(0),
    lastError: z.string().nullable(),
    agentId: z.string().nullable(),
    createdByAgentId: z.string().nullable(),
    createdBy: z.string().nullable().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("Extension");
export type Extension = z.infer<typeof ExtensionSchema>;

export const ExtensionManagedAssetSchema = z.object({
  kind: z.enum(["script", "schedule", "workflow", "skill", "agent-profile"]),
  id: z.string(),
  name: z.string(),
  scope: ScriptScopeSchema.optional(),
  scopeId: z.string().nullable().optional(),
});

export const ExtensionCatalogItemSchema = z
  .object({
    name: z.string(),
    description: z.string(),
    version: z.string(),
    manifestFile: z.string(),
    hasHooks: z.boolean(),
    operations: z.array(z.string()),
    assets: z.record(z.string(), z.number().int()),
    readme: z.string().nullable(),
    installed: z
      .object({ id: z.string(), version: z.number().int(), enabled: z.boolean() })
      .nullable(),
  })
  .openapi("ExtensionCatalogItem");

export const ExtensionDetailSchema = z.object({
  extension: ExtensionSchema,
  manifest: ExtensionManifestSchema,
  operations: z.array(z.string()),
  activeOperations: z.array(z.string()),
  files: z.record(z.string(), z.string()),
  assets: z.array(ExtensionManagedAssetSchema),
  dependentCopies: z.array(
    z.object({
      kind: z.enum(["schedule", "workflow"]),
      id: z.string(),
      name: z.string(),
    }),
  ),
});

export const ExtensionFileSchema = z
  .object({
    id: z.string(),
    extensionId: z.string(),
    path: z.string(),
    content: z.string(),
    contentHash: z.string(),
  })
  .openapi("ExtensionFile");
export type ExtensionFile = z.infer<typeof ExtensionFileSchema>;

export const ExtensionVersionSchema = z
  .object({
    id: z.string(),
    extensionId: z.string(),
    version: z.number().int().min(1),
    manifestJson: z.string(),
    filesJson: z.string(),
    contentHash: z.string(),
    changedByAgentId: z.string().nullable(),
    changedAt: z.string(),
    changeReason: z.string().nullable(),
  })
  .openapi("ExtensionVersion");
export type ExtensionVersion = z.infer<typeof ExtensionVersionSchema>;

export const ExtensionRunSchema = z
  .object({
    id: z.string(),
    extensionId: z.string(),
    version: z.number().int().min(1),
    event: z.string(),
    action: z.enum(["continue", "modify", "block", "error", "timeout", "load-error"]),
    durationMs: z.number().int().nullable(),
    message: z.string().nullable(),
    agentId: z.string().nullable(),
    subject: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi("ExtensionRun");
export type ExtensionRun = z.infer<typeof ExtensionRunSchema>;

/**
 * An extension install names exactly one source: a catalog `template`, or an inline
 * `manifest` with its `files`. Shared by the HTTP body and the `extension-install` tool input.
 */
export function checkExtensionInstallSource(
  body: { template?: unknown; manifest?: unknown; files?: unknown },
  ctx: z.RefinementCtx,
): void {
  const inline = body.manifest !== undefined || body.files !== undefined;
  if (body.template !== undefined && inline) {
    ctx.addIssue({
      code: "custom",
      message: "template is mutually exclusive with manifest and files",
    });
  } else if (body.template === undefined && !inline) {
    ctx.addIssue({ code: "custom", message: "provide either template, or manifest with files" });
  } else if (inline && body.manifest === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["manifest"],
      message: "manifest is required with files",
    });
  } else if (inline && body.files === undefined) {
    ctx.addIssue({ code: "custom", path: ["files"], message: "files is required with manifest" });
  }
}

export const ExtensionInstallBodySchema = z
  .object({
    template: ExtensionNameSchema.optional().describe(
      "Name of a predefined extension in the catalog (`GET /api/extensions/catalog`). Mutually exclusive with `manifest` and `files`.",
    ),
    manifest: ExtensionManifestSchema.optional().describe(
      "Inline bundle manifest. Requires `files`. Accepted only when `EXTENSION_ALLOW_INLINE_INSTALL` is on and the caller is a lead, operator, or dashboard user.",
    ),
    files: z
      .record(z.string(), z.string())
      .optional()
      .describe("Inline bundle files keyed by relative path. Requires `manifest`."),
    priority: z.number().int().optional().describe("Handler priority. Lower values run first."),
    config: z.record(z.string(), z.unknown()).optional().describe("Extension configuration."),
  })
  .strict()
  .superRefine(checkExtensionInstallSource)
  .openapi("ExtensionInstallBody");
export type ExtensionInstallBody = z.infer<typeof ExtensionInstallBodySchema>;

/** Lean projection served by `GET /api/scripts` — omits `source` (payload size) and raw JSON blobs. */
export type ScriptListItem = Omit<
  ScriptRecord,
  "source" | "signatureJson" | "argsJsonSchema" | "contentHash"
> & { kind: "function" | "durable" };

/** Full record served by `GET /api/scripts/{id}` — includes `source` plus parsed `signature`/`argsJsonSchema`. */
export type ScriptDetail = Omit<ScriptRecord, "argsJsonSchema"> & {
  signature: unknown;
  argsJsonSchema: unknown;
};

// ─── External script APIs (POST /api/x/script/<id>) ──────────────────────────

export const ScriptApiAuthModeSchema = z.enum(["none", "bearer"]);
export type ScriptApiAuthMode = z.infer<typeof ScriptApiAuthModeSchema>;

/** A script exposed as an externally-callable HTTP endpoint. Never carries the token. */
export const ScriptApiRecordSchema = z
  .object({
    id: z.string(),
    scriptId: z.string(),
    agentId: z.string(),
    authMode: ScriptApiAuthModeSchema,
    enabled: z.boolean(),
    label: z.string().nullable(),
    callCount: z.number(),
    lastUsedAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi("ScriptApiRecord");
export type ScriptApiRecord = z.infer<typeof ScriptApiRecordSchema>;

/**
 * Returned once on create / rotate / reveal — includes the plaintext bearer
 * token (`null` for `authMode: 'none'`). The token is stored encrypted and only
 * materialized here for the dashboard's reveal + curl UX.
 */
export type ScriptApiWithSecret = ScriptApiRecord & { token: string | null };

// ============================================================================
// Skill Types
// ============================================================================

export const SkillTypeSchema = z.enum(["remote", "personal"]);
export type SkillType = z.infer<typeof SkillTypeSchema>;

export const SkillScopeSchema = z.enum(["global", "swarm", "agent"]);
export type SkillScope = z.infer<typeof SkillScopeSchema>;

export const SkillSchema = z
  .object({
    managedBy: ManagedBySchema.nullable().optional(),
    id: z.string(),
    name: z.string(),
    description: z.string(),
    content: z.string(),
    type: SkillTypeSchema,
    scope: SkillScopeSchema,
    ownerAgentId: z.string().nullable(),
    sourceUrl: z.string().nullable(),
    sourceRepo: z.string().nullable(),
    sourcePath: z.string().nullable(),
    sourceBranch: z.string(),
    sourceHash: z.string().nullable(),
    isComplex: z.boolean(),
    allowedTools: z.string().nullable(),
    model: z.string().nullable(),
    effort: z.string().nullable(),
    context: z.string().nullable(),
    agent: z.string().nullable(),
    disableModelInvocation: z.boolean(),
    userInvocable: z.boolean(),
    version: z.number(),
    isEnabled: z.boolean(),
    systemDefault: z.boolean(),
    invocationCount: z
      .number()
      .int()
      .describe("Confirmed invocations across all harnesses, at most one per runner session"),
    lastInvokedAt: z.string().nullable(),
    // Audit: who created / last updated the skill (agent and person). NULL on
    // seeded and system rows. ownerAgentId is ownership, not the creator.
    createdByAgentId: z.string().nullable().default(null),
    updatedByAgentId: z.string().nullable().default(null),
    createdBy: z.string().nullable().default(null),
    updatedBy: z.string().nullable().default(null),
    createdAt: z.string(),
    lastUpdatedAt: z.string(),
    lastFetchedAt: z.string().nullable(),
  })
  .openapi("Skill");
export type Skill = z.infer<typeof SkillSchema>;

export const AgentSkillSchema = z
  .object({
    id: z.string(),
    agentId: z.string(),
    skillId: z.string(),
    isActive: z.boolean(),
    installedAt: z.string(),
  })
  .openapi("AgentSkill");
export type AgentSkill = z.infer<typeof AgentSkillSchema>;

export const SkillWithInstallInfoSchema = SkillSchema.extend({
  isActive: z.boolean(),
  installedAt: z.string(),
});
export type SkillWithInstallInfo = z.infer<typeof SkillWithInstallInfoSchema>;

export const SkillFileSchema = z
  .object({
    id: z.string(),
    skillId: z.string(),
    path: z.string(),
    content: z.string(),
    mimeType: z.string(),
    isBinary: z.boolean(),
    size: z.number().nullable(),
    createdAt: z.string(),
    lastUpdatedAt: z.string(),
  })
  .openapi("SkillFile");
export type SkillFile = z.infer<typeof SkillFileSchema>;

// ── MCP Servers ──────────────────────────────────────────────────────────

export const McpServerTransportSchema = z.enum(["stdio", "http", "sse"]);
export type McpServerTransport = z.infer<typeof McpServerTransportSchema>;

export const McpServerScopeSchema = z.enum(["global", "swarm", "agent"]);
export type McpServerScope = z.infer<typeof McpServerScopeSchema>;

export const McpAuthMethodSchema = z.enum(["static", "oauth", "auto"]);
export type McpAuthMethod = z.infer<typeof McpAuthMethodSchema>;

export const McpServerSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    scope: McpServerScopeSchema,
    ownerAgentId: z.string().nullable(),
    transport: McpServerTransportSchema,
    command: z.string().nullable(),
    args: z.string().nullable(),
    url: z.string().nullable(),
    headers: z.string().nullable(),
    envConfigKeys: z.string().nullable(),
    headerConfigKeys: z.string().nullable(),
    extraAuthorizeParams: z.string().nullable(),
    authMethod: McpAuthMethodSchema.default("static"),
    isEnabled: z.boolean(),
    version: z.number(),
    createdAt: z.string(),
    lastUpdatedAt: z.string(),
  })
  .openapi("McpServer");
export type McpServer = z.infer<typeof McpServerSchema>;

export const AgentMcpServerSchema = z
  .object({
    id: z.string(),
    agentId: z.string(),
    mcpServerId: z.string(),
    isActive: z.boolean(),
    installedAt: z.string(),
  })
  .openapi("AgentMcpServer");
export type AgentMcpServer = z.infer<typeof AgentMcpServerSchema>;

export const McpServerWithInstallInfoSchema = McpServerSchema.extend({
  isActive: z.boolean(),
  installedAt: z.string(),
});
export type McpServerWithInstallInfo = z.infer<typeof McpServerWithInstallInfoSchema>;

// ============================================================================
// Context Usage Tracking Types
// ============================================================================

export const ContextSnapshotEventTypeSchema = z.enum(["progress", "compaction", "completion"]);
export type ContextSnapshotEventType = z.infer<typeof ContextSnapshotEventTypeSchema>;

// Migration 063: the formula the emitting adapter used to compute
// contextUsedTokens. Lets downstream consumers (UI badges, cross-provider
// comparisons) reason about whether two numbers are commensurable. Values
// match the inline doc in `src/be/migrations/063_cost_context_schema_relax.sql`.
export const ContextFormulaSchema = z.enum([
  "input-cache-output", // unified formula (post-Phase 9)
  "input-cache-no-output", // pre-unification claude formula
  "input-output-no-cache", // pre-unification claude-managed formula
  "peak-proxy", // pre-unification codex formula
  "pi-delegated", // numbers come from the pi-ai SDK
  "harness-reported", // numbers come from a harness API (devin)
  "unknown", // pre-migration backfill or adapter didn't tag
]);
export type ContextFormula = z.infer<typeof ContextFormulaSchema>;

export const ContextSnapshotSchema = z
  .object({
    id: z.uuid(),
    taskId: z.uuid(),
    agentId: z.string(),
    sessionId: z.string(),

    // Context window state
    contextUsedTokens: z.number().int().min(0).optional(),
    contextTotalTokens: z.number().int().min(0).optional(),
    contextPercent: z.number().min(0).max(100).optional(),

    // Event metadata
    eventType: ContextSnapshotEventTypeSchema,

    // Compaction-specific (null for non-compaction)
    compactTrigger: z.enum(["auto", "manual", "auto-inferred"]).optional(),
    preCompactTokens: z.number().int().min(0).optional(),

    // Cumulative counters at this point
    cumulativeInputTokens: z.number().int().min(0).default(0),
    cumulativeOutputTokens: z.number().int().min(0).default(0),

    // Migration 063 — adapter stamps the formula it used to compute
    // contextUsedTokens. Optional so old rows / new providers without a tag
    // don't break, but every adapter should populate this going forward.
    contextFormula: ContextFormulaSchema.optional(),

    createdAt: z.iso.datetime(),
  })
  .openapi("ContextSnapshot");

export type ContextSnapshot = z.infer<typeof ContextSnapshotSchema>;

// Migration 248: per-session request composition manifest. Each part is one
// static piece of the prompt the harness sends on every LLM call. Message
// history and the harness's own base prompt are derived at read time.
export const RequestCompositionPartKindSchema = z.enum([
  "system_section",
  "persona",
  "claude_md",
  "operator_prompt",
  "tool_schemas",
  "skills_listing",
  "task_prompt",
  "memories",
]);
export type RequestCompositionPartKind = z.infer<typeof RequestCompositionPartKindSchema>;

export const RequestCompositionFidelitySchema = z.enum(["exact", "estimate"]);

/** A part as the worker measures it: chars only, the server adds the estimate. */
export const RequestCompositionPartInputSchema = z.object({
  kind: RequestCompositionPartKindSchema,
  id: z.string().min(1).max(200),
  label: z.string().min(1).max(200),
  chars: z.number().int().min(0),
  fidelity: RequestCompositionFidelitySchema.default("exact"),
});
export type RequestCompositionPartInput = z.input<typeof RequestCompositionPartInputSchema>;

export const RequestCompositionPartSchema = RequestCompositionPartInputSchema.extend({
  estTokens: z.number().int().min(0),
}).openapi("RequestCompositionPart");
export type RequestCompositionPart = z.infer<typeof RequestCompositionPartSchema>;

/**
 * Which swarm tool schemas the harness sends up front. Worker-side facts:
 * claude defers every MCP tool behind ToolSearch except preloaded ones, pi
 * with PI_TOOL_DEFERRAL keeps the core set plus preloaded ones.
 */
export const RequestCompositionToolLoadingSchema = z.enum(["all", "core", "preloaded", "none"]);
export type RequestCompositionToolLoading = z.infer<typeof RequestCompositionToolLoadingSchema>;

export const RequestCompositionSchema = z
  .object({
    id: z.uuid(),
    taskId: z.string(),
    agentId: z.string(),
    sessionId: z.string(),
    seq: z.number().int().min(0),
    provider: z.string(),
    model: z.string().nullable(),
    source: z.enum(["worker", "harness-hook"]),
    parts: z.array(RequestCompositionPartSchema),
    staticEstTokens: z.number().int().min(0),
    tokenRatio: z.number(),
    createdAt: z.iso.datetime(),
  })
  .openapi("RequestComposition");
export type RequestComposition = z.infer<typeof RequestCompositionSchema>;

// ============================================================================
// Budgets + Pricing (per-agent daily cost budget — V1)
// ============================================================================
//
// Timestamp convention for these schemas: number = epoch milliseconds (UTC).
// This is a deliberate divergence from the rest of types.ts (which uses
// `z.iso.datetime()` strings) so that the price-book "largest
// effective_from <= now" lookup is a pure integer comparison. Matches the
// SQL columns in migration 046_budgets_and_pricing.sql verbatim.

export const BudgetScopeSchema = z.enum(["global", "agent", "user"]);
export type BudgetScope = z.infer<typeof BudgetScopeSchema>;

export const BudgetSchema = z
  .object({
    scope: BudgetScopeSchema,
    scopeId: z.string(), // '' (empty string) for the global row
    dailyBudgetUsd: z.number().nonnegative(),
    createdAt: z.number(), // epoch ms
    lastUpdatedAt: z.number(), // epoch ms
  })
  .openapi("Budget");
export type Budget = z.infer<typeof BudgetSchema>;

// Migration 063 widened both enums and dropped the SQL CHECKs to match.
// New providers can land without an accompanying schema migration; Zod is now
// the single source of truth for what's a valid (provider, token_class) row.
export const PricingProviderSchema = z.enum([
  "claude",
  "claude-managed",
  "codex",
  "pi",
  "opencode",
  "devin",
  "gemini",
  // No seeded rate rows: a generic ACP target owns its own billing and the
  // adapter reports `totalCostUsd: 0`, so these rows settle at
  // `costSource: 'unpriced'`. Accepted here so the row is recorded at all.
  "acp",
  "dsh",
  "amp",
  "cursor",
  "grok",
  "fx",
  "antigravity",
  // SystemOne decisions recorded on a task; model keys are `<host>/<model>`
  // (e.g. `cloudflare/clef`). No seeded rows: unpriced until an operator adds one.
  "system-one",
]);
export type PricingProvider = z.infer<typeof PricingProviderSchema>;

export const PricingTokenClassSchema = z.enum([
  "input",
  "cached_input",
  "output",
  // Migration 063 additions:
  "cache_write", // claude / claude-managed cache creation
  "cache_write_1h", // Anthropic 1-hour cache creation
  "web_search", // provider-billed web search request units
  "runtime_hour", // claude-managed runtime fee per hour
  "acu", // devin Agent Compute Unit
]);
export type PricingTokenClass = z.infer<typeof PricingTokenClassSchema>;

export const PricingRowSchema = z
  .object({
    provider: PricingProviderSchema,
    model: z.string(),
    tokenClass: PricingTokenClassSchema,
    effectiveFrom: z.number().nonnegative(), // epoch ms; 0 = seed
    pricePerMillionUsd: z.number().nonnegative(),
    createdAt: z.number(), // epoch ms
    lastUpdatedAt: z.number(), // epoch ms
  })
  .openapi("PricingRow");
export type PricingRow = z.infer<typeof PricingRowSchema>;

export const BudgetRefusalCauseSchema = z.enum(["agent", "global", "user"]);
export type BudgetRefusalCause = z.infer<typeof BudgetRefusalCauseSchema>;

export const BudgetRefusalNotificationSchema = z
  .object({
    taskId: z.string(),
    date: z.string(), // 'YYYY-MM-DD' UTC
    agentId: z.string(),
    cause: BudgetRefusalCauseSchema,
    agentSpendUsd: z.number().nullable().optional(),
    agentBudgetUsd: z.number().nullable().optional(),
    globalSpendUsd: z.number().nullable().optional(),
    globalBudgetUsd: z.number().nullable().optional(),
    userSpendUsd: z.number().nullable().optional(),
    userBudgetUsd: z.number().nullable().optional(),
    followUpTaskId: z.string().nullable().optional(),
    createdAt: z.number(), // epoch ms
  })
  .openapi("BudgetRefusalNotification");
export type BudgetRefusalNotification = z.infer<typeof BudgetRefusalNotificationSchema>;

/**
 * Phase 3 — `budget_refused` is the new variant of the `/api/poll` trigger
 * envelope returned when an admission gate (`canClaim`) refuses to let the
 * agent take a task. Older workers receiving this discriminator fall through
 * to default polling without back-off (degrades gracefully); Phase 4 teaches
 * the runner to recognize it.
 */
export const BudgetRefusedTriggerSchema = z
  .object({
    type: z.literal("budget_refused"),
    cause: BudgetRefusalCauseSchema,
    agentSpend: z.number().optional(),
    agentBudget: z.number().optional(),
    globalSpend: z.number().optional(),
    globalBudget: z.number().optional(),
    userSpend: z.number().optional(),
    userBudget: z.number().optional(),
    resetAt: z.string(), // ISO 8601, next UTC midnight
  })
  .openapi("BudgetRefusedTrigger");
export type BudgetRefusedTrigger = z.infer<typeof BudgetRefusedTriggerSchema>;

// ─── KV store ────────────────────────────────────────────────────────────────

/**
 * `value_type` of a KV entry.
 *
 *  - `'json'`    — `value` is JSON-encoded; default.
 *  - `'string'`  — `value` is the raw UTF-8 string verbatim.
 *  - `'integer'` — `value` is the decimal-string form of a JS-safe integer.
 *                  Required by INCR; mixing with 'json'/'string' returns 409.
 */
export const KvValueTypeSchema = z.enum(["json", "string", "integer"]);
export type KvValueType = z.infer<typeof KvValueTypeSchema>;

/** Shared regex for both namespace and key — keeps colons/slashes welcome for
 * sub-namespacing inside a single key. Matches the `contextKey` schema in
 * `src/tasks/context-key.ts`; we don't enforce it parses as a known family.
 *
 * `%` is accepted because path-segment params arrive percent-encoded on the
 * REST surface (e.g. `:` → `%3A` after `encodeURIComponent`); the kv handler
 * decodes the segment before persisting, and the decoded form is itself a
 * subset of this regex (no `%` chars in legal contextKeys).
 */
export const KV_NAME_REGEX = /^[a-zA-Z0-9._:/%-]{1,512}$/;

export const KvNamespaceSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(KV_NAME_REGEX, "namespace must match [a-zA-Z0-9._:/%-]{1,512}");

export const KvKeySchema = z
  .string()
  .min(1)
  .max(512)
  .regex(KV_NAME_REGEX, "key must match [a-zA-Z0-9._:/%-]{1,512}");

/**
 * A single KV row, as returned by the API. `value` is decoded per
 * `valueType`: `'json'` returns the parsed JS value, `'string'` returns the
 * raw string, `'integer'` returns a number.
 */
export const KvEntrySchema = z
  .object({
    namespace: z.string(),
    key: z.string(),
    value: z.unknown(),
    valueType: KvValueTypeSchema,
    expiresAt: z.number().int().nullable(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
  })
  .openapi("KvEntry");
export type KvEntry = z.infer<typeof KvEntrySchema>;

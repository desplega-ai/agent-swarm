import {
  ANTIGRAVITY_MODELS,
  antigravityCatalogRef,
  antigravityKnownEffortLevels,
  buildClaudeShortnameMap,
  CHATGPT_SUBSCRIPTION_PROVIDER,
  chatgptSubscriptionModelId,
  claudeCatalogModelId,
  cursorCatalogRef,
  dshCatalogRef,
  fxCatalogRef,
  grokCatalogRef,
  harnessModelIds,
  isReasoningHarness,
  modelDisplayName,
  type OpenAICompatibleProviderId,
  openAICompatibleProviderIds,
  openAICompatibleProviders,
  type ReasoningEffortLevel,
  reasoningLevelsFor,
  withRegistryCatalogSections,
} from "@desplega/model-catalog";
import type { AcpTarget, ProviderName, SwarmConfig } from "@/api/types";
import { modelsSnapshot } from "./models-snapshot";

// Every `@/api/types` import here is `import type`: backend unit tests import
// this module by relative path with no bundler (`src/tests/bedrock-model-groups.test.ts`),
// and a runtime `@/` import cannot resolve there.

export type LocalHarnessProvider =
  | "claude"
  | "codex"
  | "pi"
  | "opencode"
  | "acp"
  | "dsh"
  | "cursor"
  | "amp"
  | "grok"
  | "fx"
  | "antigravity"
  | "vibe";

/** USD per 1M tokens, as models.dev names the rates. Cache rates are absent for models without prompt caching. */
export interface ModelCost {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
}

export interface ModelOption {
  id: string;
  label: string;
  provider: string;
  providerId: ProviderIconKey | null;
  requiredKey: string;
  cost?: ModelCost;
  contextWindow?: number;
  /** Catalog lifecycle flag (`deprecated`, `legacy`, `beta`, `alpha`); absent for a stable model. */
  status?: string;
  /** ISO release date from the catalog, when it has one. */
  releaseDate?: string;
  /**
   * The effort levels the harness this option was listed for accepts on this
   * model (`reasoningLevelsFor`, the rule the API validates with). Empty when
   * the model takes no effort. Absent on options built outside a harness list
   * (`findKnownModel`): use `effortLevelsFor` when the harness is known.
   */
  reasoningLevels?: ReadonlyArray<ReasoningEffortLevel>;
}

/** Every glyph `ProviderIcon` draws; each OpenAI-compatible registry id needs one. */
export type ProviderIconKey =
  | "anthropic"
  | "google"
  | "openai"
  | "openrouter"
  | "amazon-bedrock"
  | "amp"
  | OpenAICompatibleProviderId;

export interface ModelGroup {
  provider: string;
  models: ModelOption[];
  requiredKey: string;
  enabled: boolean;
  /**
   * Optional reason this group is disabled, surfaced as picker subtext. Used by
   * the Bedrock group when a worker has reported but its probe failed
   * (ready:false) — e.g. an expired token or a missing AWS_REGION — so the
   * operator sees WHY instead of a silently disabled group.
   */
  disabledReason?: string;
}

export type SnapshotProviderId =
  | "openrouter"
  | "anthropic"
  | "openai"
  | "amazon-bedrock"
  | OpenAICompatibleProviderId;

type CatalogProviderId = SnapshotProviderId | "opencode" | "opencode-go" | "deepseek";

interface CachedReasoningOption {
  type: string;
  values?: string[];
}

interface CachedModel {
  id: string;
  name?: string;
  cost?: ModelCost;
  limit?: { context?: number };
  release_date?: string;
  status?: string;
  reasoning?: boolean;
  reasoning_options?: CachedReasoningOption[];
}

interface CachedProvider {
  id: string;
  name?: string;
  models: Record<string, CachedModel>;
}

/**
 * Live catalog fetched from `GET /api/models-catalog` (see
 * `src/be/models-catalog.ts`) — same shape and field names as the bundled
 * snapshot, so live and static data flow through identical code. When a
 * provider is present here it is preferred over the build-time snapshot;
 * when the fetch hasn't resolved the snapshot keeps the picker non-blank.
 */
export type LiveModelsCatalog = Partial<Record<CatalogProviderId, CachedProvider>>;

type SnapshotCache = Record<string, CachedProvider | undefined>;

let mergedCache: { from: object | null; cache: SnapshotCache } | null = null;

/**
 * The bundled snapshot plus the registry-synthesized sections models.dev does
 * not list (`helmcode`), as the server merges them. The snapshot loads lazily
 * (`models-snapshot.ts`); before it lands this holds the registry sections only.
 */
function snapshotCache(): SnapshotCache {
  const loaded = modelsSnapshot();
  if (mergedCache?.from !== loaded) {
    mergedCache = {
      from: loaded,
      cache: withRegistryCatalogSections((loaded ?? {}) as SnapshotCache),
    };
  }
  return mergedCache.cache;
}

/** A provider section of `source`, or undefined for a key it does not own (never a prototype member). */
function sectionOf(
  source: Partial<Record<string, CachedProvider>> | null | undefined,
  providerId: string,
): CachedProvider | undefined {
  return source && Object.hasOwn(source, providerId) ? source[providerId] : undefined;
}

/** The catalog facts every `ModelOption` carries, read from one catalog row. */
function catalogFacts(
  model: CachedModel,
): Pick<ModelOption, "cost" | "contextWindow" | "status" | "releaseDate"> {
  return {
    cost: model.cost,
    contextWindow: model.limit?.context,
    status: model.status,
    releaseDate: model.release_date,
  };
}

// --- Reasoning-effort capability --------------------------------------------
// The rule lives in `@desplega/model-catalog` (`reasoningLevelsFor`), shared with
// the API, which rejects an effort outside it. This is only the catalog lookup.

/**
 * A provider section as the API's runtime catalog holds it: the bundled
 * snapshot overlaid by the live catalog, the live row winning per model id.
 */
function runtimeSectionModels(
  providerId: string,
  liveCatalog: LiveModelsCatalog | null | undefined,
): Record<string, CachedModel> {
  const snapshot = sectionOf(snapshotCache(), providerId)?.models;
  const live = sectionOf(liveCatalog, providerId)?.models;
  return live ? { ...snapshot, ...live } : (snapshot ?? {});
}

/**
 * The reasoning-effort levels `harness` accepts for `modelId`: exactly what
 * `PATCH /api/agents/:id/runtime` allows, so an effort picker offers these and
 * nothing else. Empty for a harness with no effort control (acp, devin,
 * claude-managed), a model the catalog does not list (custom strings), and a
 * model that does not reason.
 *
 * `modelId` is the string the harness stores: a bare id for claude and codex
 * (a Claude CLI shortname such as `opus` resolves to the newest model of its
 * family), `<provider>/<id>` for pi and opencode, `openrouter/<id>` or a bare
 * DeepSeek API id for dsh, a bare Cursor model id for cursor, a bare xAI id
 * for grok, `openrouter/<id>`, `vercel/<id>` or a bare OpenAI id for fx.
 */
export function effortLevelsFor(
  harness: string,
  modelId: string | null | undefined,
  liveCatalog?: LiveModelsCatalog | null,
): ReasoningEffortLevel[] {
  if (!modelId || !isReasoningHarness(harness)) return [];
  let providerId: string;
  let catalogId: string;
  if (harness === "claude") {
    providerId = "anthropic";
    catalogId = claudeCatalogModelId(modelId, runtimeSectionModels(providerId, liveCatalog));
  } else if (harness === "codex") {
    providerId = "openai";
    catalogId = modelId;
  } else if (harness === "dsh") {
    ({ providerId, modelId: catalogId } = dshCatalogRef(modelId));
  } else if (harness === "cursor") {
    ({ providerId, modelId: catalogId } = cursorCatalogRef(modelId));
  } else if (harness === "grok") {
    ({ providerId, modelId: catalogId } = grokCatalogRef(modelId));
  } else if (harness === "fx") {
    // Only the Vercel AI Gateway route takes an effort: fx's custom
    // connections (OpenRouter, OpenAI) send no reasoning field.
    const ref = fxCatalogRef(modelId);
    if (!ref) return [];
    ({ providerId, modelId: catalogId } = ref);
  } else if (harness === "antigravity") {
    const known = antigravityKnownEffortLevels(modelId);
    if (known !== null) return known;
    ({ providerId, modelId: catalogId } = antigravityCatalogRef(modelId));
  } else {
    // The id may hold more slashes (`openrouter/google/gemini-3-flash-preview`).
    const slash = modelId.indexOf("/");
    if (slash <= 0) return [];
    providerId = modelId.slice(0, slash);
    catalogId = modelId.slice(slash + 1);
    // A ChatGPT subscription id names an OpenAI catalog model.
    if (providerId.toLowerCase() === CHATGPT_SUBSCRIPTION_PROVIDER) providerId = "openai";
  }
  const facts =
    sectionOf(liveCatalog, providerId)?.models?.[catalogId] ??
    sectionOf(snapshotCache(), providerId)?.models?.[catalogId];
  return reasoningLevelsFor(harness, catalogId, facts);
}

/**
 * The effort to keep when the harness or model changes: `current` when the new
 * (harness, model) pair takes it, else `""` (Auto, no override). An effort the
 * pair cannot take resets to Auto and is never coerced to a neighbour, so the
 * operator sees the change instead of a level they did not pick.
 */
export function effortAfterChange(
  current: ReasoningEffortLevel | "",
  harness: string,
  modelId: string | null | undefined,
  liveCatalog?: LiveModelsCatalog | null,
): ReasoningEffortLevel | "" {
  if (!current) return "";
  return effortLevelsFor(harness, modelId, liveCatalog).includes(current) ? current : "";
}

/**
 * The catalog id a Claude CLI shortname (`opus`, `sonnet`, `fable`) stands for:
 * the newest model of that family. A catalog id comes back unchanged.
 */
export function claudeModelId(modelId: string, liveCatalog?: LiveModelsCatalog | null): string {
  return claudeCatalogModelId(modelId, runtimeSectionModels("anthropic", liveCatalog));
}

/**
 * The DeepSeek-direct catalog section (the bare ids dsh reads with
 * `DEEPSEEK_API_KEY`). The API's live catalog does not carry it, so this is
 * the bundled snapshot until it does.
 */
export function deepseekCatalogModels(
  liveCatalog?: LiveModelsCatalog | null,
): Record<string, CachedModel> {
  return runtimeSectionModels("deepseek", liveCatalog);
}

export const LOCAL_HARNESSES: LocalHarnessProvider[] = [
  "claude",
  "codex",
  "pi",
  "opencode",
  "dsh",
  "amp",
  "cursor",
  "grok",
  "fx",
  "antigravity",
  "vibe",
  "acp",
];

/**
 * The Cursor models the picker offers: a curated subset of what
 * `Cursor.models.list()` returns. The real list is per account, so a custom
 * id still goes through; labels and rates come from the vendor's catalog row.
 */
export const CURSOR_MODELS = [
  "composer-2.5",
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "claude-fable-5-2",
  "claude-haiku-4-5",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
  "gemini-3.5-flash",
  "gemini-3.8-flash",
  "grok-4.7",
  "grok-4.6",
  "grok-4.5",
] as const;

/** The Grok models both a Grok Build plan and an xAI API key serve. */
const GROK_SHARED_MODELS = ["grok-4.7", "grok-4.6", "grok-4.5"];

/** Grok Build's own model, on a plan only. */
const GROK_PLAN_MODELS = ["composer-2.5"];

/**
 * The other xAI text models the Grok CLI lists for an API key (`grok models`),
 * minus `grok-4.20-multi-agent-0309`, which takes no client tools. The
 * account's own list can hold more, so a custom id still goes through.
 */
const GROK_API_MODELS = ["grok-4.3", "grok-4.20-0309-reasoning", "grok-4.20-0309-non-reasoning"];

/**
 * The models dsh's DeepSeek-direct route serves out of the box (its bundled
 * `deepseek-official` catalog). dsh rejects other bare ids, so the picker
 * offers only these; anything else goes through OpenRouter or a custom id.
 */
/**
 * The models vibe-acp 3.2.7 advertises for a Vibe CLI key (its `model` config
 * option on `session/new`, captured 2026-12-21), with Vibe's own names.
 * Preview models are listed: Mistral may train on what they process, which
 * their "(Preview)" label flags. The account's list can hold more, so a custom
 * id still goes through.
 */
export const VIBE_MODELS = [
  { id: "mistral-large-4-0", label: "Mistral Large 4" },
  { id: "mistral-medium-latest", label: "Mistral Medium 3.5" },
  { id: "mistral-5-0-flash", label: "Mistral 5 Flash (Preview)" },
  { id: "mistral-5-0-nano", label: "Mistral 5 Nano (Preview)" },
  { id: "zai-glm-5-3", label: "GLM 5.3 (Mistral Hosted)" },
  { id: "zai-glm-5-3-flash", label: "GLM 5.3 Flash (Mistral Hosted)" },
  { id: "deepseek-v4-1-flash-1017", label: "DeepSeek V4.1 Flash (Mistral Hosted)" },
] as const;

export const DSH_DIRECT_MODELS = ["deepseek-flash", "deepseek-v4-pro"] as const;

export const HARNESS_LABEL: Record<ProviderName | string, string> = {
  claude: "Claude",
  "claude-managed": "Claude (managed)",
  codex: "Codex",
  devin: "Devin",
  opencode: "Opencode",
  pi: "Pi-Mono",
  acp: "ACP",
  dsh: "DeepSeek (dsh)",
  amp: "Amp",
  cursor: "Cursor",
  grok: "Grok",
  fx: "fx",
  antigravity: "Antigravity",
  vibe: "Mistral Vibe",
} satisfies Record<ProviderName, string>;

export function harnessSupportsModelSelection(harness: LocalHarnessProvider): boolean {
  return harness !== "acp";
}

const ANTHROPIC_META = {
  provider: "Anthropic",
  providerId: "anthropic" as const,
  requiredKey: "ANTHROPIC_API_KEY",
};
const OPENAI_META = {
  provider: "OpenAI",
  providerId: "openai" as const,
  requiredKey: "OPENAI_API_KEY",
};

/** Builds a direct-registry `ModelOption` from one catalog row (live or snapshot). */
function directModel(
  harness: "claude" | "codex",
  model: CachedModel,
  meta: typeof ANTHROPIC_META | typeof OPENAI_META,
): ModelOption {
  return {
    id: model.id,
    label: modelDisplayName(model.name) ?? humanizeModelId(model.id),
    ...meta,
    ...catalogFacts(model),
    reasoningLevels: reasoningLevelsFor(harness, model.id, model),
  };
}

/**
 * Direct-harness picker options, derived from the catalog (newest first). No
 * hand-maintained list: a model added to the API's `model_catalog` (refresh
 * or overlay row) shows up here on the next catalog fetch.
 */
function directModels(
  harness: "claude" | "codex",
  liveCatalog?: LiveModelsCatalog | null,
): ModelOption[] {
  const section: SnapshotProviderId = harness === "claude" ? "anthropic" : "openai";
  const models = (liveCatalog?.[section] ?? snapshotCache()[section])?.models ?? {};
  const meta = harness === "claude" ? ANTHROPIC_META : OPENAI_META;
  return harnessModelIds(harness, models).map((id) =>
    directModel(harness, { ...models[id], id }, meta),
  );
}

// Mirrors the any-of credential checks in the harness adapters:
// `claude-adapter.ts` accepts `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`,
// a gateway URL + auth token (`ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`),
// or a cloud route (Foundry/Bedrock/Vertex, surfaced via worker `credStatus.ready`).
// Codex also accepts a gateway URL and key together (both checked below).
const DIRECT_HARNESS_ACCEPTED_KEYS: Record<"claude" | "codex", string[]> = {
  claude: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
  codex: ["OPENAI_API_KEY", "CODEX_OAUTH"],
};

const SNAPSHOT_ORDER: SnapshotProviderId[] = [
  "openrouter",
  // OpenAI-compatible registry providers, in declaration order.
  ...openAICompatibleProviderIds(),
  "anthropic",
  "openai",
];

/** Picker meta for every OpenAI-compatible registry provider: its label, key and glyph. */
function registrySnapshotMeta(): Record<
  OpenAICompatibleProviderId,
  { label: string; requiredKey: string; iconKey: ProviderIconKey }
> {
  return Object.fromEntries(
    openAICompatibleProviders().map((p) => [
      p.id,
      { label: p.displayName, requiredKey: p.envVar, iconKey: p.id as OpenAICompatibleProviderId },
    ]),
  ) as Record<
    OpenAICompatibleProviderId,
    { label: string; requiredKey: string; iconKey: ProviderIconKey }
  >;
}

/** Bedrock-specific snapshot ID — kept separate from SNAPSHOT_ORDER since it is
 *  only shown for the pi harness, not for opencode. */
const BEDROCK_SNAPSHOT_ID: SnapshotProviderId = "amazon-bedrock";

const SNAPSHOT_META: Record<
  SnapshotProviderId,
  { label: string; requiredKey: string; iconKey: ProviderIconKey }
> = {
  openrouter: {
    label: "OpenRouter",
    requiredKey: "OPENROUTER_API_KEY",
    iconKey: "openrouter",
  },
  anthropic: { label: "Anthropic", requiredKey: "ANTHROPIC_API_KEY", iconKey: "anthropic" },
  openai: { label: "OpenAI", requiredKey: "OPENAI_API_KEY", iconKey: "openai" },
  ...registrySnapshotMeta(),
  /**
   * Amazon Bedrock — credentials come from the AWS SDK default chain, not a
   * single env var. `requiredKey` is a human label (not an env key); the group's
   * enabled state is driven by the worker's live `ready` flag, not by presence
   * of any one variable. `AWS_REGION` only selects which region is enumerated.
   */
  "amazon-bedrock": {
    label: "Amazon Bedrock",
    requiredKey: "AWS credential chain",
    iconKey: "amazon-bedrock",
  },
};

/** Preferred picker default per harness; empty = the newest catalog model (Opus for claude). */
const FALLBACK_MODEL: Record<LocalHarnessProvider, string> = {
  claude: "",
  codex: "",
  pi: "openrouter/google/gemini-3-flash-preview",
  opencode: "openrouter/qwen/qwen3-coder-flash",
  // The dsh regular-tier default (DEFAULT_MODEL_TIER_MAP.dsh in src/types.ts).
  dsh: "openrouter/deepseek/deepseek-v4.1-flash-1214",
  // The cursor regular-tier default (DEFAULT_MODEL_TIER_MAP.cursor in src/types.ts).
  cursor: "claude-sonnet-5-6",
  // `low` is Amp's cheapest mode; the regular tier (`medium`) runs an Opus-class model.
  amp: "low",
  // The grok regular-tier default (DEFAULT_MODEL_TIER_MAP.grok in src/types.ts).
  grok: "grok-4.3",
  // The fx regular-tier default (DEFAULT_MODEL_TIER_MAP.fx in src/types.ts).
  fx: "openrouter/deepseek/deepseek-v4.1-flash-1214",
  // The antigravity regular-tier default (DEFAULT_MODEL_TIER_MAP.antigravity in src/types.ts).
  antigravity: "gemini-4-carbon",
  // Vibe's own default on 3.2.7.
  vibe: "mistral-large-4-0",
  acp: "",
};

function hasConfigKey(configs: SwarmConfig[] | undefined, key: string): boolean {
  return Boolean(configs?.some((c) => c.key === key && c.value !== ""));
}

// Codex OAuth is the only credential whose swarm_config key shape diverges
// from the env-var name. Storage uses `codex_oauth_0`, `codex_oauth_1`, …
// per slot (plus the legacy single-slot `codex_oauth`). See
// `src/providers/codex-oauth/storage.ts`.
const CODEX_OAUTH_SLOT_RE = /^codex_oauth(_\d+)?$/;

function hasCodexOAuthSlot(configs: SwarmConfig[] | undefined): boolean {
  return Boolean(configs?.some((c) => CODEX_OAUTH_SLOT_RE.test(c.key) && c.value !== ""));
}

/** Picker label of the ChatGPT subscription group (pi). */
export const CHATGPT_SUBSCRIPTION_LABEL = "ChatGPT (via subscription)";

/**
 * A codex-list option re-keyed as its ChatGPT subscription twin
 * (`openai-codex/<id>`, run on the codex_oauth pool). No cost: the
 * subscription, not the token, is what the swarm pays for.
 */
function subscriptionModel(harness: string, model: ModelOption, row: CachedModel): ModelOption {
  return {
    ...model,
    id: `${CHATGPT_SUBSCRIPTION_PROVIDER}/${model.id}`,
    provider: CHATGPT_SUBSCRIPTION_LABEL,
    requiredKey: "CODEX_OAUTH",
    cost: undefined,
    reasoningLevels: reasoningLevelsFor(harness, model.id, row),
  };
}

/**
 * pi can run the codex harness's models on the shared ChatGPT subscription
 * pool (`openai-codex/<id>`). The group exists only while a `codex_oauth` slot
 * does: without one there is nothing to run them on.
 */
function chatgptSubscriptionGroup(
  harness: "pi",
  configs: SwarmConfig[] | undefined,
  liveCatalog?: LiveModelsCatalog | null,
): ModelGroup[] {
  if (!hasCodexOAuthSlot(configs)) return [];
  const rows = (liveCatalog?.openai ?? snapshotCache().openai)?.models ?? {};
  const models = directModels("codex", liveCatalog).map((m) =>
    subscriptionModel(harness, m, rows[m.id] ?? { id: m.id }),
  );
  return [
    { provider: CHATGPT_SUBSCRIPTION_LABEL, models, requiredKey: "CODEX_OAUTH", enabled: true },
  ];
}

/**
 * Other names a credential is accepted under: each registry provider's key
 * aliases. The runner copies an alias into the canonical var when only the
 * alias is set (`normalizeProviderKeyAliases` in `src/utils/credentials.ts`),
 * so `HELMCODE_API_NAN` unlocks NaN.
 */
const KEY_ALIASES: Partial<Record<string, readonly string[]>> = Object.fromEntries(
  openAICompatibleProviders().map((p) => [p.envVar, p.aliasEnvVars]),
);

export function hasRuntimeCredential(
  key: string,
  configs: SwarmConfig[] | undefined,
  envPresence: Record<string, boolean> | undefined,
): boolean {
  for (const name of [key, ...(KEY_ALIASES[key] ?? [])]) {
    if (envPresence?.[name]) return true;
    if (hasConfigKey(configs, name)) return true;
  }
  if (key === "CODEX_OAUTH") return hasCodexOAuthSlot(configs);
  return false;
}

/**
 * Live Bedrock status reported by the pi worker (from `agent.credStatus.bedrock`).
 * When present, the live model list is preferred over the static snapshot.
 * When absent (worker hasn't reported yet), the static `modelsdev-cache.json`
 * snapshot is used as a fallback — the picker is NEVER blank.
 */
export interface LiveBedrockStatus {
  ready: boolean;
  models: Array<{ id: string; name: string }>;
  /** Probe failure reason (e.g. expired token, unset AWS_REGION) when ready:false. */
  error?: string;
}

/**
 * OpenCode Go is opencode's first-party subscription provider, a sibling of its
 * Zen section (`opencode`). models.dev lists it, so its models come from the
 * catalog (live over snapshot). opencode can authenticate through the CLI's own
 * login, so the group is always selectable there; pi-ai's native `opencode-go`
 * provider reads `OPENCODE_API_KEY`, so pi gates the group on that key. pi-ai
 * resolves only the ids it ships, so pi lists only the ids its worker reported
 * (`credStatus.opencodeGo`) and stays disabled until the first report.
 */
function opencodeGoGroup(
  harness: "opencode" | "pi",
  configs: SwarmConfig[] | undefined,
  envPresence: Record<string, boolean> | undefined,
  liveCatalog?: LiveModelsCatalog | null,
  resolvableIds?: readonly string[] | null,
): ModelGroup {
  const label =
    sectionOf(liveCatalog, "opencode-go")?.name ??
    sectionOf(snapshotCache(), "opencode-go")?.name ??
    "OpenCode Go";
  const requiredKey = harness === "pi" ? "OPENCODE_API_KEY" : "";
  const resolvable = harness === "pi" && resolvableIds ? new Set(resolvableIds) : null;
  const models: ModelOption[] = Object.values(runtimeSectionModels("opencode-go", liveCatalog))
    .filter((m) => !resolvable || resolvable.has(m.id))
    .map((m) => ({
      id: `opencode-go/${m.id}`,
      label: modelDisplayName(m.name) ?? m.id,
      provider: label,
      providerId: null,
      requiredKey,
      ...catalogFacts(m),
      reasoningLevels: reasoningLevelsFor(harness, m.id, m),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
  if (harness === "pi" && !resolvableIds) {
    return {
      provider: label,
      models,
      requiredKey,
      enabled: false,
      disabledReason: "Awaiting worker probe: showing the catalog snapshot.",
    };
  }
  return {
    provider: label,
    models,
    requiredKey,
    enabled: requiredKey === "" || hasRuntimeCredential(requiredKey, configs, envPresence),
  };
}

export function modelGroupsForHarness(
  harness: LocalHarnessProvider,
  configs: SwarmConfig[] | undefined,
  envPresence: Record<string, boolean> | undefined,
  liveBedrockStatus?: LiveBedrockStatus | null,
  liveCatalog?: LiveModelsCatalog | null,
  liveOpencodeGoModels?: readonly string[] | null,
  // Undefined for catalog-only callers, null while the selected Pi worker has no report.
  piModelIds?: readonly string[] | null,
  // Worker-reported readiness for a saved Claude harness (covers Foundry/Bedrock/Vertex cloud routes).
  claudeWorkerReady?: boolean,
): ModelGroup[] {
  if (harness === "acp") return [];

  const providerCache = (providerId: SnapshotProviderId): CachedProvider | undefined =>
    liveCatalog?.[providerId] ?? snapshotCache()[providerId];

  if (harness === "claude" || harness === "codex") {
    const models = directModels(harness, liveCatalog);
    const requiredKey = models[0]?.requiredKey ?? "";
    const acceptedKeys = DIRECT_HARNESS_ACCEPTED_KEYS[harness];
    const gatewayConfigured =
      (harness === "claude" &&
        hasRuntimeCredential("ANTHROPIC_BASE_URL", configs, envPresence) &&
        hasRuntimeCredential("ANTHROPIC_AUTH_TOKEN", configs, envPresence)) ||
      (harness === "codex" &&
        hasRuntimeCredential("CODEX_GATEWAY_BASE_URL", configs, envPresence) &&
        hasRuntimeCredential("CODEX_GATEWAY_API_KEY", configs, envPresence));
    return [
      {
        provider: models[0]?.provider ?? HARNESS_LABEL[harness],
        models,
        requiredKey,
        enabled:
          gatewayConfigured ||
          (harness === "claude" && claudeWorkerReady === true) ||
          acceptedKeys.some((k) => hasRuntimeCredential(k, configs, envPresence)),
      },
    ];
  }

  if (harness === "dsh") return dshModelGroups(configs, envPresence, liveCatalog);
  if (harness === "amp") return ampModelGroups(configs, envPresence, liveCatalog);
  if (harness === "cursor") return cursorModelGroups(configs, envPresence, liveCatalog);
  if (harness === "grok") return grokModelGroups(configs, envPresence, liveCatalog);
  if (harness === "vibe") return vibeModelGroups(configs, envPresence);
  if (harness === "fx") return fxModelGroups(configs, envPresence, liveCatalog);
  if (harness === "antigravity") return antigravityModelGroups(configs, envPresence, liveCatalog);

  const snapshotGroups = SNAPSHOT_ORDER.map((providerId) => {
    const meta = SNAPSHOT_META[providerId];
    const cache = providerCache(providerId);
    const models: ModelOption[] = Object.values(cache?.models ?? {})
      .map((m) => ({
        id: `${providerId}/${m.id}`,
        label: modelDisplayName(m.name) ?? m.id,
        provider: meta.label,
        providerId: meta.iconKey,
        requiredKey: meta.requiredKey,
        ...catalogFacts(m),
        reasoningLevels: reasoningLevelsFor(harness, m.id, m),
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
    return {
      provider: meta.label,
      models,
      requiredKey: meta.requiredKey,
      enabled: hasRuntimeCredential(meta.requiredKey, configs, envPresence),
    };
  });

  // opencode can also reach its own Go subscription models.
  if (harness === "opencode") {
    return [...snapshotGroups, opencodeGoGroup("opencode", configs, envPresence, liveCatalog)];
  }

  // For the pi harness, also expose Amazon Bedrock models.
  if (harness === "pi") {
    const bedrockMeta = SNAPSHOT_META[BEDROCK_SNAPSHOT_ID];
    const bedrockCache = providerCache(BEDROCK_SNAPSHOT_ID);

    let bedrockModels: ModelOption[];
    let bedrockEnabled: boolean;
    let bedrockDisabledReason: string | undefined;

    if (liveBedrockStatus != null) {
      // Worker has reported live models — prefer this list. The live probe
      // only reports `{id, name}`; cross-reference the static snapshot by id
      // for reasoning capability data (best-effort — `undefined` for models
      // the snapshot doesn't know, which the selector treats as unrestricted).
      bedrockModels = liveBedrockStatus.models.map((m) => ({
        id: `amazon-bedrock/${m.id}`,
        label: modelDisplayName(m.name),
        provider: bedrockMeta.label,
        providerId: bedrockMeta.iconKey,
        requiredKey: bedrockMeta.requiredKey,
        reasoningLevels: reasoningLevelsFor("pi", m.id, bedrockCache?.models[m.id]),
      }));
      bedrockEnabled = liveBedrockStatus.ready;
      // Probe ran but failed — surface the reason instead of a silent disable.
      if (!liveBedrockStatus.ready) {
        bedrockDisabledReason =
          liveBedrockStatus.error ?? "Bedrock probe failed — check AWS credentials and AWS_REGION.";
      }
    } else {
      // No worker report yet — fall back to static snapshot (NEVER blank).
      bedrockModels = Object.values(bedrockCache?.models ?? {})
        .map((m) => ({
          id: `amazon-bedrock/${m.id}`,
          label: modelDisplayName(m.name) ?? m.id,
          provider: bedrockMeta.label,
          providerId: bedrockMeta.iconKey,
          requiredKey: bedrockMeta.requiredKey,
          ...catalogFacts(m),
          reasoningLevels: reasoningLevelsFor("pi", m.id, m),
        }))
        .sort((a, b) => a.label.localeCompare(b.label));
      // Unknown auth state before first worker report — treat as not enabled.
      bedrockEnabled = false;
      bedrockDisabledReason = "Awaiting worker probe — showing the catalog snapshot.";
    }

    const bedrockGroup: ModelGroup = {
      provider: bedrockMeta.label,
      models: bedrockModels,
      requiredKey: bedrockMeta.requiredKey,
      enabled: bedrockEnabled,
      disabledReason: bedrockEnabled ? undefined : bedrockDisabledReason,
    };

    const reported = piModelIds === undefined ? null : new Set(piModelIds ?? []);
    const piGroups = reported
      ? snapshotGroups
          .map((group) => ({
            ...group,
            models: group.models.filter((model) => reported.has(model.id)),
          }))
          .filter((group) => group.models.length > 0)
      : snapshotGroups;
    return [
      ...piGroups,
      ...chatgptSubscriptionGroup("pi", configs, liveCatalog),
      opencodeGoGroup("pi", configs, envPresence, liveCatalog, liveOpencodeGoModels),
      bedrockGroup,
    ];
  }

  return snapshotGroups;
}

/**
 * Amp has no model flag. A mode (`low`..`ultra`) lets Amp choose the model, and
 * a `provider/model` id pins one (`src/providers/amp-adapter.ts`). Both need
 * AMP_API_KEY: the vendor bills the usage.
 */
export const AMP_MODES: ReadonlyArray<{ id: string; label: string }> = [
  { id: "low", label: "Low (cheapest)" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "ultra", label: "Ultra" },
];

function ampModelGroups(
  configs: SwarmConfig[] | undefined,
  envPresence: Record<string, boolean> | undefined,
  liveCatalog?: LiveModelsCatalog | null,
): ModelGroup[] {
  const enabled = hasRuntimeCredential("AMP_API_KEY", configs, envPresence);
  const pins = (["anthropic", "openai"] as const).map((providerId) => {
    const meta = SNAPSHOT_META[providerId];
    const models: ModelOption[] = Object.values(
      (liveCatalog?.[providerId] ?? snapshotCache()[providerId])?.models ?? {},
    )
      .map((m) => ({
        id: `${providerId}/${m.id}`,
        label: modelDisplayName(m.name) ?? m.id,
        provider: `${meta.label} (pinned)`,
        providerId: meta.iconKey,
        requiredKey: "AMP_API_KEY",
        ...catalogFacts(m),
        reasoningLevels: reasoningLevelsFor("amp", m.id, m),
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
    return {
      provider: `${meta.label} (pinned)`,
      models,
      requiredKey: "AMP_API_KEY",
      enabled,
    };
  });
  return [
    {
      provider: "Amp modes",
      models: AMP_MODES.map((mode) => ({
        id: mode.id,
        label: mode.label,
        provider: "Amp modes",
        providerId: "amp",
        requiredKey: "AMP_API_KEY",
        reasoningLevels: [],
      })),
      requiredKey: "AMP_API_KEY",
      enabled,
    },
    ...pins,
  ];
}

/**
 * dsh reaches models two ways: `openrouter/<id>` with OPENROUTER_API_KEY, or a
 * bare DeepSeek API id with DEEPSEEK_API_KEY (see `src/providers/dsh-adapter.ts`).
 */
function dshModelGroups(
  configs: SwarmConfig[] | undefined,
  envPresence: Record<string, boolean> | undefined,
  liveCatalog?: LiveModelsCatalog | null,
): ModelGroup[] {
  const openrouterMeta = SNAPSHOT_META.openrouter;
  const openrouter = Object.values(
    (liveCatalog?.openrouter ?? snapshotCache().openrouter)?.models ?? {},
  )
    .map((m) => ({
      id: `openrouter/${m.id}`,
      label: modelDisplayName(m.name) ?? m.id,
      provider: openrouterMeta.label,
      providerId: openrouterMeta.iconKey,
      requiredKey: openrouterMeta.requiredKey,
      ...catalogFacts(m),
      reasoningLevels: reasoningLevelsFor("dsh", m.id, m),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const deepseek = deepseekCatalogModels(liveCatalog);
  const direct: ModelOption[] = DSH_DIRECT_MODELS.map((id) => {
    const m = deepseek[id];
    return {
      id,
      label: m ? (modelDisplayName(m.name) ?? id) : id,
      provider: "DeepSeek",
      providerId: null,
      requiredKey: "DEEPSEEK_API_KEY",
      ...(m ? catalogFacts(m) : {}),
      reasoningLevels: m ? reasoningLevelsFor("dsh", id, m) : [],
    };
  });
  return [
    {
      provider: openrouterMeta.label,
      models: openrouter,
      requiredKey: openrouterMeta.requiredKey,
      enabled: hasRuntimeCredential(openrouterMeta.requiredKey, configs, envPresence),
    },
    {
      provider: "DeepSeek",
      models: direct,
      requiredKey: "DEEPSEEK_API_KEY",
      enabled: hasRuntimeCredential("DEEPSEEK_API_KEY", configs, envPresence),
    },
  ];
}

/**
 * A Grok Build plan (GROK_BUILD_API_KEY) wins over XAI_API_KEY for the models
 * both serve; `openrouter/<id>` models run through the Grok CLI as
 * OpenAI-compatible models on OPENROUTER_API_KEY. See `grokRoute` in
 * `src/utils/credentials.ts`.
 */
function grokModelGroups(
  configs: SwarmConfig[] | undefined,
  envPresence: Record<string, boolean> | undefined,
  liveCatalog?: LiveModelsCatalog | null,
): ModelGroup[] {
  const openrouterMeta = SNAPSHOT_META.openrouter;
  const openrouter = Object.values(
    (liveCatalog?.openrouter ?? snapshotCache().openrouter)?.models ?? {},
  )
    .map((m) => ({
      id: `openrouter/${m.id}`,
      label: modelDisplayName(m.name) ?? m.id,
      provider: openrouterMeta.label,
      providerId: openrouterMeta.iconKey,
      requiredKey: openrouterMeta.requiredKey,
      ...catalogFacts(m),
      reasoningLevels: reasoningLevelsFor("grok", m.id, m),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const xai = runtimeSectionModels("xai", liveCatalog);
  const hasPlan = hasRuntimeCredential("GROK_BUILD_API_KEY", configs, envPresence);
  const hasApiKey = hasRuntimeCredential("XAI_API_KEY", configs, envPresence);
  const group = (
    provider: string,
    ids: string[],
    requiredKey: string,
    enabled: boolean,
  ): ModelGroup => ({
    provider,
    requiredKey,
    enabled,
    models: ids.map((id) => {
      const m = xai[id];
      // The xAI catalog has no Composer row.
      const label =
        (m && modelDisplayName(m.name)) ?? (id === "composer-2.5" ? "Composer 2.5" : id);
      return {
        id,
        // A plan does not serve 4.3, the tier default (`GROK_PLAN_MODEL` in src/utils/credentials.ts).
        label:
          hasPlan && id === FALLBACK_MODEL.grok ? `${label} (runs as Grok 4.5 on the plan)` : label,
        provider,
        providerId: null,
        requiredKey,
        ...(m ? catalogFacts(m) : {}),
        reasoningLevels: m ? reasoningLevelsFor("grok", id, m) : [],
      };
    }),
  });
  return [
    group(
      "Grok",
      GROK_SHARED_MODELS,
      hasPlan ? "GROK_BUILD_API_KEY" : "XAI_API_KEY",
      hasPlan || hasApiKey,
    ),
    group("Grok subscription", GROK_PLAN_MODELS, "GROK_BUILD_API_KEY", hasPlan),
    group("xAI API", GROK_API_MODELS, "XAI_API_KEY", hasApiKey),
    {
      provider: openrouterMeta.label,
      models: openrouter,
      requiredKey: openrouterMeta.requiredKey,
      enabled: hasRuntimeCredential(openrouterMeta.requiredKey, configs, envPresence),
    },
  ];
}

/** Vibe runs every model it lists on MISTRAL_API_KEY; it takes no reasoning effort from the swarm. */
function vibeModelGroups(
  configs: SwarmConfig[] | undefined,
  envPresence: Record<string, boolean> | undefined,
): ModelGroup[] {
  const models: ModelOption[] = VIBE_MODELS.map(({ id, label }) => ({
    id,
    label,
    provider: "Mistral",
    providerId: null,
    requiredKey: "MISTRAL_API_KEY",
    reasoningLevels: [],
  }));
  return [
    {
      provider: "Mistral",
      models,
      requiredKey: "MISTRAL_API_KEY",
      enabled: hasRuntimeCredential("MISTRAL_API_KEY", configs, envPresence),
    },
  ];
}

/**
 * fx reaches models three ways (`src/utils/fx-models.ts`): `openrouter/<id>`
 * on OPENROUTER_API_KEY, a bare OpenAI id on OPENAI_API_KEY, and
 * `vercel/<id>` on Vercel AI Gateway's AI_GATEWAY_API_KEY. Only the gateway
 * route takes a reasoning effort. NaN, Helmcode and Anthropic keys do not work
 * with fx, so they get no group.
 */
function fxModelGroups(
  configs: SwarmConfig[] | undefined,
  envPresence: Record<string, boolean> | undefined,
  liveCatalog?: LiveModelsCatalog | null,
): ModelGroup[] {
  const routed = (providerId: "openrouter" | "vercel", effort: boolean): ModelGroup => {
    const meta = SNAPSHOT_META[providerId];
    const models: ModelOption[] = Object.values(runtimeSectionModels(providerId, liveCatalog))
      .map((m) => ({
        id: `${providerId}/${m.id}`,
        label: modelDisplayName(m.name) ?? m.id,
        provider: meta.label,
        providerId: meta.iconKey,
        requiredKey: meta.requiredKey,
        ...catalogFacts(m),
        reasoningLevels: effort ? reasoningLevelsFor("fx", m.id, m) : [],
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
    return {
      provider: meta.label,
      models,
      requiredKey: meta.requiredKey,
      enabled: hasRuntimeCredential(meta.requiredKey, configs, envPresence),
    };
  };
  const openaiModels = runtimeSectionModels("openai", liveCatalog);
  const openai: ModelOption[] = harnessModelIds("codex", openaiModels).map((id) => ({
    id,
    label: modelDisplayName(openaiModels[id]?.name) ?? humanizeModelId(id),
    ...OPENAI_META,
    ...catalogFacts({ ...openaiModels[id], id }),
    reasoningLevels: [],
  }));
  return [
    routed("openrouter", false),
    {
      provider: OPENAI_META.provider,
      models: openai,
      requiredKey: OPENAI_META.requiredKey,
      enabled: hasRuntimeCredential(OPENAI_META.requiredKey, configs, envPresence),
    },
    routed("vercel", true),
  ];
}

/**
 * Antigravity native CLI (`agy models`) serves Google Gemini models (via Google
 * OAuth or GEMINI_API_KEY) and Antigravity-hosted Claude models (via Google OAuth).
 */
function hasTruthyFlagConfig(
  key: string,
  configs: SwarmConfig[] | undefined,
  envPresence: Record<string, boolean> | undefined,
): boolean {
  const row = configs?.find((c) => c.key === key);
  if (row) {
    const normalized = row.value.trim().toLowerCase();
    return normalized === "true" || normalized === "1";
  }
  return Boolean(envPresence?.[key]);
}

function antigravityModelGroups(
  configs: SwarmConfig[] | undefined,
  envPresence: Record<string, boolean> | undefined,
  liveCatalog?: LiveModelsCatalog | null,
): ModelGroup[] {
  const googleCatalog = runtimeSectionModels("google", liveCatalog);
  const anthropicCatalog = runtimeSectionModels("anthropic", liveCatalog);
  const hasOAuth =
    Boolean(
      configs?.some((c) => /^antigravity_oauth(_\d+)?$/.test(c.key) && Boolean(c.value?.trim())),
    ) || hasRuntimeCredential("ANTIGRAVITY_OAUTH", configs, envPresence);
  const hasApiKey = hasRuntimeCredential("GEMINI_API_KEY", configs, envPresence);
  const hasAdc = hasTruthyFlagConfig("AGY_ADC_AUTH", configs, envPresence);

  const googleModels: ModelOption[] = [];
  const claudeModels: ModelOption[] = [];
  for (const entry of ANTIGRAVITY_MODELS) {
    const isAnthropic = entry.vendor === "anthropic";
    const row = isAnthropic ? anthropicCatalog[entry.id] : googleCatalog[entry.id];
    const option: ModelOption = {
      id: entry.id,
      label: entry.label,
      provider: isAnthropic ? "Google Antigravity (Claude)" : "Google Antigravity",
      providerId: isAnthropic ? "anthropic" : "google",
      requiredKey: "ANTIGRAVITY_OAUTH",
      ...(row ? catalogFacts(row) : { contextWindow: entry.contextWindow }),
      reasoningLevels: [...entry.reasoningLevels],
    };
    if (isAnthropic) {
      claudeModels.push(option);
    } else {
      googleModels.push(option);
    }
  }

  return [
    {
      provider: "Google Antigravity",
      models: googleModels,
      requiredKey: "ANTIGRAVITY_OAUTH",
      enabled: hasOAuth || hasApiKey || hasAdc,
    },
    ...(claudeModels.length > 0
      ? [
          {
            provider: "Google Antigravity (Claude)",
            models: claudeModels,
            requiredKey: "ANTIGRAVITY_OAUTH",
            // Antigravity-hosted Claude models require Google Antigravity OAuth;
            // GEMINI_API_KEY and GCP ADC only serve Gemini models.
            enabled: hasOAuth,
          },
        ]
      : []),
  ];
}

/** Cursor serves every model through one key; see `src/providers/cursor-adapter.ts`. */
function cursorModelGroups(
  configs: SwarmConfig[] | undefined,
  envPresence: Record<string, boolean> | undefined,
  liveCatalog?: LiveModelsCatalog | null,
): ModelGroup[] {
  const models: ModelOption[] = CURSOR_MODELS.map((id) => {
    const { providerId, modelId } = cursorCatalogRef(id);
    const m = runtimeSectionModels(providerId, liveCatalog)[modelId];
    return {
      id,
      label: m ? (modelDisplayName(m.name) ?? id) : id,
      provider: "Cursor",
      providerId: null,
      requiredKey: "CURSOR_API_KEY",
      ...(m ? catalogFacts(m) : {}),
      reasoningLevels: m ? reasoningLevelsFor("cursor", modelId, m) : [],
    };
  });
  return [
    {
      provider: "Cursor",
      models,
      requiredKey: "CURSOR_API_KEY",
      enabled: hasRuntimeCredential("CURSOR_API_KEY", configs, envPresence),
    },
  ];
}

/**
 * Best-effort model suggestions for ACP targets whose model namespace is known.
 * The value remains free-form because ACP servers can expose models outside
 * models.dev and custom targets have no catalog we can infer safely.
 */
export function modelGroupsForAcpTarget(
  target: AcpTarget,
  liveCatalog?: LiveModelsCatalog | null,
): ModelGroup[] {
  if (target !== "opencode") return [];

  const opencodeCache = liveCatalog?.opencode ?? snapshotCache().opencode;
  const opencodeModels: ModelOption[] = Object.values(opencodeCache?.models ?? {})
    .map((model) => ({
      id: `opencode/${model.id}`,
      label: modelDisplayName(model.name) ?? model.id,
      provider: opencodeCache?.name ?? "OpenCode Zen",
      providerId: null,
      requiredKey: "",
      ...catalogFacts(model),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));

  const providerGroups = modelGroupsForHarness(
    "opencode",
    undefined,
    undefined,
    null,
    liveCatalog,
  ).map((group) => ({ ...group, enabled: true, disabledReason: undefined }));

  return [
    {
      provider: opencodeCache?.name ?? "OpenCode Zen",
      models: opencodeModels,
      requiredKey: "",
      enabled: true,
    },
    ...providerGroups,
  ];
}

/**
 * Every model a schedule can name, across harnesses, for a picker that is not
 * tied to one agent: the Claude CLI shortnames (`opus` = the newest Opus, kept
 * because existing schedules store them), then the Claude, Codex and OpenRouter
 * catalog models. No group is credential-gated: the schedule runs on whichever
 * worker claims it.
 */
export function modelGroupsForSchedule(liveCatalog?: LiveModelsCatalog | null): ModelGroup[] {
  const anthropic = (liveCatalog?.anthropic ?? snapshotCache().anthropic)?.models ?? {};
  const aliasOptions: ModelOption[] = Object.entries(buildClaudeShortnameMap(anthropic)).map(
    ([alias, target]) => {
      const model = anthropic[target];
      return {
        id: alias,
        label: `${alias[0].toUpperCase()}${alias.slice(1)} (${modelDisplayName(model?.name) ?? humanizeModelId(target)})`,
        ...ANTHROPIC_META,
        provider: "Claude CLI alias",
        requiredKey: "",
        ...(model ? catalogFacts(model) : {}),
      };
    },
  );
  const groups: ModelGroup[] = [
    { provider: "Claude CLI alias", models: aliasOptions, requiredKey: "", enabled: true },
    ...modelGroupsForHarness("claude", undefined, undefined, null, liveCatalog),
    ...modelGroupsForHarness("codex", undefined, undefined, null, liveCatalog),
    ...modelGroupsForHarness("opencode", undefined, undefined, null, liveCatalog).filter(
      (group) => group.requiredKey === SNAPSHOT_META.openrouter.requiredKey,
    ),
  ];
  return groups
    .filter((group) => group.models.length > 0)
    .map((group) => ({ ...group, enabled: true, disabledReason: undefined }));
}

/**
 * Catalog models as the pricing table keys them (`claude-opus-5-5`, `gpt-5.6`,
 * `deepseek/deepseek-v4.1-flash`), for the rate dialog's suggestions. Empty for
 * a provider the pricing table has no catalog section for.
 */
export function pricingModelOptions(
  provider: string,
  liveCatalog?: LiveModelsCatalog | null,
): ModelOption[] {
  if (provider === "claude" || provider === "codex") {
    return modelGroupsForHarness(provider, undefined, undefined, null, liveCatalog)[0].models;
  }
  if (provider === "pi") {
    // Routed through OpenRouter: the table keys them without the router prefix.
    return modelGroupsForHarness("pi", undefined, undefined, null, liveCatalog)
      .filter((group) => group.requiredKey === SNAPSHOT_META.openrouter.requiredKey)
      .flatMap((group) => group.models)
      .map((model) => ({ ...model, id: model.id.replace(/^openrouter\//, "") }));
  }
  return [];
}

export function findModelOption(
  model: string | null | undefined,
  groups: ModelGroup[],
): ModelOption | null {
  if (!model) return null;
  for (const group of groups) {
    const found = group.models.find((m) => m.id === model);
    if (found) return found;
  }
  return null;
}

// CLI shortnames Anthropic ships in their tools (`--model opus`, etc.). Workers
// may report these verbatim — map them to the newest canonical id in the
// catalog so the row reads "Claude Sonnet 5.5" instead of a bare "sonnet".
function anthropicShortnameToId(liveCatalog?: LiveModelsCatalog | null): Record<string, string> {
  return buildClaudeShortnameMap((liveCatalog?.anthropic ?? snapshotCache().anthropic)?.models);
}

/**
 * Lookup across the live catalog first, then every known harness/snapshot — for
 * read-only surfaces (agent list, telemetry rows) that don't have configs/env
 * presence in scope. Returns `null` for custom or unknown model ids.
 */
export function findKnownModel(
  model: string | null | undefined,
  liveCatalog?: LiveModelsCatalog,
): ModelOption | null {
  if (!model) return null;
  const live = findLiveModel(model, liveCatalog);
  if (live) return live;
  const aliased = anthropicShortnameToId(liveCatalog)[model] ?? model;
  for (const harness of ["claude", "codex"] as const) {
    const found = directModels(harness, liveCatalog).find((m) => m.id === aliased);
    if (found) return found;
  }
  const subscriptionId = chatgptSubscriptionModelId(model);
  if (subscriptionId) {
    const found = directModels("codex", liveCatalog).find((m) => m.id === subscriptionId);
    return {
      id: model,
      label: found?.label ?? humanizeModelId(subscriptionId),
      provider: CHATGPT_SUBSCRIPTION_LABEL,
      providerId: "openai",
      requiredKey: "CODEX_OAUTH",
      contextWindow: found?.contextWindow,
    };
  }
  for (const providerId of SNAPSHOT_ORDER) {
    const meta = SNAPSHOT_META[providerId];
    const cache = snapshotCache()[providerId];
    const prefix = `${providerId}/`;
    if (!model.startsWith(prefix)) continue;
    const tail = model.slice(prefix.length);
    const cached = cache?.models[tail];
    if (cached) {
      return {
        id: model,
        label: modelDisplayName(cached.name) ?? cached.id,
        provider: meta.label,
        providerId: meta.iconKey,
        requiredKey: meta.requiredKey,
        ...catalogFacts(cached),
      };
    }
    // Provider prefix matched but model not in the snapshot (e.g. brand-new
    // OpenRouter route). Still surface the provider logo + a tidier label
    // by humanizing the tail instead of falling back to the raw composite id.
    return {
      id: model,
      label: humanizeModelTail(tail),
      provider: meta.label,
      providerId: meta.iconKey,
      requiredKey: meta.requiredKey,
    };
  }
  // Antigravity-native models not present in the bundled models.dev snapshot
  // (e.g. gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen). Checked after
  // SNAPSHOT_ORDER so prefixed Anthropic/OpenAI ids keep their snapshot pricing.
  const antigravityEntry = ANTIGRAVITY_MODELS.find(
    (entry) => entry.id === model || `google/${entry.id}` === model,
  );
  if (antigravityEntry) {
    return {
      id: antigravityEntry.id,
      label: antigravityEntry.label,
      provider: "Google Antigravity",
      providerId: antigravityEntry.vendor === "anthropic" ? "anthropic" : "google",
      requiredKey: "ANTIGRAVITY_OAUTH",
      contextWindow: antigravityEntry.contextWindow,
      reasoningLevels: [...antigravityEntry.reasoningLevels],
    };
  }
  // Reverse-label fallback. Some adapters report a human label (e.g.
  // pi-mono historically reported `"DeepSeek: DeepSeek V4 Flash"`) instead
  // of a slug. Match against snapshot `name` directly, and against the
  // suffix after the first `": "` (handles the `${vendor}: ${name}` form).
  const byLabel = findByLabel(model, liveCatalog);
  if (byLabel) return byLabel;
  return null;
}

function findLiveModel(model: string, catalog?: LiveModelsCatalog): ModelOption | null {
  if (!catalog) return null;
  const separator = model.indexOf("/");
  const providerId = separator < 0 ? null : model.slice(0, separator);
  const tail = separator < 0 ? model : model.slice(separator + 1);

  // Provider-qualified IDs are resolved first, preserving nested OpenRouter
  // IDs such as `openrouter/deepseek/deepseek-v4.1-flash`.
  if (providerId && Object.hasOwn(catalog, providerId)) {
    const provider = catalog[providerId as keyof LiveModelsCatalog];
    const cached = provider?.models[tail];
    if (cached && provider) return liveModelOption(model, providerId, provider, cached);
  }

  // Bare model IDs can be reported by harnesses that omit the provider.
  for (const [id, provider] of Object.entries(catalog)) {
    if (!provider) continue;
    const cached = provider.models[model];
    if (cached) return liveModelOption(model, id, provider, cached);
  }
  return null;
}

function liveModelOption(
  id: string,
  providerId: string,
  provider: CachedProvider,
  model: CachedModel,
): ModelOption {
  const iconByProvider: Partial<Record<string, ProviderIconKey>> = {
    anthropic: "anthropic",
    google: "google",
    openai: "openai",
    openrouter: "openrouter",
    "amazon-bedrock": "amazon-bedrock",
    ...Object.fromEntries(openAICompatibleProviderIds().map((id) => [id, id])),
  };
  return {
    id,
    label: modelDisplayName(model.name) ?? model.id,
    provider: provider.name ?? providerId,
    providerId: iconByProvider[providerId] ?? null,
    requiredKey: "",
    ...catalogFacts(model),
  };
}

function findByLabel(raw: string, liveCatalog?: LiveModelsCatalog | null): ModelOption | null {
  const candidates = new Set<string>();
  candidates.add(raw);
  const colonIdx = raw.indexOf(": ");
  if (colonIdx >= 0) candidates.add(raw.slice(colonIdx + 2));
  const lowered = [...candidates].map((c) => c.toLowerCase().trim());
  // The live catalog first (it names models the snapshot does not know yet),
  // then the bundled snapshot for anything the live sections dropped.
  for (const source of liveCatalog ? [liveCatalog, snapshotCache()] : [snapshotCache()]) {
    for (const providerId of SNAPSHOT_ORDER) {
      const meta = SNAPSHOT_META[providerId];
      for (const cached of Object.values(source[providerId]?.models ?? {})) {
        const name = (cached.name ?? "").toLowerCase().trim();
        if (!name) continue;
        // A harness reports "Claude Haiku 4.5" for models.dev's "Claude Haiku 4.5 (latest)".
        const shown = (modelDisplayName(cached.name) ?? "").toLowerCase().trim();
        if (!lowered.includes(name) && !lowered.includes(shown)) continue;
        return {
          id: `${providerId}/${cached.id}`,
          label: modelDisplayName(cached.name) ?? cached.id,
          provider: meta.label,
          providerId: meta.iconKey,
          requiredKey: meta.requiredKey,
          ...catalogFacts(cached),
        };
      }
    }
  }
  return null;
}

/**
 * Best-effort prettifier for model ids not in the snapshot cache. Drops the
 * vendor prefix segment (`qwen/qwen3.6-35b-a3b` → `qwen3.6-35b-a3b`) and
 * upper-cases the leading letter so it reads like a name.
 */
function humanizeModelTail(tail: string): string {
  const last = tail.split("/").pop() ?? tail;
  if (!last) return tail;
  return humanizeModelId(last);
}

/** Title-case slug segments while preserving dotted numeric versions. */
export function humanizeModelId(id: string): string {
  const words = id.match(/[a-z]+\d+(?:\.\d+)+|[a-z]+\d*|\d+(?:\.\d+)+|[A-Z]+\d*|\d+/g) ?? [id];
  return words
    .map((word) => (/[a-z]/i.test(word) ? word[0].toUpperCase() + word.slice(1) : word))
    .join(" ");
}

/**
 * The model a harness starts on when nothing is configured: the harness's
 * preferred model when the catalog lists it under an enabled provider, else the
 * first model of the first enabled provider that has no lifecycle status
 * (deprecated, beta, ...). Claude prefers the newest Opus, read from the live
 * catalog when one is passed. The open harnesses prefer `FALLBACK_MODEL`: a
 * catalog rule (newest, first, cheapest) picks an obscure OpenRouter model
 * there, and the live groups already drop a preferred id the catalog lost.
 */
export function pickDefaultModelForHarness(
  harness: LocalHarnessProvider,
  groups: ModelGroup[],
  liveCatalog?: LiveModelsCatalog | null,
): string {
  const preferred =
    FALLBACK_MODEL[harness] ||
    (harness === "claude" ? (anthropicShortnameToId(liveCatalog).opus ?? "") : "");
  const enabled = groups.filter((g) => g.enabled);
  // On a Grok Build plan alone, the worker's own default is 4.5.
  const defaults = harness === "grok" ? [preferred, "grok-4.5"] : [preferred];
  const listed = defaults.find((id) => enabled.some((g) => g.models.some((m) => m.id === id)));
  if (listed) return listed;
  const first = enabled.find((group) => group.models.length > 0)?.models;
  return (first?.find((m) => !m.status) ?? first?.[0])?.id ?? (harness === "pi" ? "" : preferred);
}

export function isLocalHarness(
  value: ProviderName | string | null | undefined,
): value is LocalHarnessProvider {
  return (
    value === "claude" ||
    value === "codex" ||
    value === "pi" ||
    value === "opencode" ||
    value === "dsh" ||
    value === "amp" ||
    value === "cursor" ||
    value === "grok" ||
    value === "fx" ||
    value === "antigravity" ||
    value === "vibe" ||
    value === "acp"
  );
}

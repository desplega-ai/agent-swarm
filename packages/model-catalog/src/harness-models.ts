/**
 * Harness-scoped views of the model catalog (model-catalog phase 4).
 *
 * The direct harnesses (claude, claude-managed, codex) used to carry
 * hand-maintained allowlists, pricing and context-window tables. They now
 * derive their model list from the catalog section their CLI talks to, with
 * the rules below. A new model therefore appears in every harness list as
 * soon as it lands in `model_catalog` (refresh or overlay row), with no code
 * change. The rules only change when a vendor ships a new *kind* of SKU
 * (e.g. an audio-only line), never per model.
 *
 * Pure module: no IO, no Bun APIs.
 */

import {
  CHATGPT_SUBSCRIPTION_HARNESSES,
  CHATGPT_SUBSCRIPTION_PROVIDER,
  chatgptSubscriptionModelId,
  chatgptSubscriptionTrait,
} from "./chatgpt-subscription.ts";
import { isAlias, parseAlias } from "./resolve-alias.ts";

/** Minimal per-model facts the filters read. */
export interface HarnessCatalogModel {
  release_date?: string | null;
  reasoning?: boolean | null;
  status?: string | null;
}

/** Catalog section (models.dev provider id) a direct harness's CLI talks to. */
export const HARNESS_CATALOG_SECTION: Readonly<Record<string, "anthropic" | "openai">> = {
  claude: "anthropic",
  "claude-managed": "anthropic",
  codex: "openai",
};

export function harnessCatalogSection(harness: string): "anthropic" | "openai" | null {
  return HARNESS_CATALOG_SECTION[harness] ?? null;
}

/**
 * Whether `harnessModelMismatch` judges this harness: the pinned-section
 * harnesses, plus grok, which runs bare xAI ids and `openrouter/<id>` only,
 * and fx, which runs the three routes of {@link fxModelRoute}.
 */
export function isHarnessModelJudged(harness: string | null | undefined): boolean {
  return (
    !!harness &&
    (harnessCatalogSection(harness) !== null ||
      harness === "grok" ||
      harness === "fx" ||
      harness === "antigravity")
  );
}

/**
 * First-party and hosted models offered by Google's native Antigravity CLI
 * (`agy models`). Models also found in models.dev (`google`, `anthropic`) pick
 * up cost and context metadata from the catalog; entries not yet listed in
 * models.dev remain selectable in pickers with their known effort levels.
 */
export interface AntigravityCatalogModel {
  readonly id: string;
  readonly label: string;
  readonly vendor: "google" | "anthropic";
  readonly reasoningLevels: ReadonlyArray<"low" | "medium" | "high" | "xhigh" | "max">;
  readonly contextWindow: number;
}

export const ANTIGRAVITY_MODELS: readonly AntigravityCatalogModel[] = [
  {
    id: "gemini-4-neon",
    label: "Gemini 4 Neon",
    vendor: "google",
    reasoningLevels: ["low", "medium", "high", "xhigh"],
    contextWindow: 1_000_000,
  },
  {
    id: "gemini-4-carbon",
    label: "Gemini 4 Carbon",
    vendor: "google",
    reasoningLevels: ["low", "medium", "high"],
    contextWindow: 1_000_000,
  },
  {
    id: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen",
    vendor: "google",
    reasoningLevels: ["low", "medium", "high", "xhigh"],
    contextWindow: 1_000_000,
  },
  {
    id: "gemini-pro-orchestrator-neon",
    label: "Orchestrator (Neon)",
    vendor: "google",
    reasoningLevels: [],
    contextWindow: 1_000_000,
  },
  {
    id: "gemini-pro-orchestrator",
    label: "Orchestrator (Carbon)",
    vendor: "google",
    reasoningLevels: [],
    contextWindow: 1_000_000,
  },
  {
    id: "gemini-pro-orchestrator-argon",
    label: "Orchestrator (Argon)",
    vendor: "google",
    reasoningLevels: [],
    contextWindow: 1_000_000,
  },
  {
    id: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    vendor: "anthropic",
    reasoningLevels: ["low", "medium", "high"],
    contextWindow: 200_000,
  },
  {
    id: "claude-sonnet-5-5",
    label: "Claude Sonnet 5.5",
    vendor: "anthropic",
    reasoningLevels: ["low", "medium", "high"],
    contextWindow: 200_000,
  },
] as const;

/** A model Mistral Vibe offers, with the levels its `thinking` option takes. */
export interface VibeCatalogModel {
  readonly id: string;
  readonly label: string;
  readonly reasoningLevels: ReadonlyArray<"off" | "low" | "medium" | "high" | "xhigh" | "max">;
}

/**
 * The models vibe-acp 3.2.9 advertises for a Vibe CLI key (its `model` config
 * option on `session/new`), with Vibe's own names and each model's
 * `thinking_levels` (checked 2026-12-24). models.dev does not list most of these
 * ids, so the levels live here. Preview models are listed: Mistral may train on
 * what they process, which their "(Preview)" label flags. The account's list can
 * hold more, so a custom id still goes through, with no effort control.
 */
export const VIBE_MODELS: readonly VibeCatalogModel[] = [
  {
    id: "mistral-large-4-0",
    label: "Mistral Large 4",
    reasoningLevels: ["low", "medium", "high"],
  },
  {
    id: "mistral-medium-latest",
    label: "Mistral Medium 3.5",
    reasoningLevels: ["off", "high"],
  },
  {
    id: "mistral-5-0-flash",
    label: "Mistral 5 Flash (Preview)",
    reasoningLevels: ["low", "high", "max"],
  },
  {
    id: "mistral-5-0-nano",
    label: "Mistral 5 Nano (Preview)",
    reasoningLevels: ["low", "high", "max"],
  },
  {
    id: "zai-glm-5-3",
    label: "GLM 5.3 (Mistral Hosted)",
    reasoningLevels: ["low", "high", "max"],
  },
  {
    id: "zai-glm-5-3-flash",
    label: "GLM 5.3 Flash (Mistral Hosted)",
    reasoningLevels: ["low", "high", "max"],
  },
  {
    id: "deepseek-v4-1-flash-1017",
    label: "DeepSeek V4.1 Flash (Mistral Hosted)",
    reasoningLevels: ["off", "low", "high", "max"],
  },
];

const ANTIGRAVITY_PREFIX_RE = /^(google|anthropic)\//i;
const ANTIGRAVITY_EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;

/**
 * Strip an optional `google/` or `anthropic/` catalog prefix so `agy --model`
 * receives the bare slug it expects (e.g. `google/gemini-4-neon` -> `gemini-4-neon`).
 */
export function normalizeAntigravityModel(model: string): string {
  return model.trim().replace(ANTIGRAVITY_PREFIX_RE, "");
}

/**
 * Base Antigravity model id with any legacy effort suffix stripped
 * (`gemini-4-neon-high` -> `gemini-4-neon`).
 */
export function antigravityBaseModelId(model: string): string {
  return normalizeAntigravityModel(model).replace(ANTIGRAVITY_EFFORT_SUFFIX_RE, "");
}

/** True when a bare model id is in Antigravity's native Gemini or hosted Claude lineup. */
export function isAntigravityModelId(model: string): boolean {
  const bare = normalizeAntigravityModel(model).toLowerCase();
  if (!bare || bare.includes("/")) return false;
  if (bare.startsWith("gemini-")) return true;
  if (bare.startsWith("claude-opus-") || bare.startsWith("claude-sonnet-")) return true;
  const base = bare.replace(ANTIGRAVITY_EFFORT_SUFFIX_RE, "");
  return ANTIGRAVITY_MODELS.some((m) => m.id === bare || m.id === base);
}

/** Where the fx harness sends a model: the fx provider, the id fx gets and the key it reads. */
export type FxRoute =
  | { fxProvider: "openrouter"; fxModel: string; keyVar: "OPENROUTER_API_KEY" }
  | { fxProvider: "gateway"; fxModel: string; keyVar: "AI_GATEWAY_API_KEY" }
  | { fxProvider: "openai"; fxModel: string; keyVar: "OPENAI_API_KEY" };

/** Why a swarm model string has no fx route, for a namespace that has a known reason. */
const FX_REJECTED_NAMESPACES: Readonly<Record<string, string>> = {
  nan: "fx rejects NaN's streams (InconsistentFinishReason on its trailing usage chunk, fx 0.0.15)",
  helmcode: "Helmcode is not verified on fx yet",
  anthropic:
    "fx cannot speak the Anthropic Messages API; use openrouter/anthropic/<id> or vercel/anthropic/<id>",
};

const FX_ROUTES_HINT =
  "The fx harness runs openrouter/<vendor>/<id> (OPENROUTER_API_KEY), vercel/<vendor>/<id> (AI_GATEWAY_API_KEY) or a bare OpenAI id (OPENAI_API_KEY).";

/**
 * The fx route for a swarm model string, or the reason it has none:
 *
 * - `openrouter/<vendor>/<id>` runs on the `openrouter` custom connection as `<vendor>/<id>`;
 * - `vercel/<vendor>/<id>` runs on fx's built-in `gateway` provider as `<vendor>/<id>`;
 * - a bare id (no slash) runs on the `openai` custom connection.
 *
 * Shape only: no catalog lookup. Pure.
 */
export function fxModelRoute(model: string): FxRoute | { error: string } {
  const id = model.trim();
  if (!id) return { error: `An empty model has no fx route. ${FX_ROUTES_HINT}` };
  const slash = id.indexOf("/");
  if (slash < 0) return { fxProvider: "openai", fxModel: id, keyVar: "OPENAI_API_KEY" };
  const namespace = id.slice(0, slash).toLowerCase();
  const rest = id.slice(slash + 1).trim();
  if (namespace === "openrouter" && rest) {
    return { fxProvider: "openrouter", fxModel: rest, keyVar: "OPENROUTER_API_KEY" };
  }
  if (namespace === "vercel" && rest) {
    return { fxProvider: "gateway", fxModel: rest, keyVar: "AI_GATEWAY_API_KEY" };
  }
  const reason = FX_REJECTED_NAMESPACES[namespace];
  return {
    error: `Model "${id}" has no fx route${reason ? `: ${reason}` : ""}. ${FX_ROUTES_HINT}`,
  };
}

const XAI_PREFIX_RE = /^xai\//i;
/** xAI names every model `grok-*`; a slash means another namespace. */
const GROK_ID_RE = /^grok-[^/]+$/i;

/**
 * The model id the Grok CLI runs: `xai/<id>` is the xAI catalog's qualified
 * spelling of a bare xAI id, so the prefix is dropped. Every other value,
 * `openrouter/<vendor>/<id>` included, is returned trimmed.
 */
export function normalizeGrokModel(model: string): string {
  return model.trim().replace(XAI_PREFIX_RE, "");
}

const DATED_ID_RE = /-\d{8}$/;
const ISO_DATED_ID_RE = /-\d{4}-\d{2}-\d{2}$/;

/**
 * OpenAI id tokens that mark a SKU Codex cannot drive as an agent (chat-only
 * aliases, audio/realtime/image lines, research previews, pro tiers that only
 * serve the background Responses API, ChatGPT-only research previews such as
 * `-spark`).
 */
const CODEX_EXCLUDED_TOKENS = new Set([
  "chat",
  "latest",
  "pro",
  "nano",
  "spark",
  "realtime",
  "audio",
  "image",
  "search",
  "transcribe",
  "tts",
  "deep",
  "research",
  "oss",
]);

/** Oldest GPT major the Codex CLI drives (the Responses-API agentic line). */
const CODEX_MIN_GPT_MAJOR = 5;

/**
 * Whether a catalog model belongs in a harness's model list. Deprecated
 * models are dropped everywhere; pricing and context lookups still resolve
 * them (see the runtime catalog), only pickers and allowlists hide them.
 */
export function isHarnessCatalogModel(
  harness: string,
  id: string,
  model: HarnessCatalogModel = {},
): boolean {
  const lower = id.toLowerCase();
  if (model.status === "deprecated") return false;
  const section = harnessCatalogSection(harness);
  if (section === "anthropic") {
    if (!lower.startsWith("claude-")) return false;
    if (DATED_ID_RE.test(lower) || lower.endsWith("-latest")) return false;
    // Pre-4 generations (claude-3-5-sonnet ...) are retired for agent use.
    if (/^claude-\d/.test(lower)) return false;
    return true;
  }
  if (section === "openai") {
    const match = /^gpt-(\d+)/.exec(lower);
    if (!match || Number(match[1]) < CODEX_MIN_GPT_MAJOR) return false;
    if (DATED_ID_RE.test(lower) || ISO_DATED_ID_RE.test(lower)) return false;
    if (model.reasoning === false) return false;
    for (const token of lower.split("-")) {
      if (CODEX_EXCLUDED_TOKENS.has(token)) return false;
    }
    return true;
  }
  return false;
}

/**
 * The model `harness` runs on the ChatGPT subscription pool for `model`, from
 * its trait, else null (the model keeps its API key). `native` serves every
 * model as is; `prefixed` serves an `openai-codex/<id>` model, and moves a
 * bare or `openai/` Codex-line GPT id to `openai-codex/<id>`.
 */
export function chatgptSubscriptionModel(
  harness: string,
  model: string | null | undefined,
): string | null {
  const trait = chatgptSubscriptionTrait(harness);
  const trimmed = model?.trim() ?? "";
  if (trait.kind === "native") return trimmed;
  if (trait.kind !== "prefixed") return null;
  if (chatgptSubscriptionModelId(trimmed)) return trimmed;
  const id = trimmed.toLowerCase().startsWith("openai/")
    ? trimmed.slice("openai/".length)
    : trimmed;
  if (!id || id.includes("/") || !isHarnessCatalogModel("codex", id)) return null;
  return `${CHATGPT_SUBSCRIPTION_PROVIDER}/${id}`;
}

/** Newest first: release_date desc (missing dates sort first — just-launched overlay rows), then id desc. */
export function compareNewestFirst(
  a: { id: string; release_date?: string | null },
  b: { id: string; release_date?: string | null },
): number {
  const ra = a.release_date ?? "9999";
  const rb = b.release_date ?? "9999";
  if (ra !== rb) return ra > rb ? -1 : 1;
  return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
}

/** Harness model ids from one catalog section, filtered and newest first. */
export function harnessModelIds(
  harness: string,
  models: Record<string, HarnessCatalogModel> | undefined,
): string[] {
  return Object.entries(models ?? {})
    .filter(([id, m]) => isHarnessCatalogModel(harness, id, m))
    .map(([id, m]) => ({ id, release_date: m.release_date ?? null }))
    .sort(compareNewestFirst)
    .map((m) => m.id);
}

/**
 * Version-free family key used for CLI-unsupported fallback:
 * `claude-opus-5-5` → `claude-opus`, `gpt-5.6-terra` → `gpt-terra`,
 * `gpt-5.4-mini` → `gpt-mini`, `claude-haiku-4-5-20251001` → `claude-haiku`.
 */
export function modelFamilyKey(id: string): string {
  const slash = id.lastIndexOf("/");
  const tail = (slash >= 0 ? id.slice(slash + 1) : id).toLowerCase();
  return tail
    .split("-")
    .filter((token) => token !== "" && !/^\d+(\.\d+)*$/.test(token))
    .join("-");
}

/**
 * Bare Claude CLI shortnames (`opus`, `sonnet`, ...) → newest canonical id,
 * derived from the anthropic section. Same token rule as the frozen
 * `buildClaudeAliasMap`, except a model with no `release_date` ranks as the
 * newest of its family: only just-launched models (pinned snapshot entries,
 * overlay rows written before models.dev lists them) lack a date.
 */
export function buildClaudeShortnameMap(
  models: Record<string, HarnessCatalogModel> | undefined,
): Record<string, string> {
  const best = new Map<string, { id: string; release_date: string | null }>();
  for (const [rawId, m] of Object.entries(models ?? {})) {
    const id = rawId.toLowerCase();
    if (!id.startsWith("claude")) continue;
    if (DATED_ID_RE.test(id) || id.endsWith("-latest")) continue;
    if (m.status === "deprecated") continue;
    const candidate = { id: rawId, release_date: m.release_date ?? null };
    for (const token of id.split("-")) {
      if (token === "claude" || !/^[a-z]+$/.test(token)) continue;
      const current = best.get(token);
      if (!current || compareNewestFirst(candidate, current) < 0) best.set(token, candidate);
    }
  }
  const out: Record<string, string> = {};
  for (const [alias, model] of best) out[alias] = model.id;
  return out;
}

/** Catalog sections as the guard reads them (a subset of `ModelsDevCatalog`). */
export type HarnessCatalogSections = Record<
  string,
  { models?: Record<string, HarnessCatalogModel> } | undefined
>;

/** Claude CLI context-window suffix (`sonnet[1m]`): the CLI reads it, the catalog does not list it. */
const CONTEXT_SUFFIX_RE = /\[1m\]$/i;
const MAX_EXAMPLE_IDS = 8;

/**
 * Null when `model` runs on `harness`, else the reason. Only the pinned
 * harnesses (claude, claude-managed, codex), grok (`grokModelMismatch`) and fx
 * (`fxModelMismatch`) are judged; every other harness,
 * and an id the catalog does not know at all, passes (the catalog membership
 * check decides those). Legacy shortnames and `modelTier` never reach here as
 * a cross-harness problem: a bare `opus` on codex is unknown to every section.
 *
 * Pure: no IO, so the worker can call it with the runtime catalog.
 */
export function harnessModelMismatch(
  model: string,
  harness: string | null | undefined,
  sections: HarnessCatalogSections,
  context: { agentName?: string | null; agentId?: string | null } = {},
): string | null {
  const subscriptionId = chatgptSubscriptionModelId(model);
  if (harness && subscriptionId && !CHATGPT_SUBSCRIPTION_HARNESSES.includes(harness)) {
    return subscriptionMismatchMessage(model.trim(), subscriptionId, harness, context);
  }
  if (harness === "grok") return grokModelMismatch(model, sections, context);
  if (harness === "fx") return fxModelMismatch(model, sections, context);
  if (harness === "antigravity") return antigravityModelMismatch(model, sections, context);
  const section = harness ? harnessCatalogSection(harness) : null;
  if (!harness || !section) return null;
  const id = model.trim().replace(CONTEXT_SUFFIX_RE, "");
  if (!id) return null;
  const own = sections[section]?.models ?? {};
  const fail = () => harnessMismatchMessage(model.trim(), harness, section, own, context);

  if (isAlias(id)) {
    const parsed = parseAlias(id);
    // Bad grammar is the alias check's job, not this one.
    if (!parsed) return null;
    return parsed.kind === section ? null : fail();
  }

  let bare = id;
  const slash = id.indexOf("/");
  if (slash > 0) {
    if (id.slice(0, slash) !== section) return fail();
    // The harness's own namespace: judge the rest like a bare id, so an
    // uncatalogued id defers to the caller's custom-model check.
    bare = id.slice(slash + 1);
  }

  if (section === "anthropic" && Object.hasOwn(buildClaudeShortnameMap(own), bare)) return null;
  if (Object.hasOwn(own, bare)) {
    // Snapshot and latest suffixes hide duplicate picker entries, not valid
    // Claude overrides. Keep the deprecated and pre-4 family checks intact.
    const familyId =
      section === "anthropic" ? bare.replace(DATED_ID_RE, "").replace(/-latest$/i, "") : bare;
    return isHarnessCatalogModel(harness, familyId, own[bare]) ? null : fail();
  }
  for (const [name, other] of Object.entries(sections)) {
    if (name === section) continue;
    if (other?.models && Object.hasOwn(other.models, bare)) return fail();
  }
  if (isAntigravityGoogleModel(bare)) return fail();
  return null;
}

/**
 * The grok harness sends a bare id to xAI and registers `openrouter/<id>` as
 * an OpenAI-compatible model on OpenRouter; nothing else has a route. So a
 * `latest:openrouter/...` alias, `openrouter/<id>`, an xAI id (bare or
 * `xai/`-qualified) and an id no section knows pass; another vendor's
 * namespace, alias or catalog id fails. An xAI id is one the `xai` section
 * lists or any `grok-*` id: the API catalog carries no `xai` section, and
 * aggregator sections (`opencode`) list xAI's bare ids too.
 */
function grokModelMismatch(
  model: string,
  sections: HarnessCatalogSections,
  context: { agentName?: string | null; agentId?: string | null },
): string | null {
  const id = model.trim();
  if (!id) return null;
  const fail = () => grokMismatchMessage(id, sections, context);
  if (isAlias(id)) {
    const parsed = parseAlias(id);
    if (!parsed) return null;
    return parsed.kind === "openrouter" ? null : fail();
  }
  if (/^openrouter\/./i.test(id)) return null;
  const bare = normalizeGrokModel(id);
  if (!bare || bare.includes("/")) return fail();
  if (GROK_ID_RE.test(bare) || Object.hasOwn(sections.xai?.models ?? {}, bare)) return null;
  for (const [name, other] of Object.entries(sections)) {
    if (name === "xai") continue;
    if (other?.models && Object.hasOwn(other.models, bare)) return fail();
  }
  if (isAntigravityGoogleModel(bare)) return fail();
  return null;
}

/**
 * The fx harness routes by namespace ({@link fxModelRoute}). A `latest:openrouter`
 * or `latest:openai` alias resolves onto a route (`openrouter/<id>`, a bare
 * OpenAI id); `latest:anthropic` resolves to a bare Claude id fx would send to
 * OpenAI, so it fails. A bare id another section lists but `openai` does not
 * (`claude-opus-5-5`, `grok-4.6`) would reach OpenAI too, so it fails; an id no
 * section knows passes, as for every judged harness.
 */
function fxModelMismatch(
  model: string,
  sections: HarnessCatalogSections,
  context: { agentName?: string | null; agentId?: string | null },
): string | null {
  const id = model.trim();
  if (!id) return null;
  const agent = context.agentId
    ? ` of agent "${context.agentName ?? context.agentId}" (${context.agentId})`
    : "";
  const fail = (reason: string) =>
    `Model "${id}" does not run on the fx harness${agent}. ${reason} Use modelTier (smol, regular, smart, ultra) for portable intent, or omit model and let the assignee resolve it.`;
  if (isAlias(id)) {
    const parsed = parseAlias(id);
    if (!parsed) return null;
    return parsed.kind === "openrouter" || parsed.kind === "openai"
      ? null
      : fail(`A latest:${parsed.kind} alias resolves to an id fx cannot route. ${FX_ROUTES_HINT}`);
  }
  const route = fxModelRoute(id);
  if ("error" in route) return fail(route.error);
  if (route.fxProvider !== "openai") return null;
  if (Object.hasOwn(sections.openai?.models ?? {}, id)) return null;
  for (const [name, other] of Object.entries(sections)) {
    if (name === "openai" || !other?.models) continue;
    if (Object.hasOwn(other.models, id) || (name === "anthropic" && isClaudeShortname(id, other))) {
      return fail(
        `A bare id runs on OpenAI (OPENAI_API_KEY), and "${id}" is in the ${name} catalog, not openai. ${FX_ROUTES_HINT}`,
      );
    }
  }
  if (isAntigravityGoogleModel(id)) {
    return fail(
      `A bare id runs on OpenAI (OPENAI_API_KEY), and "${id}" is a Google Antigravity model, not openai. ${FX_ROUTES_HINT}`,
    );
  }
  return null;
}

/**
 * The antigravity harness runs Google Gemini models (via Google OAuth or
 * GEMINI_API_KEY) and Antigravity-hosted Claude models (via Google OAuth).
 * Bare Gemini/Claude ids (or `google/` / `anthropic/` qualified forms) and
 * unknown custom ids pass; other vendors' namespaces, aliases or catalog ids fail.
 */
function antigravityModelMismatch(
  model: string,
  sections: HarnessCatalogSections,
  context: { agentName?: string | null; agentId?: string | null },
): string | null {
  const id = model.trim();
  if (!id) return null;
  const agent = context.agentId
    ? ` of agent "${context.agentName ?? context.agentId}" (${context.agentId})`
    : "";
  const examples = ANTIGRAVITY_MODELS.slice(0, 6)
    .map((m) => m.id)
    .join(", ");
  const fail = () =>
    `Model "${id}" does not run on the antigravity harness${agent}. The antigravity harness accepts Gemini and Antigravity-hosted Claude models (for example: ${examples}). Use modelTier (smol, regular, smart, ultra) for portable intent, or omit model and let the assignee resolve it.`;
  if (isAlias(id)) {
    const parsed = parseAlias(id);
    if (!parsed) return null;
    return parsed.kind === "anthropic" ? null : fail();
  }
  const bare = normalizeAntigravityModel(id);
  if (!bare || bare.includes("/")) return fail();
  if (isAntigravityModelId(bare)) return null;
  const base = antigravityBaseModelId(bare);
  if (
    Object.hasOwn(sections.google?.models ?? {}, bare) ||
    Object.hasOwn(sections.google?.models ?? {}, base)
  ) {
    return null;
  }
  for (const [name, other] of Object.entries(sections)) {
    if (name === "google" || !other?.models) continue;
    if (
      Object.hasOwn(other.models, bare) ||
      (name === "anthropic" && isClaudeShortname(bare, other))
    ) {
      return fail();
    }
  }
  return null;
}

function isAntigravityGoogleModel(id: string): boolean {
  const base = antigravityBaseModelId(id).toLowerCase();
  return ANTIGRAVITY_MODELS.some((m) => m.vendor === "google" && m.id === base);
}

function isClaudeShortname(
  id: string,
  section: { models?: Record<string, HarnessCatalogModel> },
): boolean {
  return Object.hasOwn(buildClaudeShortnameMap(section.models), id);
}

function grokMismatchMessage(
  model: string,
  sections: HarnessCatalogSections,
  context: { agentName?: string | null; agentId?: string | null },
): string {
  const agent = context.agentId
    ? ` of agent "${context.agentName ?? context.agentId}" (${context.agentId})`
    : "";
  // Examples from the xai section, else the `grok-*` ids any section lists.
  const pool = sections.xai?.models
    ? [sections.xai.models]
    : Object.values(sections).map((section) => section?.models ?? {});
  const best = new Map<string, { id: string; release_date: string | null }>();
  for (const models of pool) {
    for (const [id, m] of Object.entries(models)) {
      if (m.status === "deprecated" || !GROK_ID_RE.test(id) || best.has(id)) continue;
      best.set(id, { id, release_date: m.release_date ?? null });
    }
  }
  const ids = [...best.values()].sort(compareNewestFirst).map((m) => m.id);
  const extra = ids.length - MAX_EXAMPLE_IDS;
  const examples = ids.length
    ? ` (for example: ${ids.slice(0, MAX_EXAMPLE_IDS).join(", ")}${extra > 0 ? ` and ${extra} more` : ""})`
    : "";
  return `Model "${model}" does not run on the grok harness${agent}. The grok harness accepts xai catalog models${examples} and openrouter/<vendor>/<id>. Use modelTier (smol, regular, smart, ultra) for portable intent, or omit model and let the assignee resolve it.`;
}

function subscriptionMismatchMessage(
  model: string,
  bareId: string,
  harness: string,
  context: { agentName?: string | null; agentId?: string | null },
): string {
  const agent = context.agentId
    ? ` of agent "${context.agentName ?? context.agentId}" (${context.agentId})`
    : "";
  const codexHint =
    harness === "codex" ? ` On codex, use "${bareId}": codex runs it on the pool directly.` : "";
  return `Model "${model}" does not run on the ${harness} harness${agent}. The ChatGPT subscription prefix (openai-codex/) is for the ${CHATGPT_SUBSCRIPTION_HARNESSES.join(" and ")} harness.${codexHint}`;
}

function harnessMismatchMessage(
  model: string,
  harness: string,
  section: string,
  own: Record<string, HarnessCatalogModel>,
  context: { agentName?: string | null; agentId?: string | null },
): string {
  const agent = context.agentId
    ? ` of agent "${context.agentName ?? context.agentId}" (${context.agentId})`
    : "";
  const ids = harnessModelIds(harness, own);
  const extra = ids.length - MAX_EXAMPLE_IDS;
  const examples =
    ids.slice(0, MAX_EXAMPLE_IDS).join(", ") + (extra > 0 ? ` and ${extra} more` : "");
  return `Model "${model}" does not run on the ${harness} harness${agent}. The ${harness} harness accepts ${section} catalog models, for example: ${examples}. Use modelTier (smol, regular, smart, ultra) for portable intent, or omit model and let the assignee resolve it.`;
}

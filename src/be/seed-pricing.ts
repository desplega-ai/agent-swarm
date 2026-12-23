/**
 * Phase 2 of the cost-tracking plan — seed the `pricing` table at server boot.
 *
 * The vendored models.dev snapshot at `src/be/modelsdev-cache.json` is the
 * cold-start fallback for per-token rates. Runtime freshness is owned by
 * `src/be/pricing-refresh.ts`, which fetches models.dev after boot and inserts
 * newer effective rows when prices change. We project both sources into rows keyed by
 * `(provider, model, token_class)` so the recompute path in
 * `src/http/session-cost-recompute.ts` can rebuild USD from tokens regardless
 * of which adapter wrote the row.
 *
 * Manual overrides (Anthropic runtime/search fees, Cognition ACU) live in
 * {@link MANUAL_PRICING_OVERRIDES} — models.dev doesn't surface those.
 *
 * The seeder uses `INSERT OR IGNORE` keyed on the pricing PK
 * `(provider, model, token_class, effective_from)` with `effective_from = 0`,
 * so re-runs on every boot are no-ops once seeded. Operators who need to bump
 * a rate insert a new row with a later `effective_from` via the existing
 * admin route (`POST /api/pricing`) — we don't overwrite seed rows.
 */

import { openAICompatibleProviderIds } from "@desplega/model-catalog";
import type { PricingProvider, PricingTokenClass } from "../types";
import {
  loadModelsDevCache,
  type ModelsDevCache,
  type ModelsDevCostBlock,
} from "./modelsdev-cache";
import { normalizeModelKey } from "./pricing-normalize";
import { getStorage } from "./storage";

/**
 * Per-harness manual rates that models.dev doesn't carry. Keep the source URL
 * and a verification date next to each entry so {@link MANUAL_PRICING_OVERRIDES}
 * doubles as living documentation.
 */
const MANUAL_PRICING_OVERRIDES: Array<{
  provider: PricingProvider;
  model: string;
  tokenClass: PricingTokenClass;
  pricePerMillionUsd: number;
  source: string;
  verified: string; // YYYY-MM-DD
}> = [
  {
    provider: "claude",
    model: "*",
    tokenClass: "web_search",
    // $10 / 1,000 requests = $0.01/request. Like `runtime_hour`, request
    // units are stored per million so the shared price-book shape still fits.
    pricePerMillionUsd: 10_000,
    source: "https://docs.claude.com/en/docs/about-claude/pricing",
    verified: "2026-08-06",
  },
  {
    provider: "claude-managed",
    model: "*",
    tokenClass: "web_search",
    pricePerMillionUsd: 10_000,
    source: "https://docs.claude.com/en/docs/about-claude/pricing",
    verified: "2026-08-06",
  },
  {
    provider: "claude-managed",
    // '*' = applies regardless of which Claude model the managed run picks.
    // The runtime fee is per session-hour, not per model.
    model: "*",
    tokenClass: "runtime_hour",
    // $0.08 / hour expressed as USD per "million units" so it fits the same
    // rate table. The adapter will multiply by hours, not by tokens — the
    // unit is a convention specific to `runtime_hour`.
    pricePerMillionUsd: 0.08 * 1_000_000,
    source: "https://docs.claude.com/en/api/agent-sdk/managed-runtime#pricing",
    verified: "2026-04-28",
  },
  {
    provider: "devin",
    model: "*",
    tokenClass: "acu",
    pricePerMillionUsd: 2.25 * 1_000_000,
    source: "https://devin.ai/pricing",
    verified: "2026-04-28",
  },
];

/**
 * Adapter-specific shortname → models.dev key. Some adapters report `model`
 * fields the models.dev snapshot doesn't index directly; we map them here.
 */
const ANTHROPIC_SHORTNAME_TO_MODELSDEV: Record<string, string> = {
  fable: "claude-fable-5-2",
  mythos: "claude-mythos-5-1",
  opus: "claude-opus-5-6",
  sonnet: "claude-sonnet-5-6",
  haiku: "claude-haiku-4-5",
};

/** Official rates used until a newly released model reaches the vendored models.dev snapshot. */
const ANTHROPIC_SHORTNAME_PRICING_FALLBACKS: Record<string, ModelsDevCostBlock> = {
  // https://platform.claude.com/docs/en/about-claude/pricing (verified 2026-12-22)
  "claude-opus-5-6": { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  // Cache hits on Sonnet 5.6 cost 0.05x input, not the usual 0.1x.
  "claude-sonnet-5-6": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  "claude-fable-5-2": { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
  "claude-mythos-5-1": { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
};

/**
 * Cursor's own models, which models.dev does not list. Rates are Cursor's
 * published per-token prices (verified 2026-10-05):
 * https://cursor.com/docs/models-and-pricing and https://cursor.com/blog/composer-2-5.
 *
 * Fast is Composer's default variant ("fast is the default option") and the
 * adapter never sets the `fast` param, so these are the Composer 2.5 (Fast)
 * rates. Cursor publishes no cache-write rate. `composer-2` is retired and
 * Cursor reroutes it to Composer 2.5 (https://cursor.com/docs/sdk/typescript).
 * `default` (Auto) has no rate of its own: it bills at the list price of the
 * model each request is routed to, so it stays unpriced.
 */
const CURSOR_FIRST_PARTY_PRICING: Record<string, ModelsDevCostBlock> = {
  "composer-2.5": { input: 3, output: 15, cache_read: 0.5 },
  "composer-2": { input: 3, output: 15, cache_read: 0.5 },
};

/**
 * Composer on a Grok Build plan (the grok harness), which sends `fast=false`:
 * the standard rate, verified 2026-12-22 on
 * https://docs.grok.com/build/agents-window/models-and-pricing. The Grok models
 * it serves cost the xAI API rates seeded from models.dev.
 */
const GROK_BUILD_COMPOSER_PRICING: ModelsDevCostBlock = {
  input: 0.5,
  output: 2.5,
  cache_read: 0.2,
};

/**
 * The models vibe-acp 3.2.7 offers a Vibe CLI key, at Mistral's published
 * Standard prices in USD per 1M tokens (https://docs.mistral.ai/inference/pricing,
 * checked 2026-12-21; regional inference, +10%, is off, as Vibe calls the
 * global endpoint). Keys are the ids Vibe reports. models.dev lists Large 4 as
 * `mistral-large-4` at about twice this price, and has neither Mistral 5 model
 * nor DeepSeek V4.1 Flash, so Mistral's own page is the source.
 * `mistral-medium-latest` (Medium 3.5) is not on that page: it is priced from
 * models.dev's Mistral section in `buildModelsDevSeedRows`.
 */
const VIBE_FIRST_PARTY_PRICING: Record<string, ModelsDevCostBlock> = {
  "mistral-large-4-0": { input: 0.7, output: 2.1, cache_read: 0.07 },
  "mistral-5-0-flash": { input: 0.21, output: 0.6, cache_read: 0.025 },
  "mistral-5-0-nano": { input: 0.105, output: 0.3, cache_read: 0.0125 },
  "zai-glm-5-3": { input: 1.4, output: 4.4, cache_read: 0.14 },
  "zai-glm-5-3-flash": { input: 0.15, output: 0.5, cache_read: 0.03 },
  "deepseek-v4-1-flash-1017": { input: 0.3, output: 1.2, cache_read: 0.007 },
};

/** Vibe models Mistral's pricing page does not list, priced from models.dev's Mistral section. */
const VIBE_MODELSDEV_MODELS = ["mistral-medium-latest"] as const;

export interface PricingSeedRow {
  provider: PricingProvider;
  model: string;
  tokenClass: PricingTokenClass;
  pricePerMillionUsd: number;
}

/**
 * Project a models.dev `cost` block into our pricing-table token classes.
 * Returns one row per non-null cost field.
 */
function projectCostBlock(
  provider: PricingProvider,
  model: string,
  cost: ModelsDevCostBlock,
  opts: { anthropicBilled?: boolean } = {},
): PricingSeedRow[] {
  // Phase 2 fix — canonicalize the seed key with the same normalizer the
  // lookup path uses. Idempotent for keys models.dev already serves in
  // canonical form (the common case); also collapses any future drift.
  const key = normalizeModelKey(provider, model);
  const rows: PricingSeedRow[] = [];
  if (typeof cost.input === "number") {
    rows.push({ provider, model: key, tokenClass: "input", pricePerMillionUsd: cost.input });
  }
  if (typeof cost.output === "number") {
    rows.push({ provider, model: key, tokenClass: "output", pricePerMillionUsd: cost.output });
  }
  if (typeof cost.cache_read === "number") {
    rows.push({
      provider,
      model: key,
      tokenClass: "cached_input",
      pricePerMillionUsd: cost.cache_read,
    });
  }
  if (typeof cost.cache_write === "number") {
    rows.push({
      provider,
      model: key,
      tokenClass: "cache_write",
      pricePerMillionUsd: cost.cache_write,
    });
    // The 2x rule is Anthropic billing. Callers projecting a mixed catalog
    // (pi's OpenRouter/OpenAI passthrough) must say per-model whether the row
    // is Anthropic-billed — a fabricated 1h rate on e.g. DeepSeek would be
    // worse than an absent one.
    const anthropicBilled =
      opts.anthropicBilled ?? (provider === "claude" || provider === "claude-managed");
    if (anthropicBilled && typeof cost.input === "number") {
      rows.push({
        provider,
        model: key,
        tokenClass: "cache_write_1h",
        // Anthropic bills 1-hour cache creation at 2x the base input rate.
        pricePerMillionUsd: cost.input * 2,
      });
    }
  }
  return rows;
}

/** A projected row plus the models.dev id it came from, before normalized ids are collapsed. */
interface SourcedSeedRow {
  sourceId: string;
  row: PricingSeedRow;
}

/** Whether `candidate` beats `current` as the source of a normalized `key`. */
function outranksSource(candidate: string, current: string, key: string): boolean {
  const a = candidate.toLowerCase();
  const b = current.toLowerCase();
  if ((a === key) !== (b === key)) return a === key;
  return a > b;
}

/**
 * `normalizeModelKey` can fold several models.dev ids onto one key: amp strips
 * OpenAI's dated snapshots, so `gpt-4o`, `gpt-4o-2024-05-13`, `gpt-4o-2024-08-06`
 * and `gpt-4o-2024-11-20` all become `amp|gpt-4o`, at different prices. The
 * refresh writes every changed row at one `effective_from`, so two prices for
 * one (provider, model, tokenClass) hit the pricing primary key and roll back
 * the whole batch.
 *
 * Rule: one source id wins per (provider, normalized model), and all its token
 * classes come from it. The id that is already canonical (the undated alias)
 * wins; failing that, the greatest id, i.e. the newest dated snapshot. A source
 * id repeated across catalog sections keeps its first row per token class.
 */
function collapseNormalizedIds(sourced: SourcedSeedRow[]): PricingSeedRow[] {
  const modelKey = (row: PricingSeedRow) => `${row.provider}\u0000${row.model}`;
  const winners = new Map<string, string>();
  for (const { sourceId, row } of sourced) {
    const current = winners.get(modelKey(row));
    if (current === undefined || outranksSource(sourceId, current, row.model)) {
      winners.set(modelKey(row), sourceId);
    }
  }

  const seen = new Set<string>();
  const rows: PricingSeedRow[] = [];
  for (const { sourceId, row } of sourced) {
    if (winners.get(modelKey(row)) !== sourceId) continue;
    const rowKey = `${modelKey(row)}\u0000${row.tokenClass}`;
    if (seen.has(rowKey)) continue;
    seen.add(rowKey);
    rows.push(row);
  }
  return rows;
}

/**
 * Build the full set of seed rows from a loaded models.dev cache.
 *
 * The mapping logic is intentionally per-provider so the matrix between
 * "what the adapter writes for `model`" and "what models.dev keys by" is
 * explicit and auditable.
 */
export function buildModelsDevSeedRows(cache: ModelsDevCache): PricingSeedRow[] {
  const sourced: SourcedSeedRow[] = [];
  const add = (sourceId: string, projected: PricingSeedRow[]) => {
    for (const row of projected) sourced.push({ sourceId, row });
  };

  // ---- Anthropic / claude family ----------------------------------------
  // The 'claude' provider (local-CLI adapter) reports the model id as the
  // Anthropic CLI returns it. The 'claude-managed' provider may report
  // either a dated full id or a non-dated id. We project both keyed forms
  // for each model so the recompute path resolves either way.
  const anthropic = cache.anthropic?.models ?? {};
  for (const [id, model] of Object.entries(anthropic)) {
    if (!model?.cost) continue;
    for (const provider of ["claude", "claude-managed"] as const) {
      add(id, projectCostBlock(provider, id, model.cost));
    }
  }
  // Anthropic shortnames (opus/sonnet/haiku) → resolve to the current default.
  for (const [shortname, fullId] of Object.entries(ANTHROPIC_SHORTNAME_TO_MODELSDEV)) {
    const cost =
      anthropic[fullId]?.cost ??
      (cache.anthropic ? ANTHROPIC_SHORTNAME_PRICING_FALLBACKS[fullId] : undefined);
    if (!cost) continue;
    for (const provider of ["claude", "claude-managed"] as const) {
      add(shortname, projectCostBlock(provider, shortname, cost));
    }
  }
  // Pi-mono uses anthropic models via OpenRouter mirrors; project those too.
  for (const [shortname, fullId] of Object.entries(ANTHROPIC_SHORTNAME_TO_MODELSDEV)) {
    const cost =
      anthropic[fullId]?.cost ??
      (cache.anthropic ? ANTHROPIC_SHORTNAME_PRICING_FALLBACKS[fullId] : undefined);
    if (!cost) continue;
    add(shortname, projectCostBlock("pi", shortname, cost, { anthropicBilled: true }));
  }

  // ---- Amp (Anthropic, OpenAI, Google and Fireworks models by id) ---------
  // Amp reports the model it routed a mode to, in the vendor's own id. Its
  // cache-creation tokens are billed as input everywhere but Anthropic (the
  // adapter moves them), so only Anthropic's `cache_write` rate is used.
  for (const section of ["anthropic", "openai", "google", "fireworks-ai"]) {
    for (const [id, model] of Object.entries(cache[section]?.models ?? {})) {
      if (!model?.cost) continue;
      add(id, projectCostBlock("amp", id, model.cost));
    }
  }

  // ---- OpenAI / codex family --------------------------------------------
  const openai = cache.openai?.models ?? {};
  for (const [id, model] of Object.entries(openai)) {
    if (!model?.cost) continue;
    add(id, projectCostBlock("codex", id, model.cost));
    // Phase 2 fix — pi-mono can route to openai models through the
    // github-copilot proxy (`github-copilot/gpt-5.4`). The lookup helper
    // strips the prefix, so we seed the bare id under `pi` too. Without this
    // every gh-copilot-backed pi run fell through to `costSource='unpriced'`.
    add(id, projectCostBlock("pi", id, model.cost));
    // fx runs a bare OpenAI id on its `openai` custom connection.
    add(id, projectCostBlock("fx", id, model.cost));
  }

  // ---- Cursor (bare vendor ids through Cursor's hosted inference) --------
  // Cursor bills the vendor's API rates for the models it hosts and names
  // them by the vendor's own id (`gpt-5.4-nano`, `claude-sonnet-5-5`), so the
  // vendor sections project as-is. Cursor's own models have no models.dev row;
  // {@link CURSOR_FIRST_PARTY_PRICING} covers them in `buildPricingSeedRows`.
  for (const vendor of ["openai", "anthropic", "google", "xai"] as const) {
    for (const [id, model] of Object.entries(cache[vendor]?.models ?? {})) {
      if (!model?.cost) continue;
      add(id, projectCostBlock("cursor", id, model.cost, { anthropicBilled: false }));
    }
  }

  // ---- Grok CLI (bare xAI ids, billed at xAI's API rates via XAI_API_KEY) --
  for (const [id, model] of Object.entries(cache.xai?.models ?? {})) {
    if (!model?.cost) continue;
    add(id, projectCostBlock("grok", id, model.cost, { anthropicBilled: false }));
  }

  // ---- Mistral Vibe: models Mistral's pricing page does not list ---------
  // The rest are {@link VIBE_FIRST_PARTY_PRICING}, added in `buildPricingSeedRows`.
  for (const id of VIBE_MODELSDEV_MODELS) {
    const cost = cache.mistral?.models?.[id]?.cost;
    if (cost) add(id, projectCostBlock("vibe", id, cost, { anthropicBilled: false }));
  }

  // ---- Antigravity CLI (Google Gemini + Antigravity-hosted Claude models) --
  for (const vendor of ["google", "anthropic"] as const) {
    for (const [id, model] of Object.entries(cache[vendor]?.models ?? {})) {
      if (!model?.cost) continue;
      add(id, projectCostBlock("antigravity", id, model.cost, { anthropicBilled: false }));
    }
  }

  // ---- DeepSeek direct API (dsh with DEEPSEEK_API_KEY, bare ids) ---------
  const deepseek = cache.deepseek?.models ?? {};
  for (const [id, model] of Object.entries(deepseek)) {
    if (!model?.cost) continue;
    add(id, projectCostBlock("dsh", id, model.cost));
  }

  // ---- OpenRouter passthrough (covers gemini + every opencode-routed model)
  const openrouter = cache.openrouter?.models ?? {};
  for (const [id, model] of Object.entries(openrouter)) {
    if (!model?.cost) continue;
    // opencode routes whatever model the user picks; we project them all.
    add(id, projectCostBlock("opencode", id, model.cost));
    // pi-mono also routes via OpenRouter when only OPENROUTER_API_KEY is set
    // (see src/providers/pi-mono-adapter.ts). Without this projection, pi runs
    // against non-anthropic models (e.g. deepseek/deepseek-v4-flash) fall
    // through to costSource='unpriced' even though the model is in the
    // models.dev snapshot.
    add(
      id,
      projectCostBlock("pi", id, model.cost, {
        anthropicBilled: id.startsWith("anthropic/"),
      }),
    );
    // dsh routes `openrouter/<id>` models (all four tier defaults) through
    // OpenRouter, so it bills at the same rates.
    add(
      id,
      projectCostBlock("dsh", id, model.cost, {
        anthropicBilled: id.startsWith("anthropic/"),
      }),
    );
    // grok runs `openrouter/<id>` models as OpenAI-compatible BYOK models.
    add(
      id,
      projectCostBlock("grok", id, model.cost, {
        anthropicBilled: id.startsWith("anthropic/"),
      }),
    );
    // fx runs `openrouter/<id>` on its OpenRouter custom connection.
    add(
      id,
      projectCostBlock("fx", id, model.cost, {
        anthropicBilled: id.startsWith("anthropic/"),
      }),
    );
    // Gemini specifically: also project under the 'gemini' provider so
    // internal-ai callers that tag with provider='gemini' find a hit.
    if (id.startsWith("google/")) {
      const geminiKey = id.replace(/^google\//, "");
      add(geminiKey, projectCostBlock("gemini", geminiKey, model.cost));
      // Also store under the full openrouter id so the same row resolves
      // whether the caller passes "google/..." or the stripped name.
      add(id, projectCostBlock("gemini", id, model.cost));
    }
  }

  // ---- fx on Vercel AI Gateway (`vercel/<vendor>/<id>`) -------------------
  // The prefix is stripped at lookup, so a gateway id lands on the same key as
  // its OpenRouter twin. OpenRouter's row wins where both list the model (one
  // source per key); the gateway section fills the ids OpenRouter lacks.
  for (const [id, model] of Object.entries(cache.vercel?.models ?? {})) {
    if (!model?.cost || openrouter[id]?.cost) continue;
    add(
      id,
      projectCostBlock("fx", id, model.cost, {
        anthropicBilled: id.startsWith("anthropic/"),
      }),
    );
  }

  // ---- OpenAI-compatible registry providers ($0 flat-rate subscriptions) --
  // pi and opencode run these as `<provider>/<id>`. The models.dev `nan`
  // section and the registry-synthesized `helmcode` section
  // (`withRegistryCatalogSections`) carry cost {0, 0}, so the sessions price
  // as `pricing-table` at $0 instead of `unpriced`. The provider prefix stays
  // in the key: `nan/qwen3.6` and `helmcode/qwen3.6` are separate rows.
  for (const provider of openAICompatibleProviderIds()) {
    for (const [id, model] of Object.entries(cache[provider]?.models ?? {})) {
      if (!model?.cost) continue;
      const key = `${provider}/${id}`;
      add(key, projectCostBlock("pi", key, model.cost));
      add(key, projectCostBlock("opencode", key, model.cost));
    }
  }

  return collapseNormalizedIds(sourced);
}

/** Build the exact provider rows inserted by the boot-time pricing seeder. */
export function buildPricingSeedRows(cache: ModelsDevCache | null): PricingSeedRow[] {
  const modelsdevRows = cache ? buildModelsDevSeedRows(cache) : [];
  const cursorRows = [
    ...Object.entries(CURSOR_FIRST_PARTY_PRICING).flatMap(([model, cost]) =>
      projectCostBlock("cursor", model, cost, { anthropicBilled: false }),
    ),
    ...projectCostBlock("grok", "composer-2.5", GROK_BUILD_COMPOSER_PRICING, {
      anthropicBilled: false,
    }),
  ];
  const manualRows = MANUAL_PRICING_OVERRIDES.map((override) => ({
    provider: override.provider,
    model: override.model,
    tokenClass: override.tokenClass,
    pricePerMillionUsd: override.pricePerMillionUsd,
  }));
  const vibeRows = Object.entries(VIBE_FIRST_PARTY_PRICING).flatMap(([model, cost]) =>
    projectCostBlock("vibe", model, cost, { anthropicBilled: false }),
  );
  return [...modelsdevRows, ...cursorRows, ...vibeRows, ...manualRows];
}

/**
 * Phase 2 entrypoint. Idempotent — safe to call on every boot. Logs a one-line
 * summary so operators can tell whether the boot picked up new rates.
 */
export async function seedPricingFromModelsDev(opts?: { quiet?: boolean }): Promise<{
  inserted: number;
  modelsdevFound: boolean;
}> {
  const cache = loadModelsDevCache();
  const allRows = buildPricingSeedRows(cache);

  // One write transaction (BEGIN IMMEDIATE) around every insert, as before.
  const storage = getStorage();
  const inserted = await storage.transaction(async () => {
    let count = 0;
    for (const row of allRows) {
      const added = await storage.repos.sessions.insertPricingSeedRow(
        row.provider,
        row.model,
        row.tokenClass,
        row.pricePerMillionUsd,
      );
      if (added) count += 1;
    }
    return count;
  });

  if (!opts?.quiet) {
    console.log(
      `[pricing] seed: ${inserted} new row(s); ${allRows.length} candidate(s); modelsdev=${
        cache ? "loaded" : "missing"
      }`,
    );
  }
  return { inserted, modelsdevFound: !!cache };
}

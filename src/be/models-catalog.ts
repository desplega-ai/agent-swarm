import { openAICompatibleProviderIds, registryCatalogSections } from "@desplega/model-catalog";
import { loadModelsDevCache, type ModelsDevCache, type ModelsDevModel } from "./modelsdev-cache";

/**
 * Live model catalog for the UI model picker.
 *
 * The pricing-refresh loop (`src/be/pricing-refresh.ts`) already fetches the
 * full models.dev payload at boot and every 12h. This module keeps a slim
 * in-memory projection of that payload — only the providers the local
 * harnesses and known ACP targets can reach, and only the fields the picker reads — and
 * serves it through `GET /api/models-catalog` (`src/http/models-catalog.ts`).
 *
 * Until the first successful fetch (or if models.dev is unreachable), the
 * vendored `src/be/modelsdev-cache.json` snapshot is slimmed and served
 * instead, so the endpoint is never empty. The UI additionally bundles the
 * same snapshot as its own fallback while the request is in flight.
 */

/**
 * Mirrors the provider groups used by the direct harness and ACP model
 * pickers, plus every OpenAI-compatible registry provider
 * (`@desplega/model-catalog`).
 */
export const CATALOG_PROVIDER_IDS = [
  "openrouter",
  "anthropic",
  "openai",
  "amazon-bedrock",
  "opencode",
  // OpenCode Go is opencode's first-party subscription provider, a sibling of
  // its Zen section (`opencode`). models.dev lists it, so projecting it gives
  // `opencode-go/<model>` ids their context window and reasoning facts.
  "opencode-go",
  ...openAICompatibleProviderIds(),
] as const;

export type CatalogProviderId = (typeof CATALOG_PROVIDER_IDS)[number];

/**
 * Limited-availability models that are intentionally vendored even when
 * models.dev does not list them yet, as "provider/model-id". Shared with
 * `scripts/refresh-modelsdev-pricing.ts` (which pins them into the snapshot)
 * — the live catalog re-merges them from the snapshot so they never drop out
 * of the picker between models.dev listing gaps.
 */
export const PINNED_MODELSDEV_ENTRIES = [
  // Official launch metadata; retain until models.dev catches up. Verified 2026-09-22.
  "anthropic/claude-opus-5-5",
  // Official launch metadata; retain until models.dev catches up. Verified 2026-09-28.
  "anthropic/claude-sonnet-5-5",
  "anthropic/claude-mythos-5",
  "anthropic/claude-sonnet-5",
  "amazon-bedrock/anthropic.claude-sonnet-5",
  // models.dev delisted these codex generations in 2026-08, but they remain
  // selectable behind the API — dropping them from the snapshot broke
  // context-window lookups and reasoning-effort gating for pinned configs.
  "openai/gpt-5-codex",
  "openai/gpt-5.1-codex",
  "openai/gpt-5.1-codex-max",
  "openai/gpt-5.1-codex-mini",
  "openai/gpt-5.2-codex",
] as const;

export interface CatalogReasoningOption {
  type: string;
  values?: string[];
}

/** Field names deliberately match raw models.dev (`reasoning_options`, not camelCase) so the UI can treat live and bundled-snapshot data identically. */
export interface CatalogModel {
  id: string;
  name?: string;
  cost?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
  limit?: { context?: number; input?: number; output?: number };
  /** models.dev `release_date` (ISO date). Drives newest-first ordering in harness lists. */
  release_date?: string;
  /** models.dev `status` (e.g. "deprecated"). Deprecated models drop out of harness lists. */
  status?: string;
  reasoning?: boolean;
  reasoning_options?: CatalogReasoningOption[];
}

export interface CatalogProvider {
  id: string;
  name?: string;
  models: Record<string, CatalogModel>;
}

export type ModelsCatalog = Partial<Record<CatalogProviderId, CatalogProvider>>;

export interface ModelsCatalogResult {
  source: "live" | "snapshot";
  /** Epoch ms of the last successful models.dev fetch; null for snapshot data. */
  updatedAt: number | null;
  providers: ModelsCatalog;
}

function slimModel(modelKey: string, model: ModelsDevModel): CatalogModel {
  const reasoningOptions = Array.isArray(model.reasoning_options)
    ? model.reasoning_options
        .filter((o) => typeof o.type === "string")
        .map((o) => ({
          type: o.type as string,
          ...(Array.isArray(o.values) ? { values: o.values } : {}),
        }))
    : [];
  return {
    id: model.id ?? modelKey,
    ...(model.name !== undefined ? { name: model.name } : {}),
    ...(model.cost !== undefined
      ? {
          cost: {
            input: model.cost.input,
            output: model.cost.output,
            ...(model.cost.cache_read !== undefined ? { cache_read: model.cost.cache_read } : {}),
            ...(model.cost.cache_write !== undefined
              ? { cache_write: model.cost.cache_write }
              : {}),
          },
        }
      : {}),
    ...(model.limit
      ? {
          limit: {
            context: model.limit.context,
            input: model.limit.input,
            output: model.limit.output,
          },
        }
      : {}),
    ...(typeof model.release_date === "string" ? { release_date: model.release_date } : {}),
    ...(typeof model.status === "string" ? { status: model.status } : {}),
    ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
    ...(reasoningOptions.length > 0 ? { reasoning_options: reasoningOptions } : {}),
  };
}

/** Slim a full models.dev payload down to the picker-reachable providers/fields. */
export function buildModelsCatalog(cache: ModelsDevCache): ModelsCatalog {
  const catalog: ModelsCatalog = {};
  for (const providerId of CATALOG_PROVIDER_IDS) {
    const provider = cache[providerId];
    if (!provider?.models) continue;
    const models: Record<string, CatalogModel> = {};
    for (const [modelKey, model] of Object.entries(provider.models)) {
      models[modelKey] = slimModel(modelKey, model);
    }
    catalog[providerId] = {
      id: provider.id ?? providerId,
      ...(provider.name !== undefined ? { name: provider.name } : {}),
      models,
    };
  }
  return catalog;
}

let liveCatalog: ModelsCatalog | null = null;
let liveUpdatedAt: number | null = null;
/** Memoized slim of the vendored snapshot; `null` = load attempted and failed. */
let snapshotCatalog: ModelsCatalog | null | undefined;

function bundledSnapshotCatalog(): ModelsCatalog {
  if (snapshotCatalog === undefined) {
    const raw = loadModelsDevCache();
    snapshotCatalog = raw ? buildModelsCatalog(raw) : null;
  }
  return snapshotCatalog ?? {};
}

function mergePinnedEntries(catalog: ModelsCatalog): void {
  const snapshot = bundledSnapshotCatalog();
  for (const entryPath of PINNED_MODELSDEV_ENTRIES) {
    const slashIndex = entryPath.indexOf("/");
    const providerId = entryPath.slice(0, slashIndex) as CatalogProviderId;
    const modelId = entryPath.slice(slashIndex + 1);
    if (catalog[providerId]?.models[modelId]) continue;
    const pinned = snapshot[providerId]?.models[modelId];
    if (!pinned) continue;
    catalog[providerId] ??= { id: providerId, models: {} };
    catalog[providerId].models[modelId] = pinned;
  }
}

/**
 * Registry-synthesized sections (`catalog: "registry"` entries such as
 * `helmcode`) are never on models.dev, so the live catalog built from it
 * lacks them. Fill them from the bundled snapshot, which carries them
 * (`loadModelsDevCache`); models already present (an overlay row) win.
 */
function mergeRegistrySections(catalog: ModelsCatalog): void {
  const snapshot = bundledSnapshotCatalog();
  for (const providerId of Object.keys(registryCatalogSections()) as CatalogProviderId[]) {
    const section = snapshot[providerId];
    if (!section) continue;
    catalog[providerId] ??= { ...section, models: {} };
    for (const [modelId, model] of Object.entries(section.models)) {
      catalog[providerId].models[modelId] ??= model;
    }
  }
}

/**
 * Install a freshly built live catalog (already merged with the persistent
 * table + overlay by `src/be/model-catalog-store.ts`). Pinned snapshot entries
 * are re-merged so they never drop out of the picker.
 */
export function setLiveModelsCatalog(catalog: ModelsCatalog, updatedAt: number | null): void {
  mergePinnedEntries(catalog);
  mergeRegistrySections(catalog);
  liveCatalog = catalog;
  liveUpdatedAt = updatedAt;
}

/**
 * Legacy in-memory update from a raw models.dev payload. The refresh path now
 * persists to `model_catalog` and reloads via `reloadModelsCatalog()`; this
 * stays for callers/tests that only have a payload in hand.
 */
export function updateLiveModelsCatalog(cache: ModelsDevCache, now = Date.now()): void {
  setLiveModelsCatalog(buildModelsCatalog(cache), now);
}

/** Drop the in-memory catalog so the next async read rebuilds it from the DB. */
export function invalidateModelsCatalog(): void {
  liveCatalog = null;
  liveUpdatedAt = null;
  snapshotOverride = null;
}

export function isModelsCatalogLoaded(): boolean {
  return liveCatalog !== null;
}

/** Deep copy of the slimmed vendored snapshot (safe to mutate). */
export function snapshotModelsCatalog(): ModelsCatalog {
  return structuredClone(bundledSnapshotCatalog());
}

/** Snapshot with overlay rows layered on; served while the table is empty. */
let snapshotOverride: ModelsCatalog | null = null;
export function setSnapshotOverlayCatalog(catalog: ModelsCatalog | null): void {
  snapshotOverride = catalog;
}

export function getModelsCatalog(): ModelsCatalogResult {
  if (liveCatalog) {
    return { source: "live", updatedAt: liveUpdatedAt, providers: liveCatalog };
  }
  return {
    source: "snapshot",
    updatedAt: null,
    providers: snapshotOverride ?? bundledSnapshotCatalog(),
  };
}

export function resetModelsCatalogForTests(): void {
  liveCatalog = null;
  liveUpdatedAt = null;
  snapshotOverride = null;
}

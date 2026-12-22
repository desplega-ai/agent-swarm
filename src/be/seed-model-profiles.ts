/**
 * Boot seed for the shipped model profiles: one `<harness>-<tier>` profile per
 * harness and tier, a 1:1 copy of `DEFAULT_MODEL_TIER_MAP` (runbooks/model-tiers.md
 * § Model profiles). A global `MODEL_TIER_<HARNESS>_<TIER>` row, when one exists,
 * overrides the seed's model at seeding time. Seeds use the harness default
 * route, no effort and no fallbacks.
 *
 * Idempotent: an existing name is never re-inserted. A name a model group
 * already took is skipped. Harnesses with no portable tier mapping (acp) get
 * no seeds.
 *
 * Upgrade: a row the seed wrote and nobody changed follows the tier map when it
 * moves. Such a row still holds a model this tier once shipped
 * (`RETIRED_TIER_SEEDS`) and every other column is the seed's own (no effort,
 * no fallbacks, no credential allowlist, custom models allowed, the seed
 * description). Anything else is an operator's edit and stays as it is. A
 * global `MODEL_TIER_<HARNESS>_<TIER>` row is the target when set, so it also
 * pins a tier on an existing deployment.
 */

import type { ModelProfileRow } from "@desplega/storage";
import {
  DEFAULT_MODEL_TIER_MAP,
  MODEL_TIERS,
  type ModelProfile,
  type ModelProfileSeedDefaults,
  type ModelProfileSeedState,
  type ModelTier,
  ModelTierSchema,
  type ProviderName,
  ProviderNameSchema,
} from "../types";
import {
  createModelProfile,
  isModelNameTakenError,
  storedModelProfileRow,
} from "./db/model-profiles";
import { tierConfigKey } from "./model-tier-keys";
import { getStorage } from "./storage";

const RETIRED_FLASH = [
  "openrouter/deepseek/deepseek-v4.1-flash",
  "openrouter/deepseek/deepseek-v4.1-flash-1017",
];

/**
 * Every model a `<harness>-<tier>` seed shipped before the current tier map,
 * from the git history of `DEFAULT_MODEL_TIER_MAP` since the seed landed. When
 * you move a tier in the map, append the value it leaves here, or existing
 * deployments keep the old model. The test that pins the map says so.
 */
export const RETIRED_TIER_SEEDS: Partial<
  Record<ProviderName, Partial<Record<ModelTier, readonly string[]>>>
> = {
  "claude-managed": {
    smol: ["claude-haiku-4-5"],
    regular: ["claude-sonnet-5", "claude-sonnet-5-5"],
    smart: ["claude-opus-4-8", "claude-opus-5-5"],
    ultra: ["claude-fable-5", "claude-fable-5-1"],
  },
  codex: {
    smol: ["gpt-5.6-luna"],
    regular: ["gpt-5.6-terra"],
    smart: ["gpt-5.6-sol", "gpt-6.1-sol"],
    ultra: ["gpt-5.6-sol", "gpt-6-astra", "gpt-6.2-astra"],
  },
  ...Object.fromEntries(
    (["pi", "opencode", "dsh", "fx"] as const).map((harness) => [
      harness,
      {
        smol: RETIRED_FLASH,
        regular: RETIRED_FLASH,
        smart: ["openrouter/deepseek/deepseek-v4-pro-0813"],
        ultra: ["openrouter/anthropic/claude-opus-5.5"],
      },
    ]),
  ),
  cursor: {
    smol: ["gpt-5.4-mini"],
    regular: ["claude-sonnet-5-5"],
    smart: ["claude-opus-5-5"],
    ultra: ["claude-fable-5-1"],
  },
  grok: { smol: ["grok-build-0.1"] },
};

function seedDescription(harness: ProviderName, tier: ModelTier): string {
  return `The ${tier} tier on ${harness}, seeded from the tier map.`;
}

/** Global `MODEL_TIER_*` values by key, read once per call site. */
async function globalTierModels(): Promise<Map<string, string>> {
  const rows = await getStorage().repos.config.listConfigs({ scope: "global" });
  const models = new Map<string, string>();
  for (const row of rows) {
    if (row.scopeId === null && !row.isSecret && !models.has(row.key)) {
      models.set(row.key, row.value.trim());
    }
  }
  return models;
}

/**
 * The columns a `<harness>-<tier>` seed writes: the global tier row's model,
 * else the map's, and nothing else set. Undefined when the harness has no
 * model for the tier.
 */
export function tierSeedDefaults(
  harness: ProviderName,
  tier: ModelTier,
  tierModels: Map<string, string>,
): ModelProfileSeedDefaults | undefined {
  const fallback = DEFAULT_MODEL_TIER_MAP[harness]?.[tier];
  if (!fallback) return undefined;
  return {
    model: tierModels.get(tierConfigKey(harness, tier)) || fallback,
    effort: null,
    // Tier values are free-form today (a `latest:` alias, a gateway id); keep that.
    allowCustomModel: true,
    description: seedDescription(harness, tier),
    fallbacks: [],
    credentials: null,
  };
}

/**
 * Whether a tier seed still holds `defaults`: `refresh-pending` when only its
 * model differs and that model is one the tier once shipped (the next boot
 * moves it), `edited` for anything else. The boot refresh moves exactly the
 * `refresh-pending` rows, so the dashboard badge and the refresh agree.
 *
 * Reads the stored columns, not the parsed profile: parsing turns a malformed
 * effort or fallback list into none, and such a row is not an untouched seed.
 */
export function profileSeedState(
  row: Pick<
    ModelProfileRow,
    "model" | "effort" | "fallbacks" | "credentialAllowlist" | "allowCustomModel" | "description"
  >,
  defaults: ModelProfileSeedDefaults,
  retired: readonly string[],
): ModelProfileSeedState {
  const restIsSeed =
    row.effort === null &&
    (row.fallbacks ?? "[]") === "[]" &&
    row.credentialAllowlist === null &&
    row.allowCustomModel === 1 &&
    row.description === defaults.description;
  if (!restIsSeed) return "edited";
  if (row.model === defaults.model) return "default";
  return retired.includes(row.model) ? "refresh-pending" : "edited";
}

/** `profiles` with `seed` set: tier seeds get their state and defaults. */
export async function withProfileSeeds(profiles: ModelProfile[]): Promise<ModelProfile[]> {
  const tierModels = await globalTierModels();
  return profiles.map((profile) => {
    const tier = ModelTierSchema.safeParse(profile.seededFrom?.replace(/^tier:/, ""));
    if (!profile.seededFrom?.startsWith("tier:") || !tier.success) {
      return { ...profile, seed: profileSeedSource(profile) };
    }
    const defaults = tierSeedDefaults(profile.harness, tier.data, tierModels);
    const row = storedModelProfileRow(profile);
    const state =
      defaults && row
        ? profileSeedState(row, defaults, RETIRED_TIER_SEEDS[profile.harness]?.[tier.data] ?? [])
        : "edited";
    return { ...profile, seed: { source: "tier", tier: tier.data, state, defaults } };
  });
}

function profileSeedSource(profile: ModelProfile): ModelProfile["seed"] {
  return profile.seededFrom === "agent-config" ? { source: "agent-config" } : null;
}

export async function seedModelProfiles(): Promise<number> {
  let inserted = 0;
  const tierModels = await globalTierModels();
  for (const harness of ProviderNameSchema.options) {
    for (const tier of MODEL_TIERS) {
      const defaults = tierSeedDefaults(harness, tier, tierModels);
      if (!defaults) continue;
      const name = `${harness}-${tier}`;
      try {
        const created = await createModelProfile({
          name,
          harness,
          ...defaults,
          seededFrom: `tier:${tier}`,
        });
        if (created) inserted++;
      } catch (error) {
        // A model group already has the name (one name space): skip this seed only.
        if (!isModelNameTakenError(error)) throw error;
        console.warn(`[startup] Model profile "${name}" not seeded: a model group has this name`);
      }
    }
  }
  return inserted;
}

/**
 * Move each untouched `<harness>-<tier>` seed to the model the seed would write
 * today (see the file header). Returns the number of rows moved. The write is
 * conditional on the `lastUpdatedAt` it read, so an edit that lands meanwhile wins.
 */
export async function reconcileSeededModelProfiles(): Promise<number> {
  let moved = 0;
  const tierModels = await globalTierModels();
  for (const harness of ProviderNameSchema.options) {
    for (const tier of MODEL_TIERS) {
      const retired = RETIRED_TIER_SEEDS[harness]?.[tier];
      if (!retired?.length) continue;
      const defaults = tierSeedDefaults(harness, tier, tierModels);
      if (!defaults) continue;
      const target = defaults.model;
      const row = await getStorage().repos.models.findProfileByName(`${harness}-${tier}`);
      if (
        row === null ||
        row.harness !== harness ||
        row.seededFrom !== `tier:${tier}` ||
        profileSeedState(row, defaults, retired) !== "refresh-pending"
      ) {
        continue;
      }
      const updated = await getStorage().repos.models.updateProfile(
        row.name,
        { model: target },
        { actor: null, now: new Date().toISOString(), ifLastUpdatedAt: row.lastUpdatedAt },
      );
      if (updated) {
        moved++;
        console.log(`[startup] Model profile "${row.name}": ${row.model} -> ${target} (tier map)`);
      }
    }
  }
  return moved;
}

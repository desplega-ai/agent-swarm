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
import {
  DEFAULT_MODEL_TIER_MAP,
  MODEL_TIERS,
  type ModelTier,
  type ProviderName,
  ProviderNameSchema,
} from "../types";
import { createModelProfile, isModelNameTakenError } from "./db/model-profiles";
import { tierConfigKey } from "./model-tier-keys";
import { getStorage } from "./storage";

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
    regular: ["claude-sonnet-5"],
    smart: ["claude-opus-4-8"],
    ultra: ["claude-fable-5", "claude-fable-5-1"],
  },
  codex: {
    smol: ["gpt-5.6-luna"],
    regular: ["gpt-5.6-terra"],
    smart: ["gpt-5.6-sol", "gpt-6.1-sol"],
    ultra: ["gpt-5.6-sol", "gpt-6-astra"],
  },
  ...Object.fromEntries(
    (["pi", "opencode", "dsh", "fx"] as const).map((harness) => [
      harness,
      {
        smol: ["openrouter/deepseek/deepseek-v4.1-flash"],
        regular: ["openrouter/deepseek/deepseek-v4.1-flash"],
        smart: ["openrouter/deepseek/deepseek-v4-pro-0813"],
      },
    ]),
  ),
  cursor: { smol: ["gpt-5.4-mini"] },
};

function seedDescription(harness: ProviderName, tier: ModelTier): string {
  return `The ${tier} tier on ${harness}, seeded from the tier map.`;
}

/** The model a `<harness>-<tier>` seed writes: the global tier row, else the map. */
async function seedModel(harness: ProviderName, tier: ModelTier): Promise<string | undefined> {
  const fallback = DEFAULT_MODEL_TIER_MAP[harness]?.[tier];
  if (!fallback) return undefined;
  const rows = await getStorage().repos.config.listConfigs({
    scope: "global",
    key: tierConfigKey(harness, tier),
  });
  const configured = rows.find((row) => row.scopeId === null && !row.isSecret);
  return configured?.value.trim() || fallback;
}

export async function seedModelProfiles(): Promise<number> {
  let inserted = 0;
  for (const harness of ProviderNameSchema.options) {
    for (const tier of MODEL_TIERS) {
      const model = await seedModel(harness, tier);
      if (!model) continue;
      const name = `${harness}-${tier}`;
      try {
        const created = await createModelProfile({
          name,
          harness,
          model,
          effort: null,
          // Tier values are free-form today (a `latest:` alias, a gateway id); keep that.
          allowCustomModel: true,
          description: seedDescription(harness, tier),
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
  for (const harness of ProviderNameSchema.options) {
    for (const tier of MODEL_TIERS) {
      const retired = RETIRED_TIER_SEEDS[harness]?.[tier];
      if (!retired?.length) continue;
      const target = await seedModel(harness, tier);
      if (!target) continue;
      const row = await getStorage().repos.models.findProfileByName(`${harness}-${tier}`);
      const untouched =
        row !== null &&
        row.harness === harness &&
        row.seededFrom === `tier:${tier}` &&
        row.model !== target &&
        retired.includes(row.model) &&
        row.effort === null &&
        (row.fallbacks ?? "[]") === "[]" &&
        row.credentialAllowlist === null &&
        row.allowCustomModel === 1 &&
        row.description === seedDescription(harness, tier);
      if (!untouched) continue;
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

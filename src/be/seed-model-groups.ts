/**
 * Boot seed for the four tier groups (`smol`, `regular`, `smart`, `ultra`),
 * runbooks/model-tiers.md § Model groups. Each lists the shipped
 * `<harness>-<tier>` profiles, one per harness, so on any harness the only
 * member is today's tier profile: seeding changes no task's model.
 *
 * Insert-if-missing, like `seed-model-profiles.ts`: an existing group is never
 * touched, so an edited order or description survives every boot. A tier name
 * already taken by a profile is skipped (groups and profiles share one name
 * space). Run after `seedModelProfiles`.
 */
import {
  DEFAULT_MODEL_TIER_MAP,
  MODEL_TIERS,
  type ModelGroup,
  type ModelTier,
  ModelTierSchema,
  type ProviderName,
  ProviderNameSchema,
} from "../types";
import { createModelGroup } from "./db/model-groups";
import { getStorage } from "./storage";

/** Member order of a seeded group; harnesses not listed follow in schema order. */
const SEED_HARNESS_ORDER: ProviderName[] = [
  "claude",
  "claude-managed",
  "codex",
  "cursor",
  "grok",
  "amp",
  "pi",
  "opencode",
  "dsh",
  "fx",
  "antigravity",
  "devin",
];

const TIER_DESCRIPTIONS: Record<ModelTier, string> = {
  smol: "Cheap",
  regular: "The regular tier",
  smart: "The smart tier",
  ultra: "The ultra tier",
};

function seedHarnessOrder(): ProviderName[] {
  return [
    ...SEED_HARNESS_ORDER,
    ...ProviderNameSchema.options.filter((h) => !SEED_HARNESS_ORDER.includes(h)),
  ];
}

/** Every `<harness>-<tier>` name a tier group could list, in seed order. */
function tierGroupCandidates(tier: ModelTier): string[] {
  return seedHarnessOrder()
    .filter((harness) => DEFAULT_MODEL_TIER_MAP[harness]?.[tier])
    .map((harness) => `${harness}-${tier}`);
}

/** What the boot seed writes for `tier` today, given the profile names that exist. */
export function tierGroupDefaults(
  tier: ModelTier,
  existingProfileNames: ReadonlySet<string>,
): { description: string; members: string[] } {
  return {
    description: TIER_DESCRIPTIONS[tier],
    members: tierGroupCandidates(tier).filter((name) => existingProfileNames.has(name)),
  };
}

/** `groups` with `seed` set: tier seeds get their state and defaults. */
export async function withGroupSeeds(groups: ModelGroup[]): Promise<ModelGroup[]> {
  const existing = new Set(
    await getStorage().repos.models.listExistingProfileNames(
      MODEL_TIERS.flatMap(tierGroupCandidates),
    ),
  );
  return groups.map((group) => {
    const tier = ModelTierSchema.safeParse(group.seededFrom?.replace(/^tier:/, ""));
    if (!group.seededFrom?.startsWith("tier:") || !tier.success) return { ...group, seed: null };
    const defaults = tierGroupDefaults(tier.data, existing);
    const same =
      group.description === defaults.description &&
      group.members.join("\n") === defaults.members.join("\n");
    return {
      ...group,
      seed: { source: "tier", tier: tier.data, state: same ? "default" : "edited", defaults },
    };
  });
}

export async function seedModelGroups(): Promise<number> {
  let inserted = 0;
  for (const tier of MODEL_TIERS) {
    const existing = await getStorage().repos.models.findGroupByName(tier);
    if (existing) continue;
    const wanted = tierGroupCandidates(tier);
    if (wanted.length === 0) continue;
    const present = new Set(await getStorage().repos.models.listExistingProfileNames(wanted));
    const { description, members } = tierGroupDefaults(tier, present);
    if (members.length === 0) continue;
    const result = await createModelGroup({
      name: tier,
      description,
      seededFrom: `tier:${tier}`,
      members,
    });
    if (result.ok) {
      inserted++;
    } else if (result.reason === "name-taken") {
      console.warn(`[startup] Model group "${tier}" not seeded: ${result.error}`);
    }
  }
  return inserted;
}

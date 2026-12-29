import type { ModelProfile, SwarmModelGroup } from "@/api/types";

export type SeedBadgeTone = "success" | "info" | "warning" | "neutral";

export interface SeedBadge {
  label: string;
  tone: SeedBadgeTone;
  /** One sentence for the tooltip. */
  hint: string;
}

/**
 * The badge for a profile's `seed`. Null for a custom profile (and on an API
 * without the field). `Edited` means the next boot leaves the row alone.
 */
export function profileSeedBadge(profile: Pick<ModelProfile, "seed">): SeedBadge | null {
  const seed = profile.seed;
  if (!seed) return null;
  if (seed.source === "agent-config") {
    return {
      label: "Migrated",
      tone: "neutral",
      hint: "Made from an agent's model override when profiles shipped.",
    };
  }
  if (seed.state === "default") {
    return { label: "Default", tone: "success", hint: "Holds the default model of its tier." };
  }
  if (seed.state === "refresh-pending") {
    return {
      label: "Default, refresh pending",
      tone: "info",
      hint: "Holds a retired default model. The next server start moves it to the current one.",
    };
  }
  return {
    label: "Edited",
    tone: "warning",
    hint: "Changed from the tier default. A server start does not change it.",
  };
}

/** The badge for a group's `seed`. Null for a custom group. */
export function groupSeedBadge(group: Pick<SwarmModelGroup, "seed">): SeedBadge | null {
  const seed = group.seed;
  if (!seed) return null;
  if (seed.state === "default") {
    return { label: "Default", tone: "success", hint: "Holds the default members of its tier." };
  }
  return {
    label: "Differs from default",
    tone: "warning",
    hint: "Its description or members differ from the default.",
  };
}

/** A tier seed that no longer holds its default can be reset with `seed.defaults`. */
export function canResetProfileSeed(profile: Pick<ModelProfile, "seed">): boolean {
  const seed = profile.seed;
  return seed?.source === "tier" && seed.state !== "default" && Boolean(seed.defaults);
}

/** A `tier:` seed comes back at the next boot, so the API refuses to delete it. */
export function isTierSeed(row: { seededFrom: string | null }): boolean {
  return row.seededFrom?.startsWith("tier:") ?? false;
}

/** A tier group whose members or description differ from the seed can be reset. */
export function canResetGroupSeed(group: Pick<SwarmModelGroup, "seed">): boolean {
  return group.seed?.state === "edited" && Boolean(group.seed.defaults);
}

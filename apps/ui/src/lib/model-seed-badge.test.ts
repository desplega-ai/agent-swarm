import { describe, expect, test } from "bun:test";
import type { ModelProfileSeedDefaults } from "../api/types";
import {
  canResetGroupSeed,
  canResetProfileSeed,
  groupSeedBadge,
  isTierSeed,
  profileSeedBadge,
} from "./model-seed-badge";

const defaults: ModelProfileSeedDefaults = {
  model: "claude-opus-5-5",
  effort: null,
  allowCustomModel: true,
  description: "Smart tier on Claude",
  fallbacks: [],
  credentials: null,
};

describe("profileSeedBadge", () => {
  test("labels each seed state", () => {
    const label = (state: "default" | "refresh-pending" | "edited") =>
      profileSeedBadge({ seed: { source: "tier", tier: "smart", state, defaults } })?.label;
    expect(label("default")).toBe("Default");
    expect(label("refresh-pending")).toBe("Default, refresh pending");
    expect(label("edited")).toBe("Edited");
  });

  test("an agent-config row reads Migrated, a custom row has no badge", () => {
    expect(profileSeedBadge({ seed: { source: "agent-config" } })?.label).toBe("Migrated");
    expect(profileSeedBadge({ seed: null })).toBeNull();
    // An API without the field.
    expect(profileSeedBadge({})).toBeNull();
  });
});

describe("groupSeedBadge", () => {
  test("a changed seed group differs from default; a custom group has none", () => {
    const seed = (state: "default" | "edited") => ({
      seed: {
        source: "tier" as const,
        tier: "smart" as const,
        state,
        defaults: { description: "x", members: [] },
      },
    });
    expect(groupSeedBadge(seed("default"))?.label).toBe("Default");
    expect(groupSeedBadge(seed("edited"))?.label).toBe("Differs from default");
    expect(groupSeedBadge({ seed: null })).toBeNull();
  });

  test("only a seed group that differs from default resets", () => {
    const seed = (state: "default" | "edited") => ({
      seed: {
        source: "tier" as const,
        tier: "smart" as const,
        state,
        defaults: { description: "x", members: ["claude-smart"] },
      },
    });
    expect(canResetGroupSeed(seed("edited"))).toBe(true);
    expect(canResetGroupSeed(seed("default"))).toBe(false);
    expect(canResetGroupSeed({ seed: null })).toBe(false);
  });
});

describe("canResetProfileSeed", () => {
  test("only a tier seed off its default resets", () => {
    const tier = (state: "default" | "refresh-pending" | "edited") => ({
      seed: { source: "tier" as const, tier: "smart" as const, state, defaults },
    });
    expect(canResetProfileSeed(tier("edited"))).toBe(true);
    expect(canResetProfileSeed(tier("refresh-pending"))).toBe(true);
    expect(canResetProfileSeed(tier("default"))).toBe(false);
    expect(canResetProfileSeed({ seed: { source: "agent-config" } })).toBe(false);
    expect(canResetProfileSeed({ seed: null })).toBe(false);
  });
});

test("isTierSeed reads the seededFrom prefix", () => {
  expect(isTierSeed({ seededFrom: "tier:smart" })).toBe(true);
  expect(isTierSeed({ seededFrom: "agent-config" })).toBe(false);
  expect(isTierSeed({ seededFrom: null })).toBe(false);
});

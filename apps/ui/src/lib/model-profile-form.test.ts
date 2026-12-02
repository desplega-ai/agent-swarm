import { describe, expect, test } from "bun:test";
import type { ModelProfile } from "../api/types";
import {
  formFromProfile,
  PROFILE_HARNESSES,
  profileCreateBody,
  profileUpdateBody,
} from "./model-profile-form";

const seed: ModelProfile = {
  id: "p1",
  name: "claude-smart",
  harness: "claude",
  model: "claude-opus-5-5",
  effort: null,
  allowCustomModel: true,
  description: "Smart tier on Claude",
  seededFrom: "tier:smart",
  credentials: { ANTHROPIC_API_KEY: ["abcde"] },
  fallbacks: [],
  createdAt: "2026-11-29T00:00:00Z",
  lastUpdatedAt: "2026-11-29T00:00:00Z",
};

describe("profileUpdateBody", () => {
  test("an untouched form sends nothing", () => {
    expect(profileUpdateBody(seed, formFromProfile(seed))).toEqual({});
  });

  test("sends only the changed fields and never the credential allowlist", () => {
    const form = { ...formFromProfile(seed), effort: "high" as const, fallbacks: ["claude-ultra"] };
    expect(profileUpdateBody(seed, form)).toEqual({ effort: "high", fallbacks: ["claude-ultra"] });
  });

  test("a catalog model keeps a seed's custom-model flag; a custom model sets it", () => {
    const custom = { ...seed, allowCustomModel: false };
    expect(
      profileUpdateBody(seed, { ...formFromProfile(seed), model: "claude-sonnet-5-5" }),
    ).toEqual({ model: "claude-sonnet-5-5" });
    expect(
      profileUpdateBody(custom, {
        ...formFromProfile(custom),
        model: "gateway/new-model",
        customModel: true,
      }),
    ).toEqual({ model: "gateway/new-model", allowCustomModel: true });
  });

  test("Auto effort and a blank description clear to null", () => {
    const edited = { ...seed, effort: "high" as const };
    const form = { ...formFromProfile(edited), effort: "" as const, description: "  " };
    expect(profileUpdateBody(edited, form)).toEqual({ effort: null, description: null });
  });

  test("a stored empty or padded description the form left alone is not sent", () => {
    // A stray `description: null` would erase a concurrent description edit.
    for (const description of ["", "   ", "  Smart tier on Claude  "]) {
      const stored = { ...seed, description };
      const form = { ...formFromProfile(stored), effort: "high" as const };
      expect(profileUpdateBody(stored, form)).toEqual({ effort: "high" });
    }
  });

  test("clearing a stored description sends null", () => {
    const form = { ...formFromProfile(seed), description: "" };
    expect(profileUpdateBody(seed, form)).toEqual({ description: null });
  });
});

describe("profileCreateBody", () => {
  test("trims, maps Auto to null and omits empty optionals", () => {
    const form = {
      ...formFromProfile(null),
      name: " claude-test-x ",
      model: "claude-opus-5-5",
      effort: "low" as const,
    };
    expect(profileCreateBody(form)).toEqual({
      name: "claude-test-x",
      harness: "claude",
      model: "claude-opus-5-5",
      effort: "low",
      allowCustomModel: false,
    });
  });
});

test("ACP picks no model, so it cannot hold a profile", () => {
  expect(PROFILE_HARNESSES).not.toContain("acp");
  expect(PROFILE_HARNESSES).toContain("claude");
});

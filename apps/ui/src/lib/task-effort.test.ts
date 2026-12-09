import { describe, expect, test } from "bun:test";
import { tierRows } from "./model-tier-fixtures";
import { loadModelsSnapshot } from "./models-snapshot";
import { effortAllowed, taskEffortOptions } from "./task-effort";

// The UI loads the models.dev snapshot lazily; these assertions read it.
await loadModelsSnapshot();

const base = {
  harness: "claude",
  tier: "",
  tiers: tierRows(),
  agentModel: undefined,
  lastUsedModel: undefined,
  catalog: null,
} as const;

describe("taskEffortOptions", () => {
  test("a Model Tier decides the model: its tier model for the agent's harness", () => {
    // claude smart = opus: no off, has xhigh.
    expect(taskEffortOptions({ ...base, tier: "smart" })).toEqual({
      kind: "levels",
      levels: ["low", "medium", "high", "xhigh"],
      guessed: false,
    });
    // smol = haiku, now Haiku 5.5: effort levels like opus, no off.
    expect(taskEffortOptions({ ...base, tier: "smol" })).toEqual({
      kind: "levels",
      levels: ["low", "medium", "high", "xhigh"],
      guessed: false,
    });
    // codex takes max.
    const codex = taskEffortOptions({ ...base, harness: "codex", tier: "smart" });
    expect(codex.kind === "levels" && codex.levels).toContain("max");
  });

  test("with no tier, the agent's stored model decides", () => {
    const options = taskEffortOptions({ ...base, agentModel: "claude-haiku-4-5" });
    expect(options).toEqual({
      kind: "levels",
      levels: ["off", "low", "medium", "high"],
      guessed: false,
    });
    // ...then the model it last ran.
    const last = taskEffortOptions({ ...base, lastUsedModel: "claude-haiku-4-5" });
    expect(last.kind === "levels" && last.levels).toContain("off");
    // The stored model wins over the last run.
    const both = taskEffortOptions({
      ...base,
      agentModel: "claude-opus-5-5",
      lastUsedModel: "claude-haiku-4-5",
    });
    expect(both.kind === "levels" && both.levels).not.toContain("off");
  });
});

describe("effortAllowed", () => {
  test("keeps an offered level, drops any other", () => {
    const options = taskEffortOptions({ ...base, tier: "smol" });
    expect(effortAllowed(options, "xhigh")).toBe("xhigh");
    expect(effortAllowed(options, "off")).toBe("");
    expect(effortAllowed(options, "")).toBe("");
    expect(effortAllowed({ kind: "unsupported", reason: "x" }, "high")).toBe("");
  });
});

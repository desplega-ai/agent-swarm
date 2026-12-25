import { describe, expect, test } from "bun:test";
import type { SwarmConfig } from "../api/types";
import {
  effortAfterChange,
  effortLevelsFor,
  harnessSupportsModelSelection,
  type LiveModelsCatalog,
  modelGroupsForHarness,
  pickDefaultModelForHarness,
} from "./agent-runtime-models";
import { loadModelsSnapshot } from "./models-snapshot";

// The UI loads the models.dev snapshot lazily; these assertions read it.
await loadModelsSnapshot();

describe("Pi worker model picker", () => {
  test("shows only OpenRouter models reported by the selected worker", () => {
    const catalog: LiveModelsCatalog = {
      openrouter: {
        id: "openrouter",
        name: "OpenRouter",
        models: {
          "acme/available": { id: "acme/available", name: "Available" },
          "acme/missing": { id: "acme/missing", name: "Missing" },
        },
      },
    };
    const models = modelGroupsForHarness(
      "pi",
      undefined,
      { OPENROUTER_API_KEY: true },
      null,
      catalog,
      null,
      ["openrouter/acme/available"],
    ).find((group) => group.provider === "OpenRouter")?.models;
    expect(models?.map((model) => model.id)).toEqual(["openrouter/acme/available"]);
  });
});

describe("Grok picker credentials", () => {
  test.each([
    [{ XAI_API_KEY: true }, "grok-4.3", ["Grok", "xAI API"]],
    [{ GROK_BUILD_API_KEY: true }, "grok-4.7", ["Grok", "Grok subscription"]],
    [
      { GROK_BUILD_API_KEY: true, XAI_API_KEY: true },
      "grok-4.3",
      ["Grok", "Grok subscription", "xAI API"],
    ],
    [{}, "grok-4.3", []],
  ] as const)("presence %j defaults to %s", (presence, model, enabled) => {
    const groups = modelGroupsForHarness("grok", [], presence);
    expect(pickDefaultModelForHarness("grok", groups)).toBe(model);
    expect(groups.filter((g) => g.enabled).map((g) => g.provider)).toEqual([...enabled]);
    // A plan serves no 4.3, so the picker names the model that runs instead.
    const label = groups.flatMap((g) => g.models).find((m) => m.id === "grok-4.3")?.label;
    expect(label?.includes("runs as Grok 4.7")).toBe("GROK_BUILD_API_KEY" in presence);
  });
});

describe("Codex picker credentials", () => {
  test.each([
    [{ CODEX_GATEWAY_BASE_URL: true, CODEX_GATEWAY_API_KEY: true }, true],
    [{ CODEX_GATEWAY_BASE_URL: true }, false],
    [{ CODEX_GATEWAY_API_KEY: true }, false],
    [{ OPENAI_API_KEY: true }, true],
    [{ CODEX_OAUTH: true }, true],
    [{}, false],
  ] as const)("presence %j enables models: %s", (presence, expected) => {
    const [group] = modelGroupsForHarness("codex", [], presence);
    expect(group.enabled).toBe(expected);
    expect(group.models.some((model) => model.id === "gpt-5.6-sol")).toBe(true);
  });

  test("stored API keys and OAuth pool slots keep enabling models", () => {
    for (const key of ["OPENAI_API_KEY", "CODEX_OAUTH", "codex_oauth", "codex_oauth_0"]) {
      const configs = [{ key, value: "********" }] as SwarmConfig[];
      expect(modelGroupsForHarness("codex", configs, {})[0].enabled).toBe(true);
    }
  });
});

describe("Mistral Vibe picker", () => {
  test("lists Vibe's models, Preview ones labelled, enabled by a Mistral key", () => {
    expect(harnessSupportsModelSelection("vibe")).toBe(true);
    const [group] = modelGroupsForHarness("vibe", [], { MISTRAL_API_KEY: true });
    expect(group.enabled).toBe(true);
    expect(group.models[0]).toMatchObject({
      id: "mistral-large-4-0",
      label: "Mistral Large 4",
      requiredKey: "MISTRAL_API_KEY",
      reasoningLevels: ["low", "medium", "high"],
    });
    expect(group.models.find((m) => m.id === "mistral-5-0-flash")?.label).toBe(
      "Mistral 5 Flash (Preview)",
    );
    // The picker's rows and the effort control read the same levels.
    for (const model of group.models) {
      expect(effortLevelsFor("vibe", model.id)).toEqual([...(model.reasoningLevels ?? [])]);
    }
    expect(effortLevelsFor("vibe", "devstral-2")).toEqual([]);
    // Large 4 has medium, Medium 3.5 does not: the switch resets to Auto.
    expect(effortAfterChange("medium", "vibe", "mistral-medium-latest")).toBe("");
    expect(effortAfterChange("high", "vibe", "mistral-medium-latest")).toBe("high");
    expect(modelGroupsForHarness("vibe", [], {})[0].enabled).toBe(false);
  });
});

describe("Claude picker credentials", () => {
  test.each([
    [{ ANTHROPIC_BASE_URL: true, ANTHROPIC_AUTH_TOKEN: true }, true],
    [{ ANTHROPIC_BASE_URL: true }, false],
    [{ ANTHROPIC_AUTH_TOKEN: true }, false],
    [{ ANTHROPIC_API_KEY: true }, true],
    [{ CLAUDE_CODE_OAUTH_TOKEN: true }, true],
    [{}, false],
  ] as const)("presence %j enables models: %s", (presence, expected) => {
    const [group] = modelGroupsForHarness("claude", [], presence);
    expect(group.enabled).toBe(expected);
    expect(group.models.length).toBeGreaterThan(0);
  });

  test("stored gateway and direct keys enable models, single gateway key does not", () => {
    const both = [
      { key: "ANTHROPIC_BASE_URL", value: "https://gateway.example" },
      { key: "ANTHROPIC_AUTH_TOKEN", value: "********" },
    ] as SwarmConfig[];
    expect(modelGroupsForHarness("claude", both, {})[0].enabled).toBe(true);
    expect(modelGroupsForHarness("claude", [both[0]], {})[0].enabled).toBe(false);
    expect(modelGroupsForHarness("claude", [both[1]], {})[0].enabled).toBe(false);
    // Split across env presence and swarm config also unlocks.
    expect(
      modelGroupsForHarness("claude", [both[0]], { ANTHROPIC_AUTH_TOKEN: true })[0].enabled,
    ).toBe(true);
    for (const key of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) {
      const configs = [{ key, value: "********" }] as SwarmConfig[];
      expect(modelGroupsForHarness("claude", configs, {})[0].enabled).toBe(true);
    }
  });

  test("worker readiness unlocks Claude cloud routes (Foundry/Bedrock/Vertex) without direct keys", () => {
    expect(modelGroupsForHarness("claude", [], {}, null, null, null, null, true)[0].enabled).toBe(
      true,
    );
    expect(modelGroupsForHarness("claude", [], {}, null, null, null, null, false)[0].enabled).toBe(
      false,
    );
    // Never unlocks codex.
    expect(modelGroupsForHarness("codex", [], {}, null, null, null, null, true)[0].enabled).toBe(
      false,
    );
  });
});

describe("effortLevelsFor: what a harness and model accept", () => {
  test("Claude: an adaptive model has no off; a budget-token model gains it", () => {
    // Opus 5.5 lists effort levels; claude does not pass `max` through, so it drops it.
    expect(effortLevelsFor("claude", "claude-opus-5-5")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    // Haiku 4.5 has a thinking budget and no effort levels: off plus the shared subset.
    expect(effortLevelsFor("claude", "claude-haiku-4-5")).toEqual(["off", "low", "medium", "high"]);
  });

  test("Codex: a GPT-5.6 model takes max", () => {
    expect(effortLevelsFor("codex", "gpt-5.6-sol")).toEqual([
      "off",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  test("a custom or unlisted model takes no effort: the API rejects one", () => {
    expect(effortLevelsFor("claude", "my-custom-model")).toEqual([]);
    expect(effortLevelsFor("codex", "gpt-nope")).toEqual([]);
    expect(effortLevelsFor("pi", "openrouter/nope/nothing")).toEqual([]);
    expect(effortLevelsFor("pi", "nosuchprovider/x")).toEqual([]);
    expect(effortLevelsFor("claude", "")).toEqual([]);
    expect(effortLevelsFor("claude", null)).toEqual([]);
    // A prototype member is not a provider.
    expect(effortLevelsFor("pi", "constructor/toString")).toEqual([]);
  });
});

describe("effortAfterChange: switching harness or model", () => {
  test("keeps an effort the new pair takes, resets one it cannot to Auto", () => {
    expect(effortAfterChange("xhigh", "claude", "claude-opus-5-5")).toBe("xhigh");
    // Haiku 4.5 has no xhigh.
    expect(effortAfterChange("xhigh", "claude", "claude-haiku-4-5")).toBe("");
    // Codex takes max, Claude does not.
    expect(effortAfterChange("max", "codex", "gpt-5.6-sol")).toBe("max");
    expect(effortAfterChange("max", "claude", "claude-opus-5-5")).toBe("");
    // Off is a Haiku level, not an Opus 5.5 one.
    expect(effortAfterChange("off", "claude", "claude-haiku-4-5")).toBe("off");
    expect(effortAfterChange("off", "claude", "opus")).toBe("");
  });
});

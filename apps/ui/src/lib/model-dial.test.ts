import { describe, expect, test } from "bun:test";
import type { LiveModelsCatalog } from "./agent-runtime-models";
import {
  DIAL_LEVELS,
  DIAL_TIER,
  type DialContext,
  dialLevelOfAnyHarness,
  dialMatches,
  dialSetting,
} from "./model-dial";
import { tierRows } from "./model-tier-fixtures";
import { loadModelsSnapshot } from "./models-snapshot";

// The UI loads the models.dev snapshot lazily; these assertions read it.
await loadModelsSnapshot();

/** A live catalog holding only the given sections. */
function live(sections: Record<string, Record<string, object>>): LiveModelsCatalog {
  return Object.fromEntries(
    Object.entries(sections).map(([id, models]) => [
      id,
      {
        id,
        models: Object.fromEntries(
          Object.entries(models).map(([modelId, model]) => [modelId, { id: modelId, ...model }]),
        ),
      },
    ]),
  ) as unknown as LiveModelsCatalog;
}

const context = (overrides: Partial<DialContext> = {}): DialContext => ({
  openrouter: false,
  tiers: tierRows(),
  ...overrides,
});

describe("the dial reads the model tiers", () => {
  test("a level is the model of its tier: cheap regular, optimal smart, max ultra", () => {
    expect(DIAL_TIER).toEqual({ cheap: "regular", optimal: "smart", max: "ultra" });
    const tiers = tierRows({
      "codex:regular": "gpt-a",
      "codex:smart": "gpt-b",
      "codex:ultra": "gpt-c",
    });
    expect(DIAL_LEVELS.map((l) => dialSetting("codex", l, context({ tiers }))?.model)).toEqual([
      "gpt-a",
      "gpt-b",
      "gpt-c",
    ]);
  });

  test("it has no answer until the tiers load, and never guesses a model", () => {
    const loading = context({ tiers: null });
    for (const harness of ["claude", "codex", "pi", "opencode", "dsh"] as const) {
      for (const level of DIAL_LEVELS) expect(dialSetting(harness, level, loading)).toBeNull();
    }
    expect(dialMatches("codex", "gpt-5.6-sol", "high", loading)).toEqual([]);
    expect(dialLevelOfAnyHarness("gpt-5.6-sol", "high", loading)).toBeNull();
    // An empty list is loaded, with no rows: still nothing to write.
    expect(dialSetting("codex", "optimal", context({ tiers: [] }))).toBeNull();
  });
});

describe("Claude tier values are CLI shortnames", () => {
  const anthropic = live({
    anthropic: {
      "claude-opus-9-9": { name: "Claude Opus 9.9", release_date: "2030-01-01", reasoning: true },
      "claude-opus-5-5": { name: "Claude Opus 5.5", release_date: "2026-05-01", reasoning: true },
      "claude-sonnet-9-1": { name: "Claude Sonnet 9.1", release_date: "2029-06-01" },
      "claude-fable-9": { name: "Claude Fable 9", release_date: "2029-09-01" },
    },
  });

  test("a shortname maps to the newest catalog id of its family", () => {
    const ctx = context({ catalog: anthropic });
    expect(dialSetting("claude", "cheap", ctx)?.model).toBe("claude-sonnet-9-1");
    expect(dialSetting("claude", "optimal", ctx)?.model).toBe("claude-opus-9-9");
    expect(dialSetting("claude", "max", ctx)?.model).toBe("claude-fable-9");
  });
});

describe("pi on the ChatGPT subscription", () => {
  test("its levels are the codex tier models as openai-codex/<id>, at codex's effort", () => {
    const ctx = context({ chatgpt: true });
    expect(DIAL_LEVELS.map((l) => dialSetting("pi", l, ctx))).toEqual(
      DIAL_LEVELS.map((l) => {
        const codex = dialSetting("codex", l, ctx);
        return {
          harness: "pi",
          model: `openai-codex/${codex?.model}`,
          effort: codex?.effort,
          custom: false,
        };
      }),
    );
    // Off the subscription, pi keeps its own tiers; other harnesses never change.
    expect(dialSetting("pi", "optimal", context())?.model).toMatch(/^openrouter\//);
    expect(dialSetting("opencode", "optimal", ctx)).toEqual(
      dialSetting("opencode", "optimal", context()),
    );
    expect(dialMatches("pi", "openai-codex/gpt-6.2-sol", "high", ctx)).toEqual(["optimal"]);
  });
});

describe("effort", () => {
  test("the intent is clamped to what the model accepts", () => {
    // Levels low and high only (models.dev lists no medium): medium falls to low.
    const catalog = live({
      openrouter: {
        "acme/lo-hi": {
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["low", "high"] }],
        },
        "acme/no-effort": { reasoning: false },
      },
    });
    const tiers = tierRows({
      "pi:regular": "openrouter/acme/lo-hi",
      "pi:smart": "openrouter/acme/lo-hi",
      "pi:ultra": "openrouter/acme/no-effort",
    });
    const ctx = context({ catalog, tiers });
    expect(dialSetting("pi", "cheap", ctx)?.effort).toBe("low");
    expect(dialSetting("pi", "optimal", ctx)?.effort).toBe("low");
    expect(dialSetting("pi", "max", ctx)?.effort).toBeNull();
  });
});

describe("dsh", () => {
  test("without one it runs the newest DeepSeek model of the tier's family", () => {
    const catalog = live({
      deepseek: {
        "deepseek-v5-flash": { release_date: "2030-02-01" },
        "deepseek-v4-flash": { release_date: "2026-07-31" },
        "deepseek-v4-flash-vision-exp": { release_date: "2031-01-01" },
        "deepseek-v4-pro": { release_date: "2026-08-12" },
        "deepseek-v3-pro": { release_date: "2025-01-01", status: "deprecated" },
        "deepseek-v9-pro": { release_date: "2035-01-01", status: "deprecated" },
      },
    });
    // The shipped smart tier is not a DeepSeek model; retune it to keep the pro family covered.
    const tiers = tierRows({ "dsh:smart": "openrouter/deepseek/deepseek-v4-pro-0813" });
    const ctx = context({ catalog, tiers });
    // flash: the newest id ending in -flash (not the -exp variant).
    expect(dialSetting("dsh", "cheap", ctx)?.model).toBe("deepseek-v5-flash");
    // pro: `deepseek-v4-pro-0813` names the pro family; a deprecated model is skipped.
    expect(dialSetting("dsh", "optimal", ctx)?.model).toBe("deepseek-v4-pro");
    // Max defaults to a Claude route (not a DeepSeek model): it takes Optimal's model.
    expect(dialSetting("dsh", "max", ctx)?.model).toBe("deepseek-v4-pro");
    expect(dialSetting("dsh", "max", ctx)?.custom).toBe(true);
  });
});

import { describe, expect, test } from "bun:test";
import {
  type HarnessCatalogModel,
  harnessCatalogSection,
  harnessModelIds,
  modelFamilyKey,
  withRegistryCatalogSections,
} from "@desplega/model-catalog";
import { DEFAULT_MODEL_TIER_MAP } from "../../../../src/types";
import {
  findKnownModel,
  type LiveModelsCatalog,
  modelGroupsForHarness,
  modelGroupsForSchedule,
  pickDefaultModelForHarness,
} from "./agent-runtime-models";
import { DIAL_LEVELS, type DialHarness, dialPrice, dialSetting } from "./model-dial";
import { tierRows } from "./model-tier-fixtures";
import { loadModelsSnapshot } from "./models-snapshot";
import modelsCache from "./modelsdev-cache.json";

// The UI loads the models.dev snapshot lazily; these assertions read it.
await loadModelsSnapshot();

// The UI keeps a few concrete model ids (the pi/opencode default) and a table of
// vendor id patterns, and the dial reads the shipped model tier defaults
// (`tierRows()` mirrors them). None of them come from the catalog, so these
// tests fail when the bundled catalog moves under them. A failure here means:
// update the default / pattern, do not loosen the test.

type Snapshot = Record<string, { models: Record<string, { name?: string }> } | undefined>;
// The bundled snapshot plus the registry-synthesized sections (`helmcode`),
// as the picker reads it.
const snapshot = withRegistryCatalogSections(modelsCache as unknown as Snapshot);

const ENV_PRESENCE = { ANTHROPIC_API_KEY: true, OPENAI_API_KEY: true, OPENROUTER_API_KEY: true };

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

describe("dial levels against the bundled catalog", () => {
  const harnesses: DialHarness[] = ["claude", "codex", "pi", "opencode"];
  const tiers = tierRows();

  for (const harness of harnesses) {
    for (const level of DIAL_LEVELS) {
      test(`${harness} ${level} is a catalog model with a price and an effort`, () => {
        const setting = dialSetting(harness, level, { openrouter: false, tiers });
        expect(setting).not.toBeNull();
        expect(setting?.custom).toBe(false);
        expect(setting?.effort).not.toBeNull();
        expect(dialPrice(setting as NonNullable<typeof setting>)).not.toBeNull();
      });
    }
  }

  for (const level of DIAL_LEVELS) {
    test(`dsh ${level} (OpenRouter) is listed by the OpenRouter catalog`, () => {
      const model = dialSetting("dsh", level, { openrouter: true, tiers })?.model ?? "";
      expect(model.startsWith("openrouter/")).toBe(true);
      expect(snapshot.openrouter?.models[model.slice("openrouter/".length)]).toBeDefined();
    });
  }
});

describe("the live catalog wins over the bundled snapshot", () => {
  const liveAnthropic = live({
    anthropic: {
      "claude-opus-9-9": {
        name: "Claude Opus 9.9",
        release_date: "2030-01-01",
        limit: { context: 2_000_000 },
        cost: { input: 7, output: 35, cache_read: 0.7, cache_write: 8.75 },
        reasoning: true,
      },
      "claude-sonnet-9-9": { name: "Claude Sonnet 9.9", release_date: "2029-01-01" },
    },
  });

  test("a CLI shortname resolves to the newest live model", () => {
    expect(findKnownModel("opus", liveAnthropic)?.id).toBe("claude-opus-9-9");
    expect(findKnownModel("opus")?.id).not.toBe("claude-opus-9-9");
  });

  test("claude defaults to the newest live Opus", () => {
    const fromLive = modelGroupsForHarness("claude", undefined, ENV_PRESENCE, null, liveAnthropic);
    expect(pickDefaultModelForHarness("claude", fromLive, liveAnthropic)).toBe("claude-opus-9-9");
    const fromSnapshot = modelGroupsForHarness("claude", undefined, ENV_PRESENCE, null, null);
    expect(pickDefaultModelForHarness("claude", fromSnapshot)).not.toBe("claude-opus-9-9");
  });

  test("dialPrice prices the DeepSeek direct pick from the deepseek section", () => {
    // The live catalog may list no provider with the bare id (`deepseek-flash`):
    // the dial picks it from the deepseek section, so it is priced from there.
    const tiers = tierRows();
    const noDeepseek = live({ openai: { "gpt-9-test": { cost: { input: 1, output: 2 } } } });
    for (const catalog of [undefined, noDeepseek]) {
      for (const level of DIAL_LEVELS) {
        const setting = dialSetting("dsh", level, { openrouter: false, tiers, catalog });
        expect(setting).not.toBeNull();
        expect(dialPrice(setting as NonNullable<typeof setting>, catalog)).not.toBeNull();
      }
    }
    const priced = live({ deepseek: { "deepseek-flash": { cost: { input: 3, output: 4 } } } });
    const cheap = dialSetting("dsh", "cheap", { openrouter: false, tiers, catalog: priced });
    expect(cheap?.model).toBe("deepseek-flash");
    expect(dialPrice(cheap as NonNullable<typeof cheap>, priced)).toEqual({ input: 3, output: 4 });
  });

  test("dialPrice reads the live price", () => {
    const priced = live({ anthropic: { "claude-opus-5-5": { cost: { input: 1, output: 2 } } } });
    const setting = dialSetting("claude", "optimal", { openrouter: false, tiers: tierRows() });
    expect(setting?.model).toBe("claude-opus-5-5");
    expect(dialPrice(setting as NonNullable<typeof setting>, priced)).toEqual({
      input: 1,
      output: 2,
    });
    expect(dialPrice(setting as NonNullable<typeof setting>)).not.toEqual({ input: 1, output: 2 });
  });
});

describe("model lists that are not tied to one harness", () => {
  test("the schedule aliases point at the live newest model", () => {
    const liveAnthropic = live({
      anthropic: { "claude-opus-9-9": { name: "Claude Opus 9.9", release_date: "2030-01-01" } },
    });
    const [aliases] = modelGroupsForSchedule(liveAnthropic);
    expect(aliases.models.find((m) => m.id === "opus")?.label).toContain("Claude Opus 9.9");
  });
});

// Onboarding proposes the shipped tier defaults (step 4 reads them from
// `GET /api/models-catalog/tiers`). A codex or claude-managed default that is
// missing from the bundled catalog, or older than its family's newest entry,
// fails here: move `DEFAULT_MODEL_TIER_MAP` with the snapshot. claude tiers are
// CLI shortnames, which already resolve to the newest model.
describe("shipped tier defaults follow the bundled catalog", () => {
  for (const harness of ["codex", "claude-managed"] as const) {
    test(`${harness} defaults are the newest model of their family`, () => {
      const section = harnessCatalogSection(harness);
      expect(section).not.toBeNull();
      const ids = harnessModelIds(
        harness,
        snapshot[section as string]?.models as Record<string, HarnessCatalogModel> | undefined,
      );
      for (const [tier, value] of Object.entries(DEFAULT_MODEL_TIER_MAP[harness])) {
        const newest = ids.find((id) => modelFamilyKey(id) === modelFamilyKey(value));
        expect({ tier, value, listed: ids.includes(value), newest }).toEqual({
          tier,
          value,
          listed: true,
          newest: value,
        });
      }
    });
  }
});

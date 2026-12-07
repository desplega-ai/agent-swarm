import { describe, expect, test } from "bun:test";
import { loadModelsSnapshot } from "../../apps/ui/src/lib/models-snapshot";
import cache from "../be/modelsdev-cache.json";
import { buildModelsDevSeedRows } from "../be/seed-pricing";
import {
  CODEX_DEFAULT_MODEL,
  getCodexContextWindow,
  getCodexModelPricing,
  listCodexModels,
  resolveCodexModel,
} from "../providers/codex-models";
import { applyReasoningEffort, reasoningCapability } from "../providers/reasoning-effort";

// The UI loads the models.dev snapshot lazily; these assertions read it.
await loadModelsSnapshot();

const releases = [
  { id: "gpt-6-sol", label: "GPT-6 Sol", input: 2, output: 10, read: 0.2, write: 2.5 },
  { id: "gpt-6-luna", label: "GPT-6 Luna", input: 0.1, output: 0.5, read: 0.01, write: 0.125 },
] as const;

for (const release of releases) {
  describe(release.id, () => {
    test("uses the exact bare CLI ID with verified context and base costs", () => {
      expect(listCodexModels()).toContain(release.id);
      expect(resolveCodexModel(release.id.toUpperCase())).toBe(release.id);
      expect(getCodexContextWindow(release.id)).toBe(1_050_000);
      expect(cache.openai.models[release.id].limit.output).toBe(128_000);
      expect(getCodexModelPricing(release.id)).toEqual({
        inputPerMillion: release.input,
        cachedInputPerMillion: release.read,
        outputPerMillion: release.output,
      });
    });

    test("exposes the full reasoning range and transports none/max correctly", () => {
      expect(reasoningCapability("codex", release.id)).toEqual({
        supported: true,
        levels: ["off", "low", "medium", "high", "xhigh", "max"],
        default: "medium",
      });
      for (const [effort, value] of [
        ["off", "none"],
        ["max", "max"],
      ] as const) {
        expect(applyReasoningEffort("codex", release.id, effort)).toEqual({
          kind: "codex-config",
          config: { model_reasoning_effort: value },
        });
      }
    });

    test("seeds all four token classes under canonical Codex IDs", () => {
      const rows = buildModelsDevSeedRows(cache).filter(
        (row) => row.provider === "codex" && row.model === release.id,
      );
      expect(
        Object.fromEntries(rows.map((row) => [row.tokenClass, row.pricePerMillionUsd])),
      ).toEqual({
        input: release.input,
        output: release.output,
        cached_input: release.read,
        cache_write: release.write,
      });
      expect(cache.openai.models[release.id].cost.tiers).toEqual([
        {
          input: release.input * 2,
          output: release.output * 1.5,
          cache_read: release.read * 2,
          cache_write: release.write * 2,
          tier: { type: "context", size: 272000 },
        },
      ]);
    });
  });
}

test("release additions preserve rollout-safe defaults and aliases", () => {
  expect(CODEX_DEFAULT_MODEL).toBe("gpt-6.1-terra");
  expect(resolveCodexModel("sonnet")).toBe("gpt-6.1-terra");
  expect(resolveCodexModel("haiku")).toBe("gpt-6-luna");
  expect(resolveCodexModel("opus")).toBe("gpt-6.2-sol");
});

describe("gpt-6.1-sol", () => {
  const id = "gpt-6.1-sol";

  test("seeds all four token classes with long-context tiers", () => {
    const rows = buildModelsDevSeedRows(cache).filter(
      (row) => row.provider === "codex" && row.model === id,
    );
    expect(Object.fromEntries(rows.map((row) => [row.tokenClass, row.pricePerMillionUsd]))).toEqual(
      { input: 2, output: 10, cached_input: 0.1, cache_write: 2.5 },
    );
    expect(cache.openai.models[id].cost.tiers).toEqual([
      {
        input: 4,
        output: 15,
        cache_read: 0.2,
        cache_write: 5,
        tier: { type: "context", size: 272000 },
      },
    ]);
  });
});

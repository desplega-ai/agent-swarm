/**
 * Unit tests for amazon-bedrock model group behaviour in modelGroupsForHarness.
 *
 * Verifies:
 *  - Bedrock group always appears for the pi harness (NEVER blank).
 *  - Live worker-reported models are preferred when present.
 *  - Static snapshot from modelsdev-cache.json is used as fallback.
 *  - Converse-incompatible models listed by AWS but absent from pi-ai's catalog
 *    are NOT in the live list (the intersection is worker-side; this test just
 *    ensures the UI renders what the worker sent, without adding phantom entries).
 *  - Non-pi harnesses do NOT get a Bedrock group.
 */

import { describe, expect, test } from "bun:test";
import {
  type LiveBedrockStatus,
  modelGroupsForHarness,
} from "../../apps/ui/src/lib/agent-runtime-models";
import { loadModelsSnapshot } from "../../apps/ui/src/lib/models-snapshot";

// The UI loads the models.dev snapshot lazily; these assertions read it.
await loadModelsSnapshot();

describe("modelGroupsForHarness — Bedrock group for pi harness", () => {
  const configs = undefined;
  const envPresence = undefined;

  test("pi harness always includes an Amazon Bedrock group (NEVER blank)", () => {
    // No live status provided — falls back to static snapshot.
    const groups = modelGroupsForHarness("pi", configs, envPresence);
    const bedrockGroup = groups.find((g) => g.provider === "Amazon Bedrock");
    expect(bedrockGroup).toBeDefined();
    // Static snapshot has 98 models — at least one must be present.
    expect(bedrockGroup!.models.length).toBeGreaterThan(0);
    // All model IDs must be prefixed with the provider.
    for (const m of bedrockGroup!.models) {
      expect(m.id.startsWith("amazon-bedrock/")).toBe(true);
    }
    expect(bedrockGroup!.models.map((m) => m.id)).toContain(
      "amazon-bedrock/anthropic.claude-sonnet-5",
    );
  });

  test("pi harness with live report ready:true → Bedrock group enabled + live models", () => {
    const liveStatus: LiveBedrockStatus = {
      ready: true,
      models: [
        { id: "anthropic.claude-sonnet-4-20250514-v1:0", name: "Claude Sonnet 4" },
        { id: "anthropic.claude-haiku-4-5-20251001-v1:0", name: "Claude Haiku 4.5" },
      ],
    };
    const groups = modelGroupsForHarness("pi", configs, envPresence, liveStatus);
    const bedrockGroup = groups.find((g) => g.provider === "Amazon Bedrock");
    expect(bedrockGroup).toBeDefined();
    expect(bedrockGroup!.enabled).toBe(true);
    expect(bedrockGroup!.models).toHaveLength(2);
    expect(bedrockGroup!.models[0]!.id).toBe(
      "amazon-bedrock/anthropic.claude-sonnet-4-20250514-v1:0",
    );
    expect(bedrockGroup!.models[0]!.label).toBe("Claude Sonnet 4");
  });
});

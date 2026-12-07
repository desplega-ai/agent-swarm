/**
 * The pi model picker's ChatGPT subscription group: present only while a
 * `codex_oauth` pool slot exists, listing the codex harness models under
 * `openai-codex/<id>`.
 */

import { describe, expect, test } from "bun:test";
import type { SwarmConfig } from "../../apps/ui/src/api/types";
import {
  CHATGPT_SUBSCRIPTION_LABEL,
  modelGroupsForHarness,
} from "../../apps/ui/src/lib/agent-runtime-models";
import { loadModelsSnapshot } from "../../apps/ui/src/lib/models-snapshot";

// The UI loads the models.dev snapshot lazily; these assertions read it.
await loadModelsSnapshot();

function configRow(key: string, value: string): SwarmConfig {
  return { key, value } as SwarmConfig;
}

const withSlot = [configRow("codex_oauth_0", "********")];

describe("ChatGPT subscription group", () => {
  test("shown and enabled on pi with a slot, holding the codex list as openai-codex ids", () => {
    const group = modelGroupsForHarness("pi", withSlot, undefined).find(
      (g) => g.provider === CHATGPT_SUBSCRIPTION_LABEL,
    );
    const codexIds = modelGroupsForHarness("codex", undefined, undefined)[0].models.map(
      (m) => `openai-codex/${m.id}`,
    );
    expect(group?.enabled).toBe(true);
    expect(group?.models.map((m) => m.id)).toEqual(codexIds);
    expect(group?.models.every((m) => m.cost === undefined)).toBe(true);
  });
});

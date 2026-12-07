import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { loadModelsSnapshot } from "../../lib/models-snapshot";

// The UI loads the models.dev snapshot lazily; these assertions read it.
await loadModelsSnapshot();

mock.module("@/api/types", () => require("../../api/types"));
mock.module("@/api/hooks/use-models-catalog", () => ({
  useModelsCatalog: () => ({ data: undefined }),
}));
mock.module("@/api/hooks/use-tasks", () => ({
  useTask: () => ({ data: undefined, isLoading: false }),
}));
mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/lib/agent-runtime-models", () => require("../../lib/agent-runtime-models"));
mock.module("@/lib/cost-format", () => require("../../lib/cost-format"));
mock.module("@/lib/model-vendor", () => require("../../lib/model-vendor"));
mock.module("@/lib/model-tiers", () => require("../../lib/model-tiers"));
mock.module("@/lib/task-model-resolution", () => require("../../lib/task-model-resolution"));
mock.module("@/components/shared/effort-mark", () => require("./effort-mark"));
mock.module("@/components/shared/harness-icon", () => require("./harness-icon"));
mock.module("@/components/shared/model-logo", () => require("./model-logo"));
mock.module("@/components/shared/reasoning-effort-icon", () => require("./reasoning-effort-icon"));
mock.module("@/components/ui/badge", () => require("../ui/badge"));
mock.module("@/components/ui/hover-card", () => require("../ui/hover-card"));
mock.module("@/components/ui/skeleton", () => require("../ui/skeleton"));

const { ModelDetails } = await import("./model-details-card");

/** Visible text with tags stripped, so assertions read like the card. */
function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

describe("model details card", () => {
  test("shows the model, seeded profile, cost and the subscription that served it", () => {
    const out = text(
      renderToStaticMarkup(
        <ModelDetails
          task={{
            id: "t1",
            resolvedModel: "claude-opus-5-5",
            resolvedEffort: "high",
            resolvedProfile: "claude-smart",
            modelSource: "profile:agent-default",
            modelTier: "smart",
            provider: "claude",
            totalCostUsd: 1.2345,
            credentialKeyType: "CLAUDE_CODE_OAUTH_TOKEN",
            credentialKeySuffix: "x9Qa",
          }}
        />,
      ),
    );
    expect(out).toContain("Claude Opus 5.5");
    expect(out).toContain("Anthropic · claude-opus-5-5");
    expect(out).toContain("Profile claude-smart seeded Definition unknown");
    expect(out).toContain("Effort High");
    expect(out).toContain("Chosen by Agent default profile");
    expect(out).toContain("Tier Smart");
    expect(out).toContain("Task cost $1.23");
    expect(out).toContain("Rate / 1M $4.00 in · $20.00 out");
    expect(out).toContain("Served by Claude subscription CLAUDE_CODE_OAUTH_TOKEN …x9Qa");
    expect(out).toContain("Accepts CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY");
  });
});

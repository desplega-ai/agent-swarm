import { describe, expect, test } from "bun:test";
import { generateManifest } from "../commands/onboard/manifest.ts";
import { INITIAL_STATE, type OnboardState } from "../commands/onboard/types.ts";

function makeState(overrides: Partial<OnboardState>): OnboardState {
  return { ...INITIAL_STATE, ...overrides };
}

describe("generateManifest", () => {
  const devState = makeState({
    presetId: "dev",
    deployType: "local",
    harness: "claude",
    services: [
      { template: "official/lead", displayName: "Lead", count: 1, role: "lead", isLead: true },
      { template: "official/coder", displayName: "Coder", count: 2, role: "coder" },
    ],
    agentIds: {
      lead: "lead-uuid",
      "worker-coder-1": "coder-uuid-1",
      "worker-coder-2": "coder-uuid-2",
    },
    integrations: { github: true, slack: false, gitlab: false, sentry: true },
  });

  test("records HTTP transport without persisting its signing secret", () => {
    const manifest = generateManifest({
      ...devState,
      slackMode: "http",
      slackSigningSecret: "synthetic-signing-secret",
    }) as Record<string, unknown>;
    expect(manifest.slackMode).toBe("http");
    expect(JSON.stringify(manifest)).not.toContain("synthetic-signing-secret");
  });
});

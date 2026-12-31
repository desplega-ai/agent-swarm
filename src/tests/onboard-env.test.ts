import { describe, expect, test } from "bun:test";
import { generateEnv } from "../commands/onboard/env-generator.ts";
import { INITIAL_STATE, type OnboardState } from "../commands/onboard/types.ts";
import { BASELINE_CASES } from "./fixtures/onboard/baseline-states.ts";

function makeState(overrides: Partial<OnboardState>): OnboardState {
  return { ...INITIAL_STATE, ...overrides };
}

describe("generateEnv", () => {
  test("OpenAI emits the codex harness and OpenAI credential", () => {
    const env = generateEnv(
      makeState({ provider: "openai", harness: "codex", openaiApiKey: "example-sk-openai" }),
    );
    expect(env).toContain("HARNESS_PROVIDER=codex");
    expect(env).toContain("OPENAI_API_KEY=example-sk-openai");
    expect(env).not.toContain("ANTHROPIC_API_KEY=");
  });

  test("OpenRouter emits the pi harness, credential, and suggested model", () => {
    const env = generateEnv(
      makeState({
        provider: "openrouter",
        harness: "pi",
        openrouterApiKey: "example-sk-or-test",
        modelOverride: "openrouter/qwen/qwen3-coder-flash",
      }),
    );
    expect(env).toContain("HARNESS_PROVIDER=pi");
    expect(env).toContain("OPENROUTER_API_KEY=example-sk-or-test");
    expect(env).toContain("MODEL_OVERRIDE=openrouter/qwen/qwen3-coder-flash");
  });

  // ── Slack integration enabled ──

  test("Slack integration enabled includes SLACK_BOT_TOKEN and SLACK_APP_TOKEN", () => {
    const state = makeState({
      apiKey: "key",
      claudeOAuthToken: "tok",
      integrations: { github: false, slack: true, gitlab: false, sentry: false },
      slackBotToken: "example-xoxb-slack-bot",
      slackAppToken: "example-xapp-slack-app",
      services: [{ template: "official/coder", displayName: "Coder", count: 1, role: "coder" }],
      agentIds: { "worker-coder": "id-1" },
    });
    const env = generateEnv(state);
    expect(env).toContain("SLACK_BOT_TOKEN=example-xoxb-slack-bot");
    expect(env).toContain("SLACK_APP_TOKEN=example-xapp-slack-app");
    expect(env).toContain("SLACK_MODE=socket");
    expect(env).not.toContain("SLACK_SIGNING_SECRET=");
    expect(env).toContain("SLACK_DISABLE=false");
  });
});

describe("generateEnv with the agent-fs bundle flag", () => {
  for (const { name, state } of BASELINE_CASES) {
    test(`flag off: ${name} .env equals the pre-bundle output`, async () => {
      expect(state.bundleAgentFs).toBe(false);
      const expected = await Bun.file(
        new URL(`./fixtures/onboard/${name}.env.txt`, import.meta.url),
      ).text();
      expect(generateEnv(state, {}, "9.9.9-test")).toBe(expected);
    });
  }
});

describe("generateEnv bind address forwarding", () => {
  test("writes AGENT_SWARM_BIND_ADDRESS when set", () => {
    const env = generateEnv(makeState({}), { AGENT_SWARM_BIND_ADDRESS: "127.0.0.1" });
    expect(env).toContain("\nAGENT_SWARM_BIND_ADDRESS=127.0.0.1\n");
  });
});

describe("generateEnv telemetry opt-in", () => {
  test("writes ANONYMIZED_TELEMETRY=true when telemetryEnabled is true", () => {
    const env = generateEnv(makeState({ telemetryEnabled: true }), {});
    expect(env).toContain("\nANONYMIZED_TELEMETRY=true\n");
  });

  test("writes ANONYMIZED_TELEMETRY=false when telemetryEnabled is false", () => {
    const env = generateEnv(makeState({ telemetryEnabled: false }), {});
    expect(env).toContain("\nANONYMIZED_TELEMETRY=false\n");
  });

  test("prefers installer env ANONYMIZED_TELEMETRY over wizard state", () => {
    const env = generateEnv(makeState({ telemetryEnabled: true }), {
      ANONYMIZED_TELEMETRY: "false",
    });
    expect(env).toContain("\nANONYMIZED_TELEMETRY=false\n");
    expect(env).not.toContain("\nANONYMIZED_TELEMETRY=true\n");
  });
});

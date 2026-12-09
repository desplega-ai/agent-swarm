import { describe, expect, test } from "bun:test";
import {
  parseMaxConcurrentTasks,
  resolveNonInteractiveProvider,
} from "../commands/onboard/non-interactive.ts";
import { INITIAL_STATE, nextStep } from "../commands/onboard/types.ts";

describe("parseMaxConcurrentTasks", () => {
  test("validates the explicit concurrency override", () => {
    expect(parseMaxConcurrentTasks(undefined)).toEqual({ ok: true, value: null });
    expect(parseMaxConcurrentTasks("4")).toEqual({ ok: true, value: 4 });
    expect(parseMaxConcurrentTasks("0")).toEqual({
      ok: false,
      error: "--max-concurrent-tasks must be an integer between 1 and 100",
    });
    expect(parseMaxConcurrentTasks("1.5").ok).toBe(false);
    expect(parseMaxConcurrentTasks("1e2").ok).toBe(false);
    expect(parseMaxConcurrentTasks("101").ok).toBe(false);
  });
});

describe("resolveNonInteractiveProvider", () => {
  test("keeps Claude as the default and accepts OAuth", () => {
    const result = resolveNonInteractiveProvider({ CLAUDE_CODE_OAUTH_TOKEN: "oauth" });
    expect(result).toMatchObject({
      ok: true,
      state: { provider: "claude", harness: "claude", claudeOAuthToken: "oauth" },
    });
  });

  test("accepts a Claude Anthropic API key", () => {
    const result = resolveNonInteractiveProvider({ ANTHROPIC_API_KEY: "sk-ant" });
    expect(result).toMatchObject({
      ok: true,
      state: {
        provider: "claude",
        harness: "claude",
        credentialType: "api_key",
        anthropicApiKey: "sk-ant",
      },
    });
  });

  test("detects OpenAI and maps it to codex", () => {
    const result = resolveNonInteractiveProvider({ OPENAI_API_KEY: "example-sk-openai" });
    expect(result).toMatchObject({
      ok: true,
      state: { provider: "openai", harness: "codex", openaiApiKey: "example-sk-openai" },
    });
  });

  test("detects OpenRouter, maps it to pi, and supplies the suggested model", () => {
    const result = resolveNonInteractiveProvider({ OPENROUTER_API_KEY: "sk-or" });
    expect(result).toMatchObject({
      ok: true,
      state: {
        provider: "openrouter",
        harness: "pi",
        openrouterApiKey: "sk-or",
        modelOverride: "openrouter/qwen/qwen3-coder-flash",
      },
    });
  });

  test("accepts Bedrock profile auth and normalizes the model prefix", () => {
    const result = resolveNonInteractiveProvider({
      HARNESS_PROVIDER: "bedrock",
      AWS_PROFILE: "swarm",
      AWS_REGION: "us-west-2",
      MODEL_OVERRIDE: "anthropic.claude-sonnet-4-20250514-v1:0",
    });
    expect(result).toMatchObject({
      ok: true,
      state: {
        provider: "bedrock",
        harness: "pi",
        awsProfile: "swarm",
        awsRegion: "us-west-2",
        modelOverride: "amazon-bedrock/anthropic.claude-sonnet-4-20250514-v1:0",
      },
    });
  });

  test("defaults to Claude with a /setup warning when no credential is configured", () => {
    const result = resolveNonInteractiveProvider({});
    expect(result).toMatchObject({
      ok: true,
      credentialLabel: "no credential yet",
      state: { provider: "claude", harness: "claude", claudeOAuthToken: "", anthropicApiKey: "" },
    });
    if (!result.ok) return;
    expect(result.missingCredentialWarning).toContain("/setup");
    expect(result.missingCredentialWarning).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(result.missingCredentialWarning).toContain("OPENAI_API_KEY");
    expect(result.missingCredentialWarning).toContain("OPENROUTER_API_KEY");
    expect(result.missingCredentialWarning).toContain("AWS_REGION");
  });
});

describe("nextStep after the health check", () => {
  test("--yes ends at done instead of the interactive post-deploy prompts", () => {
    expect(nextStep("health_check", { ...INITIAL_STATE, nonInteractive: true })).toBe("done");
    expect(nextStep("health_check", { ...INITIAL_STATE, nonInteractive: false })).toBe(
      "post_connect",
    );
  });
});

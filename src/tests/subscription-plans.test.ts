import { describe, expect, test } from "bun:test";
import { isSubscriptionCredential, planAllowsModelFamily } from "../utils/subscription-plans";

describe("planAllowsModelFamily", () => {
  test("claude_team_standard cannot run fable", () => {
    expect(planAllowsModelFamily("claude_team_standard", "fable")).toBe(false);
  });

  test("a null plan fails open", () => {
    expect(planAllowsModelFamily(null, "fable")).toBe(true);
  });
});

describe("isSubscriptionCredential", () => {
  test("OAuth subscription types are subscriptions with or without a plan", () => {
    expect(isSubscriptionCredential("CLAUDE_CODE_OAUTH_TOKEN", null)).toBe(true);
    expect(isSubscriptionCredential("CODEX_OAUTH", "chatgpt_plus")).toBe(true);
  });

  test("a Mistral key is pay-as-you-go until a Mistral plan is set on it", () => {
    expect(isSubscriptionCredential("MISTRAL_API_KEY", null)).toBe(false);
    expect(isSubscriptionCredential("MISTRAL_API_KEY", "mistral_team")).toBe(true);
  });

  test("API key types never become subscriptions", () => {
    expect(isSubscriptionCredential("OPENROUTER_API_KEY", "mistral_pro")).toBe(false);
    expect(isSubscriptionCredential(null, null)).toBe(false);
  });
});

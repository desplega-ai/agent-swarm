import { describe, expect, mock, test } from "bun:test";

// Root tests do not resolve the `@/` alias; model.ts only needs the labels.
mock.module("@/lib/agent-runtime-models", () => ({ HARNESS_LABEL: {} }));
const { CODEX_CARD_TARGETS, firstCredentialSwitch } = await import("./model");

describe("firstCredentialSwitch", () => {
  const unverified = {
    claude: { verified: false },
    codex: { verified: false },
    open: { verified: false },
    devin: { verified: false },
  };
  const onClaude = [
    { id: "lead", harnessProvider: "claude" },
    { id: "worker", harnessProvider: "claude" },
  ] as const;

  test("the first credential moves every agent to the card's harness", () => {
    expect(firstCredentialSwitch("codex_device", { codex: true }, unverified, onClaude)).toEqual({
      card: "codex",
      target: "codex",
      agentIds: ["lead", "worker"],
    });
  });

  test("a DeepSeek key moves agents to dsh, the one harness that runs it", () => {
    expect(firstCredentialSwitch("deepseek", {}, unverified, onClaude)?.target).toBe("dsh");
  });

  test("a saved key or a verified worker on another card keeps the manual list", () => {
    expect(
      firstCredentialSwitch("codex_device", { claude: true }, unverified, onClaude),
    ).toBeNull();
    const claudeVerified = { ...unverified, claude: { verified: true } };
    expect(firstCredentialSwitch("codex_device", {}, claudeVerified, onClaude)).toBeNull();
  });

  test("Claude as the first credential changes nothing: the agents already run it", () => {
    const saved = { claude: true };
    expect(firstCredentialSwitch("claude_setup_token", saved, unverified, onClaude)).toBeNull();
  });

  test("an agent on one of the card's harnesses keeps the manual list", () => {
    const agents = [...onClaude, { id: "coder", harnessProvider: "opencode" }];
    expect(firstCredentialSwitch("openrouter", {}, unverified, agents)).toBeNull();
  });

  test("a ChatGPT subscription moves agents to the harness the user picked", () => {
    expect(CODEX_CARD_TARGETS).toEqual(["codex", "pi"]);
    expect(firstCredentialSwitch("codex_device", {}, unverified, onClaude, "pi")?.target).toBe(
      "pi",
    );
    // Skipping the pick keeps codex.
    expect(firstCredentialSwitch("codex_device", {}, unverified, onClaude)?.target).toBe("codex");
  });
});

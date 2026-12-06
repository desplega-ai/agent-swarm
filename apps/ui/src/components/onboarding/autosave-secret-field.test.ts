import { describe, expect, mock, test } from "bun:test";

// The root tsconfig maps `@/` to the API's `src/`: point the UI aliases this
// module imports at the real UI files.
for (const [alias, path] of [
  ["@/lib/utils", "../../lib/utils"],
  ["@/hooks/use-autosave", "../../hooks/use-autosave"],
  ["@/components/ui/button", "../ui/button"],
  ["@/components/ui/input", "../ui/input"],
  ["@/components/ui/textarea", "../ui/textarea"],
  ["@/components/ui/tooltip", "../ui/tooltip"],
  ["@/components/shared/status-icon", "../shared/status-icon"],
  ["@/components/shared/secret-input", "../shared/secret-input"],
  ["@/components/onboarding/save-indicator", "./save-indicator"],
] as const) {
  mock.module(alias, () => require(path));
}

const { checkSecret, KEY_RULES } = await import("./autosave-secret-field");

// Obviously fake keys of the right shape.
const token = (fill: string) => `sk-ant-oat01-${fill.repeat(100)}`;

describe("checkSecret", () => {
  test("a space or a line break inside a key fails at once", () => {
    const key = token("a");
    for (const bad of [`${key.slice(0, 40)} ${key.slice(40)}`, `${key.slice(0, 40)}\n${key}`]) {
      expect(checkSecret(bad, KEY_RULES.claudeToken)).toEqual({
        valid: false,
        problem: "Remove the space or line break from the key.",
        problemNow: true,
      });
    }
    // Spaces around the key are trimmed.
    expect(checkSecret(`  ${key}\n`, KEY_RULES.claudeToken).valid).toBe(true);
  });

  test("a multi-line pattern (PEM) keeps its line breaks", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nAAAA\nBBBB\n-----END PRIVATE KEY-----"; // gitleaks:allow (fake PEM shape)
    const rule = {
      pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----/,
    };
    expect(checkSecret(pem, rule).valid).toBe(true);
  });

  test("an Anthropic API key may carry any sk-ant- prefix", () => {
    const rule = KEY_RULES.anthropicKey;
    expect(checkSecret(`sk-ant-api03-${"a".repeat(100)}`, rule).valid).toBe(true);
    // A service-account key, which does not start sk-ant-api03-.
    expect(checkSecret(`sk-ant-srv-${"b".repeat(100)}`, rule).valid).toBe(true);
    expect(checkSecret(`sk-proj-${"c".repeat(100)}`, rule)).toEqual({
      valid: false,
      problem: "Starts with sk-ant-",
      problemNow: true,
    });
    expect(checkSecret("", rule)).toEqual({ valid: false, problem: null, problemNow: false });
  });
});

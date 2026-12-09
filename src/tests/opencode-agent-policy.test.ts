import { describe, expect, test } from "bun:test";
import { isHumanOnlyConfigKey, validateConfigEntry } from "../be/swarm-config-guard";
import { OpencodeAgentIdSchema, parseOpencodeAgentAllowlist } from "../tasks/opencode-agent";
import { defaultExportToEnv } from "../utils/config-env-export";

describe("native OpenCode selection policy", () => {
  test("accepts exact nested and Unicode IDs but rejects reserved and malformed selectors", () => {
    for (const id of ["project-lead", "team/project-reviewer", "команда/ревью"]) {
      expect(OpencodeAgentIdSchema.safeParse(id).success).toBe(true);
    }
    for (const id of [
      "",
      " ",
      "swarm",
      null,
      "../reviewer",
      "/reviewer",
      "a//b",
      "a\\b",
      "x\n",
      "a*",
      " reviewer",
    ]) {
      expect(OpencodeAgentIdSchema.safeParse(id).success).toBe(false);
    }
  });
  test("policy is exact, bounded, unique and fail closed", () => {
    expect(parseOpencodeAgentAllowlist('["team/reviewer"]')).toEqual(["team/reviewer"]);
    expect(parseOpencodeAgentAllowlist(undefined)).toEqual([]);
    for (const value of ['["*"]', '["a","a"]', "{}", "oops"]) {
      expect(() => parseOpencodeAgentAllowlist(value)).toThrow();
    }
  });
  test("policy is human-only, agent-scoped and never exported to task env", () => {
    const key = "OPENCODE_ALLOWED_AGENTS";
    expect(isHumanOnlyConfigKey(key)).toBe(true);
    expect(defaultExportToEnv(key)).toBe(false);
    expect(
      validateConfigEntry({ scope: "agent", scopeId: "worker", key, value: '["team/reviewer"]' }),
    ).toBeNull();
    expect(validateConfigEntry({ scope: "global", key, value: "[]" })).not.toBeNull();
    expect(
      validateConfigEntry({ scope: "repo", scopeId: "repo", key, value: "[]" }),
    ).not.toBeNull();
    expect(
      validateConfigEntry({
        scope: "agent",
        scopeId: "worker",
        key,
        value: "[]",
        exportToEnv: true,
      }),
    ).not.toBeNull();
  });
});

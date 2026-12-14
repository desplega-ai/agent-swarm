import { describe, expect, test } from "bun:test";
import { isHumanOnlyConfigKey, validateConfigEntry } from "../be/swarm-config-guard";
import {
  assertNativeInstructionHistory,
  fingerprintOpencodeAgent,
  nativeApprovalArtifact,
  nativeInstructionsFromContext,
  nativeInstructionsFromRaw,
  verifyOpencodeAgentFingerprint,
} from "../providers/opencode-agent-fingerprint";
import { OpencodeAgentIdSchema, parseOpencodeAgentAllowlist } from "../tasks/opencode-agent";
import { defaultExportToEnv } from "../utils/config-env-export";

describe("native OpenCode selection policy", () => {
  test("only exact superseded mirror sources are excluded from definition approval", () => {
    const ignored = new Set(["/worker/CLAUDE.md"]);
    const mirror = "Instructions from: /worker/CLAUDE.md\nold mirror\n";
    const repo = "Instructions from: /repo/AGENTS.md\nretained repo policy\n";
    const fromRaw = nativeInstructionsFromRaw(
      {
        source: "live",
        parts: [
          {
            slot: "system",
            ref: { kind: "instruction", source: "core/instructions" },
            text: mirror,
          },
          { slot: "system", ref: { kind: "instruction", source: "core/instructions" }, text: repo },
        ],
      },
      ignored,
    );
    expect(fromRaw).toEqual([{ key: "core/instructions", text: repo.trimEnd() }]);
    expect(
      nativeInstructionsFromContext(
        {
          system: [
            {
              metadata: {
                experimental: {
                  instructions: [{ key: "core/instructions", text: `${mirror}\n\n${repo}` }],
                },
              },
            },
          ],
        },
        ignored,
      ),
    ).toEqual(fromRaw);
    const notice = {
      text: `The instructions changed:\n${mirror}`,
      metadata: { notice: "instructions", instructionSources: ["core/instructions"] },
    };
    expect(() => assertNativeInstructionHistory([notice], ignored)).not.toThrow();
    expect(() =>
      assertNativeInstructionHistory([{ ...notice, text: `${notice.text}\n\n${repo}` }], ignored),
    ).toThrow("reapproval");
    expect(() =>
      assertNativeInstructionHistory(
        [{ ...notice, metadata: { ...notice.metadata, instructionSources: ["api/late-source"] } }],
        ignored,
      ),
    ).toThrow("reapproval");
    expect(() =>
      assertNativeInstructionHistory([{ ...notice, text: "Unknown instructions notice" }], ignored),
    ).toThrow("reapproval");
  });
  test("resolved instruction sources are ordered, bound by content and fail closed on updates", () => {
    const instructions = nativeInstructionsFromRaw({
      source: "live",
      parts: [
        {
          slot: "system",
          ref: { kind: "instruction", source: "core/instructions" },
          text: "first file",
        },
        {
          slot: "system",
          ref: { kind: "instruction", source: "core/instructions" },
          text: "second file",
        },
      ],
    });
    expect(instructions).toEqual([{ key: "core/instructions", text: "first file\n\nsecond file" }]);
    expect(
      nativeInstructionsFromContext({ system: [{ metadata: { experimental: { instructions } } }] }),
    ).toEqual(instructions);
    const artifact = nativeApprovalArtifact({ id: "reviewer" }, instructions);
    const approved = fingerprintOpencodeAgent(artifact);
    expect(() =>
      verifyOpencodeAgentFingerprint(
        nativeApprovalArtifact({ id: "reviewer" }, [{ key: "core/instructions", text: "changed" }]),
        approved,
      ),
    ).toThrow("reapproval");
    expect(() => nativeInstructionsFromRaw({ source: "persisted", parts: [] })).toThrow("live");
    expect(() =>
      nativeInstructionsFromContext({
        system: [],
        messages: [
          { metadata: { notice: "instructions", instructionSources: ["core/instructions"] } },
        ],
      }),
    ).toThrow("reapproval");
  });
  test("approval fingerprints cover effective prompt, permissions and all settings", () => {
    const definition = {
      id: "reviewer",
      system: "Reviewed prompt",
      permissions: [{ action: "edit", effect: "deny" }],
      options: { temperature: 0 },
    };
    const hash = fingerprintOpencodeAgent(definition);
    expect(hash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(
      fingerprintOpencodeAgent({
        options: { temperature: 0 },
        permissions: definition.permissions,
        system: definition.system,
        id: definition.id,
      }),
    ).toBe(hash);
    expect(() => verifyOpencodeAgentFingerprint(definition, hash)).not.toThrow();
    for (const changed of [
      { ...definition, system: "Repo substituted prompt" },
      { ...definition, permissions: [{ action: "edit", effect: "allow" }] },
      { ...definition, options: { temperature: 1 } },
    ]) {
      expect(() => verifyOpencodeAgentFingerprint(changed, hash)).toThrow("reapproval");
    }
  });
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
    const approval = { id: "team/reviewer", fingerprint: `sha256:${"a".repeat(64)}` };
    expect(parseOpencodeAgentAllowlist(JSON.stringify([approval]))).toEqual([approval]);
    expect(parseOpencodeAgentAllowlist(undefined)).toEqual([]);
    for (const value of [
      '["team/reviewer"]',
      JSON.stringify([approval, approval]),
      '["*"]',
      '["a","a"]',
      "{}",
      "oops",
    ]) {
      expect(() => parseOpencodeAgentAllowlist(value)).toThrow();
    }
  });
  test("policy is human-only, agent-scoped and never exported to task env", () => {
    const key = "OPENCODE_ALLOWED_AGENTS";
    expect(isHumanOnlyConfigKey(key)).toBe(true);
    expect(defaultExportToEnv(key)).toBe(false);
    expect(
      validateConfigEntry({
        scope: "agent",
        scopeId: "worker",
        key,
        value: JSON.stringify([{ id: "team/reviewer", fingerprint: `sha256:${"a".repeat(64)}` }]),
      }),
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

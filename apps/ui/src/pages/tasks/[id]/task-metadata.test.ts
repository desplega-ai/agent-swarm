import { describe, expect, test } from "bun:test";
import { metadataValueText, parseTaskMetadata } from "./task-metadata";

describe("parseTaskMetadata", () => {
  test("a task without metadata has no rows", () => {
    expect(parseTaskMetadata({})).toEqual({ known: [], rest: [] });
    expect(parseTaskMetadata({ metadata: {} })).toEqual({ known: [], rest: [] });
  });

  test("a known key gets its label, the other keys stay in order", () => {
    const parsed = parseTaskMetadata({
      metadata: { ticket: "DES-1", nativeAgent: "reviewer", routing: { team: "infra" } },
    });
    expect(parsed.known).toEqual([
      { key: "nativeAgent", label: "Native agent", value: "reviewer" },
    ]);
    expect(parsed.rest).toEqual([
      ["ticket", "DES-1"],
      ["routing", { team: "infra" }],
    ]);
  });

  test("a known key with a value of the wrong type shows in the generic list", () => {
    for (const nativeAgent of [42, "", null, { id: "reviewer" }]) {
      expect(parseTaskMetadata({ metadata: { nativeAgent } })).toEqual({
        known: [],
        rest: [["nativeAgent", nativeAgent]],
      });
    }
  });

  test("a key that is also an Object.prototype name is a plain unknown key", () => {
    // The API response is parsed JSON, where `__proto__` is an own key.
    const metadata = JSON.parse('{"toString":"x","constructor":1,"__proto__":2}');
    expect(parseTaskMetadata({ metadata })).toEqual({
      known: [],
      rest: [
        ["toString", "x"],
        ["constructor", 1],
        ["__proto__", 2],
      ],
    });
  });

  describe("nativeAgent", () => {
    const metadata = { nativeAgent: "reviewer" };
    const warning = "Not applied. The harness ran its default persona.";

    test("no warning before the session starts", () => {
      expect(parseTaskMetadata({ metadata }).known[0]?.warning).toBeUndefined();
    });

    test("no warning when OpenCode confirmed the agent", () => {
      const parsed = parseTaskMetadata({
        metadata,
        claudeSessionId: "ses_1",
        provider: "opencode",
        providerMeta: { nativeAgent: "reviewer" },
      });
      expect(parsed.known[0]?.warning).toBeUndefined();
    });

    test("a warning when the session started without the agent", () => {
      const started = { metadata, claudeSessionId: "ses_1" } as const;
      const warningOf = (task: Parameters<typeof parseTaskMetadata>[0]) =>
        parseTaskMetadata(task).known[0]?.warning;
      expect(warningOf(started)).toBe(warning);
      expect(
        warningOf({ ...started, provider: "claude", providerMeta: { transport: "cli" } }),
      ).toBe(warning);
      expect(
        warningOf({ ...started, provider: "opencode", providerMeta: { nativeAgent: "other" } }),
      ).toBe(warning);
    });

    test("a warning when the task moved from OpenCode to a harness without native agents", () => {
      // A session update without provider meta keeps the meta of the session before it.
      const parsed = parseTaskMetadata({
        metadata,
        claudeSessionId: "ses_2",
        provider: "codex",
        providerMeta: { nativeAgent: "reviewer" },
      });
      expect(parsed.known[0]?.warning).toBe(warning);
    });
  });
});

describe("metadataValueText", () => {
  test("strings stay as they are, other values become JSON", () => {
    expect(metadataValueText("DES-1")).toBe("DES-1");
    expect(metadataValueText("")).toBe('""');
    expect(metadataValueText(3)).toBe("3");
    expect(metadataValueText(false)).toBe("false");
    expect(metadataValueText(null)).toBe("null");
    expect(metadataValueText({ team: "infra" })).toBe('{\n  "team": "infra"\n}');
  });
});

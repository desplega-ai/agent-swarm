import { describe, expect, test } from "bun:test";
import { linearContextKey, slackContextKey } from "../tasks/context-key";
import { checkSlackRoutingCoherence, slackChannelFromContextKey } from "../tasks/slack-routing";

describe("slackChannelFromContextKey", () => {
  test("extracts channel/thread from a slack-family key", () => {
    const key = slackContextKey({ channelId: "C_ABC", threadTs: "111.222" });
    expect(slackChannelFromContextKey(key)).toEqual({ channelId: "C_ABC", threadTs: "111.222" });
  });

  test("returns null for a non-slack family key", () => {
    const key = linearContextKey({ issueIdentifier: "DES-42" });
    expect(slackChannelFromContextKey(key)).toBeNull();
  });

  test("returns null for a malformed key instead of throwing", () => {
    expect(slackChannelFromContextKey("not-a-context-key")).toBeNull();
  });
});

describe("checkSlackRoutingCoherence", () => {
  test("no explicit unit → ok (nothing to check)", () => {
    const result = checkSlackRoutingCoherence({ explicit: {} });
    expect(result.verdict).toBe("ok");
  });

  test("channel without threadTs → partial-unit", () => {
    const result = checkSlackRoutingCoherence({ explicit: { channelId: "C_A" } });
    expect(result.verdict).toBe("partial-unit");
  });

  test("no parent, no contextKey → complete explicit unit accepted (new Slack root)", () => {
    const result = checkSlackRoutingCoherence({
      explicit: { channelId: "C_NEW", threadTs: "111.222" },
    });
    expect(result.verdict).toBe("ok");
  });

  test("explicit unit matches parent's slackChannelId and slackThreadTs → ok", () => {
    const result = checkSlackRoutingCoherence({
      explicit: { channelId: "C_PARENT", threadTs: "111.222" },
      parent: { slackChannelId: "C_PARENT", slackThreadTs: "111.222", contextKey: null },
    });
    expect(result.verdict).toBe("ok");
  });

  test("explicit channelId matches parent's but threadTs diverges → mismatch (source: parent)", () => {
    const result = checkSlackRoutingCoherence({
      explicit: { channelId: "C_PARENT", threadTs: "999.999" },
      parent: { slackChannelId: "C_PARENT", slackThreadTs: "111.222", contextKey: null },
    });
    expect(result.verdict).toBe("mismatch");
    if (result.verdict === "mismatch") {
      expect(result.field).toBe("slackThreadTs");
      expect(result.expectedSource).toBe("parent");
      expect(result.expected).toBe("111.222");
      expect(result.got).toBe("999.999");
    }
  });

  test("explicit channelId mismatches parent's slackChannelId → mismatch (source: parent)", () => {
    const result = checkSlackRoutingCoherence({
      explicit: { channelId: "C_WRONG", threadTs: "111.222" },
      parent: { slackChannelId: "C_PARENT", slackThreadTs: "999.999", contextKey: null },
    });
    expect(result.verdict).toBe("mismatch");
    if (result.verdict === "mismatch") {
      expect(result.field).toBe("slackChannelId");
      expect(result.expectedSource).toBe("parent");
      expect(result.expected).toBe("C_PARENT");
      expect(result.got).toBe("C_WRONG");
    }
  });

  test("explicit channelId mismatches the inherited slack contextKey → mismatch (source: contextKey)", () => {
    const contextKey = slackContextKey({ channelId: "C_GEROLD", threadTs: "111.222" });
    const result = checkSlackRoutingCoherence({
      explicit: { channelId: "C_DANIEL", threadTs: "111.222" },
      inheritedContextKey: contextKey,
    });
    expect(result.verdict).toBe("mismatch");
    if (result.verdict === "mismatch") {
      expect(result.field).toBe("slackChannelId");
      expect(result.expectedSource).toBe("contextKey");
      expect(result.expected).toBe("C_GEROLD");
      expect(result.got).toBe("C_DANIEL");
    }
  });

  test("explicit threadTs mismatches the inherited slack contextKey's thread → mismatch", () => {
    const contextKey = slackContextKey({ channelId: "C_GEROLD", threadTs: "111.222" });
    const result = checkSlackRoutingCoherence({
      explicit: { channelId: "C_GEROLD", threadTs: "333.444" },
      inheritedContextKey: contextKey,
    });
    expect(result.verdict).toBe("mismatch");
    if (result.verdict === "mismatch") {
      expect(result.field).toBe("slackThreadTs");
      expect(result.expectedSource).toBe("contextKey");
      expect(result.expected).toBe("111.222");
      expect(result.got).toBe("333.444");
    }
  });

  test("parent has non-slack contextKey → only parent-field comparison applies, unit accepted", () => {
    const result = checkSlackRoutingCoherence({
      explicit: { channelId: "C_NEW", threadTs: "111.222" },
      parent: {
        slackChannelId: null,
        slackThreadTs: null,
        contextKey: linearContextKey({ issueIdentifier: "DES-1" }),
      },
      inheritedContextKey: linearContextKey({ issueIdentifier: "DES-1" }),
    });
    expect(result.verdict).toBe("ok");
  });
});

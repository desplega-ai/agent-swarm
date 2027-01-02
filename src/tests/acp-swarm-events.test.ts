import { describe, expect, test } from "bun:test";
import type { SessionNotification, Usage } from "@agentclientprotocol/sdk/unstable";
import {
  acpReportedCostUsd,
  addAcpTokenUsage,
  translateAcpSessionNotification,
} from "../providers/acp-swarm-events";
import type { CostData } from "../providers/types";

function notification(update: SessionNotification["update"]): SessionNotification {
  return { sessionId: "session-1", update };
}

describe("translateAcpSessionNotification", () => {
  test("maps agent message chunks to assistant messages", () => {
    const events = translateAcpSessionNotification(
      notification({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "hello" },
        messageId: "msg-1",
      }),
    );
    expect(events).toEqual([
      { type: "message", role: "assistant", content: "hello", messageId: "msg-1" },
    ]);
  });

  test("maps tool starts and terminal updates", () => {
    expect(
      translateAcpSessionNotification(
        notification({
          sessionUpdate: "tool_call",
          toolCallId: "tool-1",
          title: "Read file",
          kind: "read",
          rawInput: { path: "README.md" },
        }),
      ),
    ).toEqual([
      {
        type: "tool_start",
        toolCallId: "tool-1",
        toolName: "Read file",
        args: { path: "README.md" },
      },
    ]);

    expect(
      translateAcpSessionNotification(
        notification({
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-1",
          title: "Read file",
          status: "completed",
          rawOutput: "ok",
        }),
      ),
    ).toEqual([
      {
        type: "tool_end",
        toolCallId: "tool-1",
        toolName: "Read file",
        result: {
          status: "completed",
          content: undefined,
          rawOutput: "ok",
          locations: undefined,
        },
        isError: false,
      },
    ]);
  });

  test("maps mode, plan, usage, and in-progress tool updates", () => {
    expect(
      translateAcpSessionNotification(
        notification({ sessionUpdate: "current_mode_update", currentModeId: "code" }),
      )[0],
    ).toEqual({
      type: "custom",
      name: "acp_current_mode_update",
      data: { sessionUpdate: "current_mode_update", currentModeId: "code" },
    });

    expect(
      translateAcpSessionNotification(
        notification({
          sessionUpdate: "plan",
          entries: [{ content: "Ship it", priority: "high", status: "in_progress" }],
        }),
      )[0],
    ).toEqual({
      type: "custom",
      name: "acp_plan",
      data: {
        sessionUpdate: "plan",
        entries: [{ content: "Ship it", priority: "high", status: "in_progress" }],
      },
    });

    expect(
      translateAcpSessionNotification(
        notification({ sessionUpdate: "usage_update", used: 20, size: 100 }),
      )[0],
    ).toEqual({
      type: "context_usage",
      contextUsedTokens: 20,
      contextTotalTokens: 100,
      contextPercent: 0.2,
      outputTokens: null,
      contextFormula: "harness-reported",
    });

    expect(
      translateAcpSessionNotification(
        notification({
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-2",
          status: "in_progress",
        }),
      ).map((event) => event.type),
    ).toEqual(["progress", "custom"]);
  });
});

// The adapter test owns the USD, absent, and non-USD paths end to end; these are
// the amount and currency edge cases it does not reach.
describe("acpReportedCostUsd", () => {
  test("accepts lowercase USD and a zero amount, rejects invalid amounts and other updates", () => {
    const usage = { sessionUpdate: "usage_update" as const, used: 1, size: 2 };
    expect(acpReportedCostUsd({ ...usage, cost: { amount: 0, currency: "usd" } })).toBe(0);
    expect(acpReportedCostUsd({ ...usage, cost: { amount: -1, currency: "USD" } })).toBeNull();
    expect(
      acpReportedCostUsd({ ...usage, cost: { amount: Number.NaN, currency: "USD" } }),
    ).toBeNull();
    expect(
      acpReportedCostUsd({ sessionUpdate: "current_mode_update", currentModeId: "code" }),
    ).toBeNull();
  });
});

// The adapter test owns the sums end to end; these are the partial reports it does not reach.
describe("addAcpTokenUsage", () => {
  const add = (usage: Usage, counts: Partial<CostData> | null = null) =>
    addAcpTokenUsage(counts, { sessionUpdate: "token_usage", usage });

  test("keeps a count that no update reported undefined", () => {
    expect(
      add({ totalTokens: 12, inputTokens: 10, outputTokens: 2, cachedReadTokens: null }),
    ).toEqual({
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
    });
  });

  test("ignores a total without a split, and other updates", () => {
    const counts = { inputTokens: 1 };
    expect(add({ totalTokens: 12 })).toBeNull();
    expect(add({ totalTokens: 12 }, counts)).toBe(counts);
    expect(
      addAcpTokenUsage(counts, { sessionUpdate: "current_mode_update", currentModeId: "code" }),
    ).toBe(counts);
  });

  test("never reports negative input when the cache counts exceed it", () => {
    expect(
      add({ totalTokens: 7, inputTokens: 5, outputTokens: 2, cachedReadTokens: 9 }),
    ).toMatchObject({ inputTokens: 0, cacheReadTokens: 9 });
  });
});

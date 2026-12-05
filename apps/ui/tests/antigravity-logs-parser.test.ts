import { describe, expect, test } from "bun:test";
import { itemsToParsedMessages, normalizeSessionLogs } from "../src/logs-parser";
import type { ProviderMetaBlock } from "../src/logs-parser/types";

const sampleRows = [
  {
    id: "1",
    cli: "antigravity",
    lineNumber: 1,
    createdAt: "2026-12-04T16:00:00.000Z",
    content: JSON.stringify({
      event: "init",
      conversation_id: "conv-agy-1",
      init: {
        model: "gemini-4-neon",
        cwd: "/workspace",
        permission_mode: "dangerously_skip",
      },
    }),
  },
  {
    id: "2",
    cli: "antigravity",
    lineNumber: 2,
    createdAt: "2026-12-04T16:00:01.000Z",
    content: JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "call_mcp_tool",
        tool_info: {
          name: "call_mcp_tool",
          parameters: { ServerName: "agent-swarm", ToolName: "store-progress" },
        },
      },
    }),
  },
  {
    id: "3",
    cli: "antigravity",
    lineNumber: 3,
    createdAt: "2026-12-04T16:00:02.000Z",
    content: JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "DONE",
        step_type: "tool",
        tool_name: "call_mcp_tool",
        tool_info: {
          name: "call_mcp_tool",
          parameters: { ServerName: "agent-swarm", ToolName: "store-progress" },
          output: { saved: true },
        },
      },
    }),
  },
  {
    id: "4",
    cli: "antigravity",
    lineNumber: 4,
    createdAt: "2026-12-04T16:00:03.000Z",
    content: JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 2,
        state: "DONE",
        step_type: "agent_response",
        text_delta: "All checks passed.",
      },
    }),
  },
  {
    id: "5",
    cli: "antigravity",
    lineNumber: 5,
    createdAt: "2026-12-04T16:00:04.000Z",
    content: JSON.stringify({
      event: "result",
      conversation_id: "conv-agy-1",
      result: {
        conversation_id: "conv-agy-1",
        status: "SUCCESS",
        response: "All checks passed.",
        duration_seconds: 4.1,
        num_turns: 1,
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cache_read_tokens: 3000,
        },
      },
    }),
  },
];

describe("antigravity reader", () => {
  test("parses stream-json init, paired MCP tool calls, text, and result with zero unknown rows", () => {
    const parsed = normalizeSessionLogs(sampleRows);
    expect(parsed.gate).toEqual({ total: 5, ok: 5, bad: 0, passed: true });
    expect(parsed.items.some((item) => item.kind === "unknown")).toBe(false);
    expect(parsed.items.every((item) => item.cli === "antigravity")).toBe(true);
    expect(parsed.pairing.paired).toBe(1);
    expect(parsed.pairing.orphanCalls).toEqual([]);
    expect(parsed.pairing.orphanResults).toEqual([]);

    const call = parsed.items.find((item) => item.kind === "tool_call");
    expect(call?.tool?.name).toBe("mcp__agent-swarm__store-progress");

    const text = parsed.items.find((item) => item.kind === "text");
    expect(text?.text).toBe("All checks passed.");

    const blocks = itemsToParsedMessages(parsed.items).flatMap((m) => m.content);
    const metaKinds = blocks
      .filter((b): b is ProviderMetaBlock => b.type === "provider_meta")
      .map((b) => b.kind);
    expect(metaKinds).toContain("lifecycle");
    expect(metaKinds).toContain("result");
  });
});

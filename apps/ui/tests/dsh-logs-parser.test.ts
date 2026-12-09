import { describe, expect, test } from "bun:test";
import { itemsToParsedMessages, normalizeSessionLogs } from "../src/logs-parser";
import type { SessionLogRecord } from "../src/logs-parser/types";
import fixture from "./fixtures/dsh-qa-sessions.json";

function histogram(logs: SessionLogRecord[]) {
  const parsed = normalizeSessionLogs(logs);
  const blocks = itemsToParsedMessages(parsed.items).flatMap((message) => message.content);
  const counts: Record<string, number> = {};
  for (const block of blocks) {
    const key = block.type === "provider_meta" ? `${block.type}:${block.kind}` : block.type;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return { parsed, blocks, counts };
}

describe("dsh reader", () => {
  // Real rows from two dsh QA sessions: a tool-error run and an upstream 429.
  test("real persisted rows render text, paired tools, usage and errors with no unknown rows", () => {
    const { parsed, counts } = histogram(fixture);
    expect(parsed.gate).toEqual({ total: 26, ok: 26, bad: 0, passed: true });
    expect(counts).toEqual({
      "provider_meta:internal": 4,
      text: 3,
      tool_use: 2,
      tool_result: 2,
      "provider_meta:helper": 1,
      "provider_meta:result": 1,
    });
    expect(parsed.items.some((item) => item.kind === "unknown")).toBe(false);
    expect(parsed.pairing.paired).toBe(2);
    expect(parsed.pairing.orphanCalls).toEqual([]);
    expect(parsed.pairing.orphanResults).toEqual([]);

    const read = parsed.items.find(
      (item) => item.kind === "tool_call" && item.tool?.name === "Read",
    );
    expect(read?.tool?.input).toEqual({ file_path: "/nonexistent/dsh-qa/secret-token.txt" });
    const readResult = parsed.pairing.resultById.get(read?.tool?.id ?? "");
    expect(readResult?.result?.isError).toBe(true);
    expect(readResult?.result?.payload).toContain("not found");

    const bash = parsed.items.find(
      (item) => item.kind === "tool_call" && item.tool?.name === "bash",
    );
    expect(bash?.tool?.input).toHaveProperty("command");
    expect(parsed.pairing.resultById.get(bash?.tool?.id ?? "")?.result?.isError).toBe(false);
  });
});

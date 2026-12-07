import { describe, expect, test } from "bun:test";
import { normalizeSessionLogs as normalizeEvalLogs } from "../../evals/ui/src/logs-parser";
import { itemsToParsedMessages, normalizeSessionLogs } from "../src/logs-parser";
import fixture from "./fixtures/acp-beea63b7.json";

for (const [name, normalize] of [
  ["dashboard", normalizeSessionLogs],
  ["evals", normalizeEvalLogs],
] as const) {
  describe(`ACP reader (${name})`, () => {
    test("sanitized real-derived persisted rows retain content and pair tools without protocol noise", () => {
      const parsed = normalize(fixture);
      const blocks = itemsToParsedMessages(parsed.items).flatMap((message) => message.content);
      const histogram: Record<string, number> = {};
      for (const block of blocks) {
        const key = block.type === "provider_meta" ? `${block.type}:${block.kind}` : block.type;
        histogram[key] = (histogram[key] ?? 0) + 1;
      }
      expect(parsed.gate).toEqual({ total: 30, ok: 30, bad: 0, passed: true });
      expect(histogram).toEqual({
        "provider_meta:internal": 1,
        text: 2,
        thinking: 1,
        tool_use: 2,
        tool_result: 2,
        "provider_meta:helper": 1,
        "provider_meta:result": 1,
      });
      expect(parsed.pairing.paired).toBe(2);
      expect(parsed.pairing.orphanCalls).toEqual([]);
      expect(parsed.pairing.orphanResults).toEqual([]);
      const bash = parsed.items.find((item) => item.tool?.name === "bash");
      expect(bash?.tool?.input).toEqual({
        cwd: "/tmp/acp-example",
        command: "mkdir -p /tmp/acp-example/output",
        description: "Create example directory",
      });
      expect(blocks).toContainEqual({
        type: "tool_result",
        tool_use_id: bash?.tool?.id,
        content: "(no output)",
        isError: false,
      });
      const todo = parsed.items.find((item) => item.tool?.id === "call_example_06");
      expect(todo?.tool?.name).toBe("todowrite");
      expect(todo?.tool?.input).toHaveProperty("todos");
      expect(todo?.coveredRecIds).toHaveLength(1);
      expect(JSON.stringify(blocks)).not.toContain("configOptions");
      expect(JSON.stringify(blocks)).not.toContain("acp_tool_call_update");
    });
  });
}

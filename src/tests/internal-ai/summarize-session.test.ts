import { describe, expect, test } from "bun:test";
import { summarizeSession } from "../../utils/internal-ai/summarize-session.js";

describe("summarizeSession", () => {
  test("degenerate transcript (≤ 100 chars) returns null without invoking _completeStructured", async () => {
    let invocations = 0;
    const result = await summarizeSession({
      harness: "opencode",
      transcript: "tiny",
      retrievals: [],
      taskContext: { sourceTaskId: "task-1", agentId: "agent-1" },
      apiUrl: "http://localhost:3013",
      apiKey: "k",
      _completeStructured: (async () => {
        invocations++;
        return { data: { summary: "x", ratings: [] }, model: "m" };
      }) as any,
    });
    expect(result).toBeNull();
    expect(invocations).toBe(0);
  });
});

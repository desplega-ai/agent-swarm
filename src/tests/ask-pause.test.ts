import { describe, expect, test } from "bun:test";
import { buildResumeContextPreamble } from "../commands/context-preamble";
import { createSwarmEventHandler } from "../providers/swarm-events-shared";
import { askLeftTaskRunning, isTaskClosingCall, TASK_PAUSED_MARKER } from "../utils/task-close";

// The server side of the pause is scripts/e2e/scenarios/task-ask-pause.ts.
describe("after a question", () => {
  test("the continuation prompt holds the full original instructions", async () => {
    const instructions = `${"Read this carefully. ".repeat(900)}LAST RULE: append -OVER.`;
    const parent = {
      id: "task-1",
      task: instructions,
      status: "superseded",
      statusKind: "awaiting_human",
      tags: [],
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) =>
      String(input).endsWith("/api/tasks/task-1")
        ? Response.json(parent)
        : new Response("{}", { status: 404 })) as typeof fetch;
    try {
      const preamble = await buildResumeContextPreamble("http://swarm", "key", "task-1");
      expect(preamble).toContain(instructions);
      expect(preamble).toContain("Continuing After a Question");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("an ask ends the session only when its result says the task paused", () => {
    const name = "mcp__agent-swarm__request-human-input";
    expect(isTaskClosingCall(name, { title: "t" }, "task-1")).toBe(true);
    const paused = { content: [{ type: "text", text: `Created. ${TASK_PAUSED_MARKER}` }] };
    expect(askLeftTaskRunning(name, paused)).toBe(false);
    expect(askLeftTaskRunning(name, { structuredContent: { success: true } })).toBe(true);
    expect(askLeftTaskRunning(name, undefined)).toBe(true);
    expect(askLeftTaskRunning("mcp__agent-swarm__store-progress", undefined)).toBe(false);
  });

  test("the ask's own tool start does not check for a stop", () => {
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return Response.json({ cancelled: [] });
    }) as typeof fetch;
    try {
      const handle = createSwarmEventHandler({
        apiUrl: "http://swarm",
        apiKey: "key",
        agentId: "a",
        taskId: "task-1",
        abortRef: { current: null },
      });
      const start = { type: "tool_start" as const, toolCallId: "c", args: {} };
      handle({ ...start, toolName: "agent-swarm:request-human-input" });
      expect(urls.filter((url) => url.includes("cancelled-tasks"))).toEqual([]);
      handle({ ...start, toolName: "bash" });
      expect(urls.filter((url) => url.includes("cancelled-tasks"))).toHaveLength(1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

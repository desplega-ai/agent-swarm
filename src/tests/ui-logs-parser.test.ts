import { describe, expect, test } from "bun:test";
import { normalizeSessionLogs as normalizeEvalLogs } from "../../apps/evals/ui/src/logs-parser";
import {
  cacheHitRatio,
  extractSubagentRuns,
  normalizeSessionLogs,
  type SessionLogRecord,
  sumItemCallUsage,
} from "../../apps/ui/src/logs-parser";

function log(
  id: string,
  cli: string,
  lineNumber: number,
  content: unknown,
  createdAt = "2026-06-01T10:00:00.000Z",
): SessionLogRecord {
  return {
    id,
    taskId: "task-1",
    sessionId: "session-1",
    iteration: 1,
    cli,
    content: typeof content === "string" ? content : JSON.stringify(content),
    lineNumber,
    createdAt,
  };
}

describe("ui logs parser", () => {
  test("orders opencode deltas before reassembling streamed text", () => {
    const result = normalizeSessionLogs([
      log("delta-2", "opencode", 2, {
        type: "message.part.delta",
        properties: { partID: "part-1", delta: "world" },
      }),
      log("updated", "opencode", 3, {
        type: "message.part.updated",
        properties: { part: { id: "part-1", type: "text" } },
      }),
      log("delta-1", "opencode", 1, {
        type: "message.part.delta",
        properties: { partID: "part-1", delta: "Hello " },
      }),
    ]);

    expect(result.gate).toEqual({ total: 3, ok: 3, bad: 0, passed: true });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.kind).toBe("text");
    expect(result.items[0]?.text).toBe("Hello world");
    expect(result.items[0]?.recId).toBe("delta-1");
    expect(result.items[0]?.coveredRecIds).toEqual(["delta-2", "updated"]);
  });

  test("enriches opencode tool pairs from tool parts without orphaning calls", () => {
    const result = normalizeSessionLogs([
      log("tool-start", "opencode", 1, {
        type: "tool_start",
        toolCallId: "call_1",
        toolName: "tool",
        args: {},
      }),
      log("tool-pending", "opencode", 2, {
        type: "message.part.updated",
        properties: {
          part: {
            id: "part_1",
            type: "tool",
            tool: "task_action",
            callID: "call_1",
            state: {
              status: "pending",
              input: { action: "create", task: "Investigate Project Alpha" },
            },
          },
        },
      }),
      log("tool-completed", "opencode", 3, {
        type: "message.part.updated",
        properties: {
          part: {
            id: "part_1",
            type: "tool",
            tool: "task_action",
            callID: "call_1",
            state: {
              status: "completed",
              input: { action: "create", task: "Investigate Project Alpha" },
              output: "created",
            },
          },
        },
      }),
      log("tool-end", "opencode", 4, {
        type: "tool_end",
        toolCallId: "call_1",
        toolName: "tool",
        result: "created",
      }),
    ]);

    expect(result.items.map((item) => item.kind)).toEqual(["tool_call", "tool_result"]);
    expect(result.items[0]?.tool).toEqual({
      id: "call_1",
      name: "task_action",
      input: { action: "create", task: "Investigate Project Alpha" },
    });
    expect(result.items[0]?.coveredRecIds).toEqual(["tool-pending", "tool-completed"]);
    expect(result.items[1]?.result).toEqual({
      id: "call_1",
      payload: "created",
      isError: false,
    });
    expect(result.pairing).toEqual(
      expect.objectContaining({ paired: 1, orphanCalls: [], orphanResults: [] }),
    );
  });

  test("pairs codex started and completed tool events by item id", () => {
    const result = normalizeSessionLogs([
      log("start", "codex", 1, {
        type: "item.started",
        item: { id: "item-1", type: "command_execution", command: "pwd" },
      }),
      log("done", "codex", 2, {
        type: "item.completed",
        item: {
          id: "item-1",
          type: "command_execution",
          aggregated_output: "/tmp\n",
          exit_code: 0,
        },
      }),
    ]);

    expect(result.items.map((item) => item.kind)).toEqual(["tool_call", "tool_result"]);
    expect(result.pairing.paired).toBe(1);
    expect(result.pairing.orphanCalls).toEqual([]);
    expect(result.pairing.orphanResults).toEqual([]);
  });

  test("coalesces live codex message deltas across upload batch line resets", () => {
    const result = normalizeSessionLogs([
      log(
        "start",
        "codex",
        0,
        {
          type: "item.started",
          item: { id: "msg-1", type: "agent_message", text: "" },
        },
        "2026-09-09T00:00:17.565Z",
      ),
      log(
        "delta-2",
        "codex",
        0,
        { type: "message.delta", item_id: "msg-1", delta: "world" },
        "2026-09-09T00:00:22.615Z",
      ),
      log(
        "delta-1",
        "codex",
        1,
        { type: "message.delta", item_id: "msg-1", delta: "Hello " },
        "2026-09-09T00:00:17.565Z",
      ),
    ]);

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      kind: "text",
      role: "assistant",
      text: "Hello world",
      recId: "delta-1",
      coveredRecIds: ["delta-2"],
    });
  });

  test("replaces codex deltas with the completed message without duplicating it", () => {
    const result = normalizeSessionLogs([
      log("start", "codex", 0, {
        type: "item.started",
        item: { id: "msg-1", type: "agent_message", text: "" },
      }),
      log("delta-1", "codex", 1, {
        type: "message.delta",
        item_id: "msg-1",
        delta: "Draft",
      }),
      log("delta-2", "codex", 2, {
        type: "message.delta",
        item_id: "msg-1",
        delta: " response",
      }),
      log("done", "codex", 3, {
        type: "item.completed",
        item: { id: "msg-1", type: "agent_message", text: "Final response" },
      }),
    ]);

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      kind: "text",
      role: "assistant",
      text: "Final response",
      recId: "delta-1",
      coveredRecIds: ["delta-2", "done"],
    });
  });

  test("keeps repeated codex item ids separate across sessions", () => {
    const first = log("first", "codex", 1, {
      type: "message.delta",
      item_id: "msg-1",
      delta: "First session",
    });
    const second = {
      ...log("second", "codex", 1, {
        type: "message.delta",
        item_id: "msg-1",
        delta: "Second session",
      }),
      sessionId: "session-2",
      iteration: 2,
    };
    const result = normalizeSessionLogs([first, second]);

    expect(result.items.map((item) => item.text)).toEqual(["First session", "Second session"]);
  });

  test("pairs production-shaped codex MCP calls and preserves failed status", () => {
    const result = normalizeSessionLogs([
      log("start", "codex", 1, {
        type: "item.started",
        item: {
          id: "exec-1",
          type: "mcp_tool_call",
          server: "agent-swarm",
          tool: "store-progress",
          arguments: { status: "completed" },
          status: "inProgress",
          result: null,
          error: null,
        },
      }),
      log("done", "codex", 2, {
        type: "item.completed",
        item: {
          id: "exec-1",
          type: "mcp_tool_call",
          server: "agent-swarm",
          tool: "store-progress",
          arguments: { status: "completed" },
          status: "failed",
          result: { content: [{ type: "text", text: "Input validation error" }] },
          error: null,
        },
      }),
    ]);

    expect(result.items.map((item) => item.kind)).toEqual(["tool_call", "tool_result"]);
    expect(result.items[1]?.result).toMatchObject({ id: "exec-1", isError: true });
    expect(result.pairing).toEqual(
      expect.objectContaining({ paired: 1, orphanCalls: [], orphanResults: [] }),
    );
  });

  test("extracts a completed Claude foreground Agent run from its paired result", () => {
    const runs = extractSubagentRuns([
      log("spawn", "claude", 1, {
        type: "assistant",
        timestamp: "2026-06-01T10:00:00.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_agent_1",
              name: "Agent",
              input: {
                description: "Inspect parser fixtures",
                prompt: "Find the relevant raw lifecycle shapes",
                subagent_type: "researcher",
              },
            },
          ],
        },
      }),
      log("result", "claude", 2, {
        type: "user",
        timestamp: "2026-06-01T10:00:03.500Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_agent_1",
              content: [{ type: "text", text: "Found three lifecycle shapes." }],
            },
          ],
        },
      }),
    ]);

    expect(runs).toEqual([
      {
        id: "toolu_agent_1",
        provider: "claude",
        label: "Inspect parser fixtures",
        agentType: "researcher",
        input: "Find the relevant raw lifecycle shapes",
        outcome: "Found three lifecycle shapes.",
        status: "completed",
        startedAt: "2026-06-01T10:00:00.000Z",
        finishedAt: "2026-06-01T10:00:03.500Z",
        durationMs: 3_500,
        background: false,
        sourceRecordIds: ["spawn", "result"],
      },
    ]);
  });

  test("correlates Claude background completion by task id and ignores its launch ack", () => {
    const runs = extractSubagentRuns([
      log("background-spawn", "claude", 1, {
        type: "assistant",
        timestamp: "2026-06-01T10:02:00.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_background_1",
              name: "Agent",
              input: {
                description: "Audit in background",
                prompt: "Inspect all lifecycle states",
                subagent_type: "auditor",
                run_in_background: true,
              },
            },
          ],
        },
      }),
      log(
        "background-started",
        "claude",
        2,
        {
          type: "system",
          subtype: "task_started",
          task_id: "child-task-1",
          tool_use_id: "toolu_background_1",
          task_type: "local_agent",
        },
        "2026-06-01T10:02:01.000Z",
      ),
      log(
        "launch-ack",
        "claude",
        3,
        {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_background_1",
                content: "Agent launched successfully.",
              },
            ],
          },
        },
        "2026-06-01T10:02:02.000Z",
      ),
      log(
        "background-done",
        "claude",
        4,
        {
          type: "system",
          subtype: "task_notification",
          task_id: "child-task-1",
          status: "completed",
          summary: "The audit passed.",
        },
        "2026-06-01T10:02:08.000Z",
      ),
    ]);

    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual(
      expect.objectContaining({
        id: "toolu_background_1",
        childId: "child-task-1",
        status: "completed",
        background: true,
        outcome: "The audit passed.",
        startedAt: "2026-06-01T10:02:00.000Z",
        finishedAt: "2026-06-01T10:02:08.000Z",
        durationMs: 8_000,
        sourceRecordIds: expect.arrayContaining([
          "background-spawn",
          "background-started",
          "launch-ack",
          "background-done",
        ]),
      }),
    );
    expect(runs[0]?.outcome).not.toContain("launched successfully");
  });

  test("merges duplicate OpenCode task states and trusts terminal fields", () => {
    const exactStart = Date.parse("2026-06-01T10:03:00.250Z");
    const exactEnd = Date.parse("2026-06-01T10:03:04.750Z");
    const runs = extractSubagentRuns([
      log(
        "oc-tool-start",
        "opencode",
        1,
        { type: "tool_start", toolCallId: "call_task_1", toolName: "task", args: {} },
        "2026-06-01T10:02:59.000Z",
      ),
      log(
        "oc-pending",
        "opencode",
        2,
        {
          type: "message.part.updated",
          properties: {
            part: {
              type: "tool",
              tool: "task",
              callID: "call_task_1",
              state: {
                status: "pending",
                input: { description: "Draft label", prompt: "Draft prompt" },
              },
            },
          },
        },
        "2026-06-01T10:03:01.000Z",
      ),
      log(
        "oc-running",
        "opencode",
        3,
        {
          type: "message.part.updated",
          properties: {
            part: {
              type: "tool",
              tool: "task",
              callID: "call_task_1",
              state: {
                status: "running",
                input: { description: "Draft label", prompt: "Draft prompt" },
              },
            },
          },
        },
        "2026-06-01T10:03:02.000Z",
      ),
      log(
        "oc-completed",
        "opencode",
        4,
        {
          type: "message.part.updated",
          properties: {
            part: {
              type: "tool",
              tool: "task",
              callID: "call_task_1",
              state: {
                status: "completed",
                input: {
                  description: "Final label",
                  prompt: "Final prompt",
                  subagent_type: "general",
                },
                output: "Final child outcome",
                metadata: { sessionId: "ses_child_1" },
                time: { start: exactStart, end: exactEnd },
              },
            },
          },
        },
        "2026-06-01T10:03:05.000Z",
      ),
      log(
        "oc-late-pending",
        "opencode",
        5,
        {
          type: "message.part.updated",
          properties: {
            part: {
              type: "tool",
              tool: "task",
              callID: "call_task_1",
              state: {
                status: "pending",
                input: { description: "Stale label", prompt: "Stale prompt" },
                time: { start: Date.parse("2026-06-01T10:03:01.000Z") },
              },
            },
          },
        },
        "2026-06-01T10:03:05.500Z",
      ),
      log(
        "oc-tool-end",
        "opencode",
        6,
        {
          type: "tool_end",
          toolCallId: "call_task_1",
          toolName: "task",
          result: "Duplicate generic result",
        },
        "2026-06-01T10:03:06.000Z",
      ),
    ]);

    expect(runs).toEqual([
      {
        id: "call_task_1",
        provider: "opencode",
        label: "Final label",
        agentType: "general",
        input: "Final prompt",
        outcome: "Final child outcome",
        status: "completed",
        startedAt: "2026-06-01T10:03:00.250Z",
        finishedAt: "2026-06-01T10:03:04.750Z",
        durationMs: 4_500,
        background: false,
        childId: "ses_child_1",
        sourceRecordIds: [
          "oc-pending",
          "oc-running",
          "oc-completed",
          "oc-late-pending",
          "oc-tool-start",
          "oc-tool-end",
        ],
      },
    ]);
  });

  // Claude's arg names, which `classifyTool` reads the row's target from.
  test.each([
    ["read", { path: "/repo/a.ts" }, "Read", { path: "/repo/a.ts" }],
    ["edit", { path: "/repo/a.ts" }, "Edit", { path: "/repo/a.ts" }],
    ["write", { path: "/repo/a.ts", fileText: "x" }, "Write", { path: "/repo/a.ts" }],
    ["glob", { globPattern: "**/*.ts", targetDirectory: "/repo" }, "Glob", { pattern: "**/*.ts" }],
    ["grep", { pattern: "foo" }, "Grep", { pattern: "foo" }],
    ["shell", { command: "ls" }, "Bash", { command: "ls" }],
  ])("cursor %s keeps the target the viewer shows", (name, args, toolName, input) => {
    const event = { type: "tool_call", call_id: "c1", name, status: "running", args };
    const { items } = normalizeSessionLogs([log("l0", "cursor", 0, event)]);
    expect(items[0]?.tool).toMatchObject({ name: toolName, input });
  });

  test.each(["cursor", "grok"])("%s: one reasoning row per uninterrupted thinking run", (cli) => {
    const base = { agent_id: "a", run_id: "r" };
    const think = (text: string) => ({ ...base, type: "thinking", text });
    const events = [
      think("The"),
      think(" user"),
      think("\n\n"),
      // Neither adds a row, so neither ends the run.
      { ...base, type: "thinking", text: "", thinking_duration_ms: 12 },
      { ...base, type: "usage", usage: { inputTokens: 1, outputTokens: 1 } },
      think("wants"),
      { ...base, type: "tool_call", call_id: "c1", name: "shell", status: "running", args: {} },
      think("Next"),
      {
        ...base,
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "Done" }] },
      },
      think("After"),
    ];
    const { items } = normalizeSessionLogs(events.map((e, i) => log(`l${i}`, cli, i, e)));
    expect(items.map((item) => [item.kind, item.text])).toEqual([
      ["reasoning", "The user\n\nwants"],
      ["tool_call", undefined],
      ["reasoning", "Next"],
      ["text", "Done"],
      ["reasoning", "After"],
    ]);
    expect(items[0]).toMatchObject({ recId: "l0", coveredRecIds: ["l1", "l2", "l5"] });
  });
});

// Exercise both deployed viewers with the exact production advisory and controls.
describe.each([
  ["dashboard", normalizeSessionLogs],
  ["evals", normalizeEvalLogs],
] as const)("%s Codex advisory classification", (_viewer, normalize) => {
  const advisory =
    "Skill descriptions were shortened to fit the skills context budget. Codex can still see every skill, but some descriptions are shorter. Disable unused skills or plugins to leave more room for the rest.";

  test.each([
    false,
    true,
  ])("keeps the advisory visible as a notice (after output: %s)", (afterOutput) => {
    const rows = afterOutput
      ? [
          log("text", "codex", 1, {
            type: "item.completed",
            item: { type: "agent_message", text: "Working" },
          }),
        ]
      : [];
    rows.push(
      log("notice", "codex", 2, {
        type: "item.completed",
        item: { id: "item_0", type: "error", message: advisory },
      }),
    );
    const item = normalize(rows).items.at(-1);
    expect(item?.kind).toBe("lifecycle");
    expect(item?.meta).toMatchObject({ type: "codex_notice", output: advisory, isError: false });
  });

  test.each([
    `${advisory} Fatal startup failure.`,
    undefined,
  ])("preserves unknown error messages: %s", (message) => {
    const item = normalize([
      log("error", "codex", 1, {
        type: "item.completed",
        item: { id: "item_0", type: "error", message },
      }),
    ]).items[0];
    expect(item?.kind).toBe("result");
    expect(item?.meta).toMatchObject({ type: "codex_error", isError: true });
  });
});

describe("per-call usage", () => {
  const claudeUsage = {
    input_tokens: 6,
    cache_read_input_tokens: 90_000,
    cache_creation_input_tokens: 684,
    output_tokens: 120,
  };
  function claudeLine(
    id: string,
    line: number,
    messageId: string,
    block: unknown,
    extra: Record<string, unknown> = {},
  ) {
    return log(id, "claude", line, {
      type: "assistant",
      message: { id: messageId, role: "assistant", content: [block], usage: claudeUsage },
      ...extra,
    });
  }
  const usages = (logs: SessionLogRecord[]) =>
    normalizeSessionLogs(logs)
      .items.filter((item) => item.kind === "call_usage")
      .map((item) => item.usage);

  test("claude: one call_usage per message.id, not per content-block line", () => {
    const result = usages([
      claudeLine("a1", 1, "msg_1", { type: "thinking", thinking: "" }),
      claudeLine("a2", 2, "msg_1", { type: "text", text: "Looking." }),
      claudeLine("a3", 3, "msg_1", { type: "tool_use", id: "t1", name: "Read", input: {} }),
      claudeLine(
        "s1",
        4,
        "msg_2",
        { type: "text", text: "sub" },
        {
          parent_tool_use_id: "toolu_agent",
        },
      ),
    ]);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      callId: "msg_1",
      promptTokens: 90_690,
      cacheReadTokens: 90_000,
      cacheWriteTokens: 684,
      uncachedInputTokens: 6,
      outputTokens: 120,
      sidechain: false,
      harness: "claude",
      reportedAt: "start",
    });
    expect(result[1]).toMatchObject({ callId: "msg_2", sidechain: true });
    expect(cacheHitRatio(result[0]!)).toBeCloseTo(90_000 / 90_690);
  });

  test("codex: context.updated input_tokens already includes cached tokens", () => {
    const result = usages([
      log("c1", "codex", 1, {
        type: "context.updated",
        usage: {
          input_tokens: 49_300,
          cached_input_tokens: 12_000,
          cache_write_input_tokens: 0,
          output_tokens: 300,
          reasoning_output_tokens: 40,
        },
        contextWindow: 272_000,
      }),
    ]);
    expect(result).toEqual([
      {
        callId: "c1",
        promptTokens: 49_300,
        cacheReadTokens: 12_000,
        cacheWriteTokens: 0,
        uncachedInputTokens: 37_300,
        outputTokens: 300,
        reasoningTokens: 40,
        sidechain: false,
        harness: "codex",
        reportedAt: "end",
      },
    ]);
    expect(cacheHitRatio(result[0]!)).toBeCloseTo(12_000 / 49_300);
  });

  test("opencode: session.step.ended input excludes cache", () => {
    const result = usages([
      log("o1", "opencode", 1, {
        type: "session.step.ended",
        data: {
          sessionID: "ses_1",
          tokens: { input: 200, output: 50, reasoning: 5, cache: { read: 9_000, write: 800 } },
        },
      }),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      promptTokens: 10_000,
      cacheReadTokens: 9_000,
      cacheWriteTokens: 800,
      uncachedInputTokens: 200,
      harness: "opencode",
      reportedAt: "end",
    });
    expect(cacheHitRatio(result[0]!)).toBeCloseTo(0.9);
  });

  test("pi: the adapter's call_usage line", () => {
    const result = usages([
      log("p1", "pi", 1, {
        type: "call_usage",
        harness: "pi",
        usage: { input: 100, cacheRead: 300, cacheWrite: 100, output: 20, reasoning: 0 },
      }),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      promptTokens: 500,
      cacheReadTokens: 300,
      harness: "pi",
      reportedAt: "start",
    });
    expect(cacheHitRatio(result[0]!)).toBeCloseTo(0.6);
  });

  test("session totals: Σ read / Σ prompt, and no-cache sessions say so", () => {
    const totals = sumItemCallUsage(
      normalizeSessionLogs([
        claudeLine("a1", 1, "msg_1", { type: "text", text: "one" }),
        claudeLine("a2", 2, "msg_2", { type: "text", text: "two" }),
      ]).items,
    );
    expect(totals).toMatchObject({
      calls: 2,
      promptTokens: 181_380,
      cacheReadTokens: 180_000,
      cacheReported: true,
    });
    expect(totals?.ratio).toBeCloseTo(180_000 / 181_380);

    const uncached = sumItemCallUsage(
      normalizeSessionLogs([
        log("o1", "opencode", 1, {
          type: "session.step.ended",
          data: { tokens: { input: 500, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } },
        }),
      ]).items,
    );
    expect(uncached).toMatchObject({ calls: 1, cacheReported: false, ratio: 0 });
    expect(sumItemCallUsage([])).toBeNull();
  });
});

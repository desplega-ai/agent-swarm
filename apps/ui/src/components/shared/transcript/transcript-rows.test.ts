import { describe, expect, mock, test } from "bun:test";
import type { AgentTask, SteeringMessage } from "../../../api/types";
import type { ParsedMessage } from "../../../logs-parser";

// The root-level test run cannot resolve ui's `@/` alias (same pattern as
// review-ack.test.tsx). Utils map to the real module; the log viewer (a deep
// `@/` graph) is stubbed down to the tool classification the rows need.
mock.module("@/lib/utils", () => require("../../../lib/utils"));
mock.module("@/lib/auto-review", () => require("../../../lib/auto-review"));
mock.module("@/components/shared/session-log-viewer", () => ({
  classifyTool: (name: string) => ({
    kind: name === "Bash" ? "bash" : "file",
    name: name === "Bash" ? "bash" : name,
    server: "",
    title: name,
    detail: "",
  }),
}));

const {
  buildTranscriptRows,

  foldedTurnRows,
  pagedRows,

  TRANSCRIPT_PAGE_ROWS,
} = await import("./transcript-rows");

let seq = 0;
function msg(
  role: ParsedMessage["role"],
  content: ParsedMessage["content"],
  extra: Partial<ParsedMessage> = {},
): ParsedMessage {
  seq += 1;
  return {
    id: `m${seq}`,
    role,
    content,
    iteration: 1,
    timestamp: `2026-10-30T10:00:${String(seq).padStart(2, "0")}Z`,
    ...extra,
  };
}

describe("buildTranscriptRows", () => {
  test("folds a run of tool calls between two messages into one work row", () => {
    const messages = [
      msg("user", [{ type: "text", text: "expanded prompt" }]),
      msg("assistant", [{ type: "text", text: "Looking." }]),
      msg("assistant", [
        { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } },
        { type: "tool_use", id: "t2", name: "Bash", input: { command: "ls" } },
      ]),
      msg("user", [
        { type: "tool_result", tool_use_id: "t1", content: "ok" },
        { type: "tool_result", tool_use_id: "t2", content: "boom", isError: true },
      ]),
      msg("assistant", [{ type: "text", text: "Done." }]),
    ];
    const rows = buildTranscriptRows({ messages });
    expect(rows.map((r) => r.kind)).toEqual(["assistant", "work", "assistant"]);
    const work = rows[1];
    if (work.kind !== "work") throw new Error("expected a work row");
    expect(work.entries.map((e) => (e.kind === "tool" ? e.status : e.kind))).toEqual([
      "done",
      "error",
    ]);
    // The details panel's data: the raw input, the result's text, and the
    // time from the call's log line to the result's (one second apart here).
    expect(work.entries[1]).toMatchObject({
      input: { command: "ls" },
      output: "boom",
      durationMs: 1000,
    });
  });
});

describe("foldedTurnRows", () => {
  test("closed, keeps only the agent's last message in view", () => {
    const rows = buildTranscriptRows({
      messages: [
        msg("assistant", [{ type: "text", text: "first" }]),
        msg("assistant", [{ type: "text", text: "last" }]),
        msg("assistant", [{ type: "tool_use", id: "t3", name: "Read", input: {} }]),
      ],
    });
    expect(
      foldedTurnRows(rows, false).map((r) => (r.kind === "assistant" ? r.text : r.kind)),
    ).toEqual(["last"]);
  });

  test("closed, steering stays visible after delivery and acknowledgement", () => {
    const rows = buildTranscriptRows({
      messages: [msg("assistant", [{ type: "text", text: "last" }])],
      steering: [
        {
          id: "w",
          body: "w",
          status: "pending",
          createdAt: "2026-10-30T09:00:00Z",
        } as SteeringMessage,
        ...(["delivered", "handled", "promoted", "cancelled"] as const).map(
          (status) =>
            ({
              id: status,
              body: status,
              status,
              createdAt: "2026-10-30T09:00:00Z",
              deliveredAt: "2026-10-30T10:00:05Z",
            }) as SteeringMessage,
        ),
      ],
    });
    expect(foldedTurnRows(rows, false).filter((r) => r.kind === "steer")).toHaveLength(5);
  });
});

describe("a long session with delegations", () => {
  const start = Date.parse("2026-10-30T09:00:00Z");
  const at = (i: number) => new Date(start + i * 1000).toISOString();
  // 600 turns of prose plus a tool call: 1,200 rows, 600 tool calls.
  const messages: ParsedMessage[] = [];
  for (let i = 0; i < 600; i++) {
    messages.push({
      id: `a${i}`,
      role: "assistant",
      content: [{ type: "text", text: `Step ${i}.` }],
      iteration: 1,
      timestamp: at(2 * i),
    });
    messages.push({
      id: `t${i}`,
      role: "assistant",
      content: [{ type: "tool_use", id: `tu${i}`, name: "Bash", input: { command: `step ${i}` } }],
      iteration: 1,
      timestamp: at(2 * i + 1),
    });
  }
  const child = (id: string, second: number) =>
    ({ id, task: `Child ${id}`, status: "completed", createdAt: at(second) }) as AgentTask;
  const children = [child("c1", 100.5), child("c2", 600.5), child("c3", 1100.5)].map((task) => ({
    task,
    agentName: "Worker",
  }));
  const rows = buildTranscriptRows({ messages, children });

  test("shows the newest page, and each page reaches further back", () => {
    const first = pagedRows(rows, TRANSCRIPT_PAGE_ROWS);
    expect(first.shown).toHaveLength(TRANSCRIPT_PAGE_ROWS);
    expect(first.hidden).toBe(1003);
    expect(first.shown.at(-1)).toBe(rows.at(-1));
    const all = pagedRows(rows, TRANSCRIPT_PAGE_ROWS * 7);
    expect(all.hidden).toBe(0);
    expect(all.shown).toBe(rows);
  });
});

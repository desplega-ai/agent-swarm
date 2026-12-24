import { describe, expect, test } from "bun:test";
import { extensionSenderLine } from "@desplega/extensions/runtime-operations";
import { matchSimilarTask } from "../tools/task-dedup";
import type { AgentTask } from "../types";

// Every task an extension sends starts with the same sender line. The duplicate check must
// compare the work itself, or two unrelated short tasks to one worker look like duplicates.
const sender = extensionSenderLine({
  name: "digest",
  extensionId: "11111111-2222-3333-4444-555555555555",
  version: 2,
});
const sent = (text: string) => `${sender}\n\n${text}`;
const existing = (text: string) =>
  ({ id: crypto.randomUUID(), task: sent(text), agentId: "worker-1" }) as AgentTask;

describe("duplicate check of extension tasks", () => {
  test("two unrelated tasks to one worker are not duplicates", () => {
    expect(
      matchSimilarTask(existing("Summarize the open pull requests"), {
        taskDescription: sent("Rotate the staging database password"),
        targetAgentId: "worker-1",
      }),
    ).toBeNull();
  });

  test("two identical tasks still are", () => {
    expect(
      matchSimilarTask(existing("Summarize the open pull requests"), {
        taskDescription: sent("Summarize the open pull requests"),
        targetAgentId: "worker-1",
      }),
    ).not.toBeNull();
  });
});

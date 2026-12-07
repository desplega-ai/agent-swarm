import { describe, expect, test } from "bun:test";
import type { AgentTask, AgentTaskStatus } from "../api/types";
import { deriveSessionStatus } from "./session-status";

function task(
  id: string,
  status: AgentTaskStatus,
  lastUpdatedAt = "2026-09-25T10:00:00Z",
): AgentTask {
  return { id, status, lastUpdatedAt, createdAt: lastUpdatedAt } as AgentTask;
}

describe("deriveSessionStatus", () => {
  test("a failed root with live children reads in_progress, not failed", () => {
    const root = task("root", "failed");
    const chain = [root, task("a", "in_progress"), task("b", "pending"), task("c", "completed")];
    expect(deriveSessionStatus(root, chain)).toEqual({ status: "in_progress", failedCount: 1 });
  });

  test("all terminal: the most recently updated task wins", () => {
    const root = task("root", "failed", "2026-09-25T10:00:00Z");
    const retry = task("retry", "completed", "2026-09-25T11:00:00Z");
    expect(deriveSessionStatus(root, [root, retry])).toEqual({
      status: "completed",
      failedCount: 1,
    });
  });

  test("a lone failed root stays failed", () => {
    const root = task("root", "failed");
    expect(deriveSessionStatus(root, [])).toEqual({ status: "failed", failedCount: 1 });
  });
});

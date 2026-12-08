import { describe, expect, test } from "bun:test";
import type { AgentTaskStatus } from "@/api/types";
import {
  anyAgentComposerTarget,
  canSteerSessionTask,
  canSteerTask,
  sessionComposerTarget,
} from "./task-steer";

const STATUSES: AgentTaskStatus[] = [
  "draft",
  "backlog",
  "unassigned",
  "offered",
  "reviewing",
  "pending",
  "in_progress",
  "paused",
  "completed",
  "failed",
  "cancelled",
  "superseded",
];

describe("canSteerTask (task page)", () => {
  test("steers a running, queued or paused task of any assignee", () => {
    const steerable = STATUSES.filter((status) => canSteerTask({ status }));
    expect(steerable).toEqual(["pending", "in_progress", "paused"]);
  });
});

describe("canSteerSessionTask (Sessions)", () => {
  test("steers only a running or queued lead task", () => {
    const steerable = STATUSES.filter((status) =>
      canSteerSessionTask({ status, isLeadTask: true }),
    );
    expect(steerable).toEqual(["pending", "in_progress"]);
  });

  test("never steers a worker task or a missing task", () => {
    for (const status of STATUSES) {
      expect(canSteerSessionTask({ status, isLeadTask: false })).toBe(false);
      expect(canSteerSessionTask({ status })).toBe(false);
    }
    expect(canSteerSessionTask(null)).toBe(false);
    expect(canSteerSessionTask(undefined)).toBe(false);
  });
});

describe("sessionComposerTarget", () => {
  const lead = (
    id: string,
    status: AgentTaskStatus,
    createdAt: string,
    parentTaskId?: string,
    dispatchedByTaskId?: string,
  ) => ({
    id,
    status,
    isLeadTask: true,
    createdAt,
    parentTaskId,
    dispatchedByTaskId,
  });
  const worker = (
    id: string,
    status: AgentTaskStatus,
    createdAt: string,
    parentTaskId?: string,
    dispatchedByTaskId?: string,
  ) => ({
    id,
    status,
    isLeadTask: false,
    createdAt,
    parentTaskId,
    dispatchedByTaskId,
  });

  test("a running lead turn wins over a newer delegated worker task", () => {
    const chain = [
      lead("root", "completed", "2026-10-30 09:00:00"),
      lead("turn-2", "in_progress", "2026-10-30 09:05:00", "root"),
      worker("child", "in_progress", "2026-10-30 09:06:00", "turn-2"),
    ];
    expect(sessionComposerTarget(chain, "root")?.id).toBe("turn-2");
  });

  test("with nothing live, the newest lead task is the follow-up parent", () => {
    const chain = [
      lead("root", "completed", "2026-10-30 09:00:00"),
      lead("turn-2", "completed", "2026-10-30 09:05:00", "root"),
      worker("child", "completed", "2026-10-30 09:06:00", "turn-2"),
    ];
    expect(sessionComposerTarget(chain, "root")?.id).toBe("turn-2");
  });

  test("ignores a newer foreign dispatched lead task (new root or other session)", () => {
    const base = [
      lead("root", "completed", "2026-10-30 09:00:00"),
      lead("turn-2", "completed", "2026-10-30 09:05:00", "root"),
      lead("foreign-root", "completed", "2026-10-30 09:06:00", undefined, "turn-2"),
    ];
    expect(sessionComposerTarget(base, "root")?.id).toBe("turn-2");

    const withLiveForeign = [
      ...base,
      lead("foreign-live", "in_progress", "2026-10-30 09:07:00", "other-root", "turn-2"),
      lead("foreign-child", "in_progress", "2026-10-30 09:08:00", "foreign-root", "turn-2"),
    ];
    expect(sessionComposerTarget(withLiveForeign, "root")?.id).toBe("turn-2");
  });
});

describe("the any-agent rule (an app page's session)", () => {
  const appTask = (
    id: string,
    status: AgentTaskStatus,
    createdAt: string,
    parentTaskId?: string,
    dispatchedByTaskId?: string,
  ) => ({
    id,
    status,
    createdAt,
    parentTaskId,
    dispatchedByTaskId,
    source: "api" as const,
    taskType: undefined as string | undefined,
  });
  const review = (
    id: string,
    status: AgentTaskStatus,
    createdAt: string,
    parentTaskId?: string,
  ) => ({
    ...appTask(id, status, createdAt, parentTaskId),
    source: "system" as const,
    taskType: "follow-up",
  });

  test("the newest unfinished task is the target, whatever agent runs it", () => {
    const chain = [
      appTask("root", "completed", "2026-10-30 09:00:00"),
      appTask("worker", "in_progress", "2026-10-30 09:05:00", "root"),
      appTask("done", "completed", "2026-10-30 09:06:00", "worker"),
    ];
    expect(anyAgentComposerTarget(chain, "root")?.id).toBe("worker");
  });

  test("a Lead review is neither steered nor chained under", () => {
    const chain = [
      appTask("root", "completed", "2026-10-30 09:00:00"),
      review("review", "in_progress", "2026-10-30 09:06:00", "root"),
    ];
    expect(anyAgentComposerTarget(chain, "root")?.id).toBe("root");
    expect(
      anyAgentComposerTarget([review("only", "in_progress", "2026-10-30 09:06:00")], "only")?.id,
    ).toBe("only");
  });

  test("ignores a newer foreign dispatched task while keeping same-session continuations", () => {
    const chain = [
      appTask("root", "completed", "2026-10-30 09:00:00"),
      appTask("worker-1", "completed", "2026-10-30 09:01:00", "root", "root"),
      appTask("worker-2", "completed", "2026-10-30 09:05:00", "worker-1", "root"),
      appTask("foreign-root", "in_progress", "2026-10-30 09:06:00", undefined, "worker-2"),
      appTask("foreign-child", "in_progress", "2026-10-30 09:07:00", "other-root", "worker-2"),
    ];
    expect(anyAgentComposerTarget(chain, "root")?.id).toBe("worker-2");
  });
});

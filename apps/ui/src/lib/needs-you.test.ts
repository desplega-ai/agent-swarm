import { describe, expect, test } from "bun:test";
import type { AgentTask, ApprovalRequestSummary, SessionListItem } from "../api/types";
import { needsYouCount, needsYouItems } from "./needs-you";

function session(id: string, extra: Partial<SessionListItem> = {}): SessionListItem {
  return {
    root: { id, task: `session ${id}` } as AgentTask,
    chainTaskCount: 1,
    lastActivityAt: "2026-11-04T10:00:00Z",
    latestStatus: "in_progress",
    readState: "read",
    needsYou: true,
    ...extra,
  };
}

function approval(id: string, sourceTaskId: string | null = null): ApprovalRequestSummary {
  return { id, title: `approval ${id}`, sourceTaskId } as ApprovalRequestSummary;
}

describe("needsYouItems", () => {
  test("an approval the viewer cannot answer is not listed or counted", () => {
    const items = needsYouItems({
      approvals: [
        { ...approval("mine", "root-1"), viewerCanRespond: true },
        { ...approval("theirs", "root-2"), viewerCanRespond: false },
        approval("older-server"),
      ],
      sessions: [session("root-1"), session("root-2")],
      credentials: [],
    });
    expect(items.approvals.map((a) => a.id)).toEqual(["mine", "older-server"]);
    // root-2 needs you only for the approval the viewer cannot answer.
    expect(items.sessions).toEqual([]);
    expect(needsYouCount(items)).toBe(2);
  });
});

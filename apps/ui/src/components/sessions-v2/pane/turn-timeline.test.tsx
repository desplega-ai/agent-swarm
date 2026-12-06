import { expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AgentTask, SessionApproval } from "../../../api/types";

// Resolve the UI alias for the real turn model; stub child views and data hooks.
mock.module("@/lib/utils", () => require("../../../lib/utils"));
mock.module("@/lib/session-turns", () => require("../../../lib/session-turns"));
mock.module("@/lib/task-activity", () => require("../../../lib/task-activity"));
mock.module("@/lib/agent-name", () => ({ agentName: () => "Lead" }));
mock.module("@/lib/chat-width", () => ({ CHAT_COLUMN: "" }));
mock.module("@/api/hooks/use-agents", () => ({ useAgents: () => ({ data: [] }) }));
mock.module("@/components/sessions/task-card", () => ({ TaskCard: () => null }));
mock.module("@/components/shared/empty-state", () => ({ EmptyState: () => null }));
mock.module("@/components/shared/user-avatar", () => ({ UserAvatar: () => null }));
mock.module("@/components/ui/button", () => ({
  Button: ({ children }: { children: ReactNode }) => <button type="button">{children}</button>,
}));
mock.module("@/components/shared/animated-reveal", () => ({
  AnimatedReveal: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
mock.module("./use-step-blocks", () => ({
  useStepBlocks: () => ({ isOpen: () => false, toggle: () => {} }),
}));
mock.module("./person-bubble", () => ({ PersonBubble: () => null }));
mock.module("./internal-line", () => ({ InternalLine: () => null }));
mock.module("./deferral-line", () => ({ DeferralLine: () => null, DeferralGroup: () => null }));
mock.module("./worker-step", () => ({ WorkerStep: () => <div>Worker step</div> }));
mock.module("./worker-summary", () => ({ WorkerSummaryLine: () => null }));
mock.module("./swarm-reply", () => ({
  SwarmReply: ({ task }: { task: AgentTask }) => <div>{task.output ?? "Working"}</div>,
}));
mock.module("./approval-line", () => ({
  ApprovalLine: ({ approval }: { approval: SessionApproval }) => (
    <section>{approval.title}</section>
  ),
}));

const { TurnTimeline } = await import("./turn-timeline");

function task(id: string, overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id,
    agentId: "lead",
    task: "Answer the request",
    source: "system",
    status: "completed",
    createdAt: "2026-11-07T12:00:00.000Z",
    ...overrides,
  } as AgentTask;
}

test("a lead follow-up answer renders by default, and later work renders after it", () => {
  const root = task("root", { source: "ui", output: "First answer" });
  const chain = [
    root,
    task("w1", {
      parentTaskId: root.id,
      agentId: "worker",
      source: "mcp",
      createdAt: "2026-11-07T12:00:30.000Z",
    }),
    task("f1", {
      parentTaskId: "w1",
      taskType: "follow-up",
      createdAt: "2026-11-07T12:01:00.000Z",
      output: "Approved",
    }),
    // A GitHub review starts more work under the worker's task an hour later.
    task("w2", {
      parentTaskId: "w1",
      agentId: "worker",
      source: "mcp",
      status: "in_progress",
      createdAt: "2026-11-07T13:00:00.000Z",
    }),
  ];
  const html = renderToStaticMarkup(
    <TurnTimeline
      rootTaskId={root.id}
      chain={chain}
      approvals={[]}
      showHandoffs={false}
      typing={[]}
    />,
  );
  const first = html.indexOf("Worker step");
  const last = html.lastIndexOf("Worker step");
  expect(html.indexOf("First answer")).toBeLessThan(first);
  expect(first).toBeLessThan(html.indexOf("Approved"));
  expect(html.indexOf("Approved")).toBeLessThan(last);
});

test("a pending approval of a hidden turn shows above the window", () => {
  const total = 100;
  const chain = Array.from({ length: total }, (_, i) =>
    task(`t${i}`, {
      source: "ui",
      parentTaskId: i === 0 ? undefined : `t${i - 1}`,
      createdAt: new Date(Date.UTC(2026, 10, 7, 12, i)).toISOString(),
      task: `Question ${i}`,
      output: `Answer ${i}`,
    }),
  );
  const approvals = [{ id: "old", sourceTaskId: "t1", title: "Old question" }] as SessionApproval[];
  const html = renderToStaticMarkup(
    <TurnTimeline
      rootTaskId="t0"
      chain={chain}
      approvals={approvals}
      showHandoffs={false}
      typing={[]}
    />,
  );
  expect(html).not.toContain("Answer 1<");
  expect(html).toContain("Old question");
  expect(html.indexOf("Old question")).toBeLessThan(html.indexOf("Show earlier messages"));
});

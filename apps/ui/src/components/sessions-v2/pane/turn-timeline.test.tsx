import { expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AgentTask, SessionApproval } from "../../../api/types";
import { localClockTime } from "../../../lib/session-turns";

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
mock.module("./worker-step", () => ({ WorkerStep: () => <div>Worker step</div> }));
mock.module("./worker-summary", () => ({ WorkerSummaryLine: () => null }));
mock.module("./swarm-reply", () => ({
  SwarmReply: ({ task, waits }: { task: AgentTask; waits?: ReactNode }) => (
    <div data-slot="reply">
      {waits}
      {task.output ?? "Working"}
    </div>
  ),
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

test("live deferral renders pulsing line; resumed and multiple waits fold into the next answer", () => {
  const futureUntil = new Date(Date.now() + 12 * 60_000).toISOString();
  const deferredAt = "2026-12-09T15:24:02.670Z";
  const resumedAt = "2026-12-09T15:32:26.328Z";
  const deferred = task("d1", {
    source: "ui",
    createdAt: "2026-12-09T15:23:33.545Z",
    finishedAt: deferredAt,
    deferredAt,
    deferredUntil: futureUntil,
    output: "Waiting on Fast Coder — or today at 17:09 at the latest",
  });
  const worker = task("w1", {
    parentTaskId: deferred.id,
    agentId: "fast-coder",
    source: "mcp",
    createdAt: "2026-12-09T15:23:57.335Z",
    finishedAt: "2026-12-09T15:32:25.942Z",
  });

  // Negative control: no resumed child yet -> pulsing live deferral line renders.
  const liveHtml = renderToStaticMarkup(
    <TurnTimeline
      rootTaskId={deferred.id}
      chain={[deferred, worker]}
      approvals={[]}
      showHandoffs={false}
      typing={[]}
    />,
  );
  expect(liveHtml).toContain('data-slot="deferral-line"');
  expect(liveHtml).toContain('data-slot="live-dot"');
  expect(liveHtml).toContain("motion-safe:animate-pulse");
  expect(liveHtml).toContain("Waiting on Fast Coder · ~12m left");
  expect(liveHtml).not.toContain('data-slot="resumed-wait"');

  // Positive control: wake-up ran -> standalone line disappears, resumed wait folds into next answer.
  const wake = task("r1", {
    parentTaskId: deferred.id,
    source: "schedule",
    taskType: "deferred",
    createdAt: resumedAt,
    finishedAt: "2026-12-09T15:36:49.882Z",
    output: "Resumed answer",
  });
  const resumedHtml = renderToStaticMarkup(
    <TurnTimeline
      rootTaskId={deferred.id}
      chain={[deferred, worker, wake]}
      approvals={[]}
      showHandoffs={false}
      typing={[]}
    />,
  );
  expect(resumedHtml).not.toContain('data-slot="deferral-line"');
  expect(resumedHtml).not.toContain('data-slot="live-dot"');
  expect(resumedHtml).toContain("Worker step");
  expect(resumedHtml).toContain('data-slot="resumed-wait"');
  expect(resumedHtml).toContain(
    `Waited 8m on Fast Coder (${localClockTime(deferredAt)} → ${localClockTime(resumedAt)})`,
  );
  expect(resumedHtml).toContain("Waiting on Fast Coder — or today at 17:09 at the latest");
  expect(resumedHtml).toContain("Resumed answer");

  // Multiple waits in one answer collapse into one "Waited N times · Xm total" step.
  const w1 = task("m1", {
    source: "ui",
    createdAt: "2026-12-09T14:28:00.000Z",
    finishedAt: "2026-12-09T14:29:00.000Z",
    deferredAt: "2026-12-09T14:29:00.000Z",
    deferredUntil: "2026-12-09T15:29:00.000Z",
    output: "Waiting on Picateclas — or today at 16:29 at the latest",
  });
  const w2 = task("m2", {
    parentTaskId: "m1",
    source: "schedule",
    taskType: "deferred",
    createdAt: "2026-12-09T14:31:00.000Z",
    finishedAt: "2026-12-09T14:31:30.000Z",
    deferredAt: "2026-12-09T14:31:30.000Z",
    deferredUntil: "2026-12-09T15:16:30.000Z",
    output: "Waiting on Reviewer — or today at 16:16 at the latest",
  });
  const w3 = task("m3", {
    parentTaskId: "m2",
    source: "schedule",
    taskType: "deferred",
    createdAt: "2026-12-09T14:35:30.000Z",
    finishedAt: "2026-12-09T14:36:00.000Z",
    deferredAt: "2026-12-09T14:36:00.000Z",
    deferredUntil: "2026-12-09T15:36:00.000Z",
    output: "Waiting on Picateclas — or today at 16:36 at the latest",
  });
  const final = task("m4", {
    parentTaskId: "m3",
    source: "schedule",
    taskType: "deferred",
    createdAt: "2026-12-09T14:41:00.000Z",
    finishedAt: "2026-12-09T14:41:30.000Z",
    output: "Final answer",
  });
  const multiHtml = renderToStaticMarkup(
    <TurnTimeline
      rootTaskId="m1"
      chain={[w1, w2, w3, final]}
      approvals={[]}
      showHandoffs={false}
      typing={[]}
    />,
  );
  expect(multiHtml).not.toContain('data-slot="deferral-line"');
  expect(multiHtml).toContain("Waited 3 times · 11m total");
  expect(multiHtml).toContain("Waited 2m on Picateclas");
  expect(multiHtml).toContain("Waited 4m on Reviewer");
  expect(multiHtml).toContain("Waited 5m on Picateclas");
  expect(multiHtml).toContain("Final answer");
});

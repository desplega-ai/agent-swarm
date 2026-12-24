import { expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AgentTask, SessionApproval } from "../../../api/types";
import { localClockTime } from "../../../lib/session-turns";

// Resolve the UI alias for the real turn model and pane components; stub leaf UI and data hooks.
mock.module("@/api/hooks/use-users", () => ({ useUsers: () => ({ data: undefined }) }));
mock.module("streamdown", () => ({
  Streamdown: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
mock.module("streamdown/styles.css", () => ({}));
mock.module("@/lib/utils", () => require("../../../lib/utils"));
mock.module("@/lib/session-turns", () => require("../../../lib/session-turns"));
mock.module("@/lib/swarm-links", () => require("../../../lib/swarm-links"));
mock.module("@/lib/status-marks", () => require("../../../lib/status-marks"));
mock.module("@/lib/task-activity", () => require("../../../lib/task-activity"));
mock.module("@/lib/format-duration-ms", () => require("../../../lib/format-duration-ms"));
mock.module("@/lib/agent-name", () => ({
  agentName: (_agents: unknown, id: string | null) => id ?? "Unassigned",
}));
mock.module("@/lib/chat-width", () => ({ CHAT_COLUMN: "" }));
mock.module("@/app/status-context", () => ({ useGitHubWebUrl: () => "https://github.com" }));
mock.module("@/api/hooks/use-agents", () => ({ useAgents: () => ({ data: [] }) }));
mock.module("@/hooks/use-reveal-text", () => ({ useRevealText: (text: string) => text }));
mock.module("@/hooks/use-task-sheet-param", () => ({
  useTaskSheetTarget: () => null,
  useTaskSheetParam: () => [false, () => {}],
}));
mock.module("@/components/sessions/chain-of-thought", () => ({
  ChainOfThought: ({ taskId, before }: { taskId: string; before?: ReactNode }) => (
    <div data-slot="chain-of-thought" data-task-id={taskId}>
      {before}
    </div>
  ),
}));
mock.module("@/components/sessions/task-detail-sheet", () => ({ TaskDetailSheet: () => null }));
mock.module("@/components/sessions/task-outcome", () => ({
  TaskOutcome: ({ task }: { task: AgentTask }) => <div data-slot="outcome">{task.output}</div>,
  outcomeCopyText: () => null,
}));
mock.module("@/components/sessions/task-card", () => ({ TaskCard: () => null }));
mock.module("@/components/shared/agent-avatar", () => ({ AgentAvatar: () => null }));
mock.module("@/components/shared/empty-state", () => ({ EmptyState: () => null }));
mock.module("@/components/shared/message-copy-button", () => ({
  MessageCopyButton: () => null,
  messageActionClass: () => "",
}));
mock.module("@/components/shared/relative-time", () => ({
  RelativeTime: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
mock.module("@/components/shared/task-status-icon", () => ({ TaskStatusIcon: () => null }));
mock.module("@/components/shared/user-avatar", () => ({ UserAvatar: () => null }));
mock.module("@/components/ui/button", () => ({
  Button: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
}));
mock.module("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
}));
mock.module("@/components/shared/animated-reveal", () => ({
  AnimatedReveal: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
mock.module("./use-step-blocks", () => ({
  useStepBlocks: () => ({ isOpen: () => false, toggle: () => {} }),
}));
mock.module("./person-bubble", () => ({ PersonBubble: () => null }));
mock.module("./internal-line", () => ({ InternalLine: () => null }));
mock.module("./worker-summary", () => ({ WorkerSummaryLine: () => null }));
mock.module("./swarm-reply", () => ({
  MessageTime: () => null,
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

const { MIN_TURNS, TASK_BUDGET, TurnTimeline, turnWindowStart } = await import("./turn-timeline");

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
  const first = html.indexOf('data-slot="worker-step"');
  const last = html.lastIndexOf('data-slot="worker-step"');
  expect(html.indexOf("First answer")).toBeLessThan(first);
  expect(first).toBeLessThan(html.indexOf("Approved"));
  expect(html.indexOf("Approved")).toBeLessThan(last);
});

/** `total` turns of one message and its answer each. */
function longChain(total: number): AgentTask[] {
  return Array.from({ length: total }, (_, i) =>
    task(`t${i}`, {
      source: "ui",
      parentTaskId: i === 0 ? undefined : `t${i - 1}`,
      createdAt: new Date(Date.UTC(2026, 10, 7, 12, i)).toISOString(),
      task: `Question ${i}`,
      output: `Answer ${i}`,
    }),
  );
}

test("the window opens on the newest turns and keeps its start", () => {
  const turns = Array.from({ length: 20 }, (_, i) => ({ id: `t${i}` }));
  expect(turnWindowStart(turns, () => 2, null)).toBe(20 - TASK_BUDGET / 2);
  // Heavy turns: still at least MIN_TURNS. Few turns: all of them.
  expect(turnWindowStart(turns, () => TASK_BUDGET, null)).toBe(20 - MIN_TURNS);
  expect(turnWindowStart(turns.slice(0, 2), () => TASK_BUDGET, null)).toBe(0);
  // New turns at the tail do not move the start down.
  expect(turnWindowStart(turns, () => 2, "t5")).toBe(5);
  // A start whose turn is gone falls back to the newest turns.
  expect(turnWindowStart(turns, () => 2, "gone")).toBe(20 - TASK_BUDGET / 2);
});

test("the first render of a long session holds its newest turns only", () => {
  const html = renderToStaticMarkup(
    <TurnTimeline
      rootTaskId="t0"
      chain={longChain(40)}
      approvals={[]}
      showHandoffs={false}
      typing={[]}
    />,
  );
  expect(html.match(/data-slot="swarm-turn"/g)).toHaveLength(TASK_BUDGET / 2);
  expect(html).toContain("Answer 39");
  expect(html).toContain(`Load older (${40 - TASK_BUDGET / 2})`);
});

test("a pending approval of a hidden turn shows above the window", () => {
  const chain = longChain(100);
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
  expect(html.indexOf("Old question")).toBeLessThan(html.indexOf("Load older"));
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
  expect(resumedHtml).toContain('data-slot="worker-step"');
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

test("worker-assigned UI deferral stops pulsing when deferred child finishes and renders wait in worker step", () => {
  const futureUntil = new Date(Date.now() + 15 * 60_000).toISOString();
  const deferredAt = "2026-12-09T15:24:00.000Z";
  const resumedAt = "2026-12-09T15:30:00.000Z";
  const root = task("w-root", {
    source: "ui",
    agentId: "fast-coder",
    isLeadTask: false,
    createdAt: "2026-12-09T15:23:00.000Z",
    finishedAt: deferredAt,
    deferredAt,
    deferredUntil: futureUntil,
    output: "Waiting on CI — or today at 16:40 at the latest",
  });

  // Before wake-up: parent pulses Waiting.
  const liveHtml = renderToStaticMarkup(
    <TurnTimeline
      rootTaskId={root.id}
      chain={[root]}
      approvals={[]}
      showHandoffs={false}
      typing={[]}
    />,
  );
  expect(liveHtml).toContain('data-slot="deferral-line"');
  expect(liveHtml).toContain('data-slot="live-dot"');
  expect(liveHtml).toContain("Waiting on CI · ~15m left");

  // After worker deferred child completes: parent no longer pulses Waiting; worker step stays and carries the wait.
  const wake = task("w-wake", {
    parentTaskId: root.id,
    source: "schedule",
    taskType: "deferred",
    agentId: "fast-coder",
    isLeadTask: false,
    createdAt: resumedAt,
    finishedAt: "2026-12-09T15:31:00.000Z",
    output: "CI is green and PR is ready.",
  });
  const doneHtml = renderToStaticMarkup(
    <TurnTimeline
      rootTaskId={root.id}
      chain={[root, wake]}
      approvals={[]}
      showHandoffs={false}
      typing={[]}
    />,
  );
  expect(doneHtml).not.toContain('data-slot="deferral-line"');
  expect(doneHtml).not.toContain('data-slot="live-dot"');
  expect(doneHtml).toContain('data-slot="worker-step"');
  expect(doneHtml).toContain("fast-coder");
  expect(doneHtml).toContain("CI is green and PR is ready.");
  expect(doneHtml).toContain('data-slot="chain-of-thought" data-task-id="w-wake"');
  expect(doneHtml).toContain('data-slot="resumed-wait"');
  expect(doneHtml).toContain(
    `Waited 6m on CI (${localClockTime(deferredAt)} → ${localClockTime(resumedAt)})`,
  );
  expect(doneHtml).toContain("Waiting on CI — or today at 16:40 at the latest");
});

test("grouped live deferrals preserve historical waits inside a re-deferred wake-up", () => {
  const futureReviewer = new Date(Date.now() + 10 * 60_000).toISOString();
  const futureBuilder = new Date(Date.now() + 20 * 60_000).toISOString();
  const rootDeferredAt = "2026-12-09T15:01:00.000Z";
  const wakeCreatedAt = "2026-12-09T15:05:00.000Z";
  const root = task("g-root", {
    source: "ui",
    isLeadTask: true,
    createdAt: "2026-12-09T15:00:00.000Z",
    finishedAt: rootDeferredAt,
    deferredAt: rootDeferredAt,
    deferredUntil: "2026-12-09T15:30:00.000Z",
    output: "Waiting on Fast Coder — or today at 16:30 at the latest",
  });
  const leadFollowUp = task("g-fu", {
    parentTaskId: root.id,
    source: "system",
    taskType: "follow-up",
    isLeadTask: true,
    createdAt: "2026-12-09T15:02:00.000Z",
    finishedAt: "2026-12-09T15:03:00.000Z",
    deferredAt: "2026-12-09T15:03:00.000Z",
    deferredUntil: futureReviewer,
    output: "Waiting on Reviewer — or today at 16:40 at the latest",
  });
  const wakeDefer = task("g-wake", {
    parentTaskId: root.id,
    source: "schedule",
    taskType: "deferred",
    isLeadTask: true,
    createdAt: wakeCreatedAt,
    finishedAt: "2026-12-09T15:06:00.000Z",
    deferredAt: "2026-12-09T15:06:00.000Z",
    deferredUntil: futureBuilder,
    output: "Waiting on Builder — or today at 16:50 at the latest",
  });

  const html = renderToStaticMarkup(
    <TurnTimeline
      rootTaskId={root.id}
      chain={[root, leadFollowUp, wakeDefer]}
      approvals={[]}
      showHandoffs={false}
      typing={[]}
    />,
  );
  // Both Reviewer and Builder render inside DeferralGroup.
  expect(html).toContain("Waited 2 times (Reviewer, Builder)");
  expect(html).toContain("Waiting on Reviewer · ~10m left");
  expect(html).toContain("Waiting on Builder · ~20m left");
  // Fast Coder's historical wait survives grouping and renders inside Builder's reply/Worked-for waits.
  const waitLabel = `Waited 4m on Fast Coder (${localClockTime(rootDeferredAt)} → ${localClockTime(wakeCreatedAt)})`;
  expect(html).toContain('data-slot="resumed-wait"');
  expect(html).toContain(waitLabel);
  expect(html).toContain("Waiting on Fast Coder — or today at 16:30 at the latest");
  expect(html.indexOf(waitLabel)).toBeGreaterThan(html.indexOf("Waiting on Builder"));
});

test("a PR wait shows its event icon and links the wait's repo, live and resumed", () => {
  const deferredAt = "2026-12-10T15:52:00.000Z";
  const deferred = task("d1", {
    source: "ui",
    vcsRepo: "fork/widget",
    createdAt: "2026-12-10T15:50:00.000Z",
    finishedAt: deferredAt,
    deferredAt,
    deferredUntil: new Date(Date.now() + 12 * 60_000).toISOString(),
    output: "Waiting on CI on widget PR #7 — or today at 18:21 at the latest",
    deferredWait: {
      kind: "event",
      source: "github",
      event: "vcs.pr.checks_done",
      repo: "upstream/widget",
      number: 7,
    },
  });
  const render = (chain: AgentTask[]) =>
    renderToStaticMarkup(
      <TurnTimeline
        rootTaskId={deferred.id}
        chain={chain}
        approvals={[]}
        showHandoffs={false}
        typing={[]}
      />,
    );
  const href = 'href="https://github.com/upstream/widget/pull/7"';

  const liveHtml = render([deferred]);
  expect(liveHtml).toContain('data-slot="wait-event-icon" data-kind="checks"');
  expect(liveHtml).not.toContain('data-slot="live-dot"');
  expect(liveHtml).toContain(href);
  expect(liveHtml).not.toContain("github.com/fork/widget");
  // The link sits beside the toggle, never inside it, so its click does not open the line.
  expect(liveHtml).toMatch(
    /<button[^>]*aria-label="Waiting on CI on widget PR #7 · ~1[12]m left"[^>]*><\/button>/,
  );

  const wake = task("r1", {
    parentTaskId: deferred.id,
    source: "schedule",
    taskType: "deferred",
    createdAt: "2026-12-10T16:00:00.000Z",
    finishedAt: "2026-12-10T16:01:00.000Z",
    output: "CI is green.",
  });
  const resumedHtml = render([deferred, wake]);
  expect(resumedHtml).toContain('data-slot="resumed-wait"');
  expect(resumedHtml).toContain('data-kind="checks"');
  expect(resumedHtml).toContain(href);

  // Negative control: a task wait on a task titled "CI on widget PR #7" keeps the task styling.
  const taskWait = render([{ ...deferred, deferredWait: { kind: "tasks" } }]);
  expect(taskWait).toContain('data-slot="live-dot"');
  expect(taskWait).not.toContain('data-slot="wait-event-icon"');
  expect(taskWait).not.toContain('data-slot="wait-pr-link"');
});

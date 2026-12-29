import { describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { WorkflowRunStep } from "../../api/types";

// The test runner cannot resolve ui's `@/` alias, so each aliased module in
// this component's graph maps to its real file.
// Factories use require, not `() => import()`: Bun hangs when a later test
// file in the same run re-registers an alias with an async factory.
mock.module("@/lib/status-labels", () => require("../../lib/status-labels"));
mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/components/kibo-ui/spinner", () => require("../kibo-ui/spinner"));
mock.module("@/components/ui/spinner", () => require("../ui/spinner"));

mock.module("@/components/shared/agent-link", () => require("../shared/agent-link"));
mock.module("@/components/shared/status-badge", () => require("../shared/status-badge"));
mock.module("@/components/shared/task-status-icon", () => require("../shared/task-status-icon"));
mock.module("@/components/ui/alert", () => require("../ui/alert"));
mock.module("@/components/ui/badge", () => require("../ui/badge"));
mock.module("@/components/shared/meta-items", () => require("../shared/meta-items"));
mock.module("@/components/workflows/graph-utils", () => require("./graph-utils"));
mock.module("@/components/workflows/node-summary", () => require("./node-summary"));
mock.module("@/hooks/use-copy-to-clipboard", () => require("../../hooks/use-copy-to-clipboard"));
mock.module("@/lib/json-output", () => require("../../lib/json-output"));
mock.module("@/components/shared/json-tree", () => require("../shared/json-tree"));
mock.module("@/lib/synthetic-step-id", () => require("../../lib/synthetic-step-id"));
mock.module("@/api/hooks/use-agents", () => require("../../api/hooks/use-agents"));
mock.module("@/api/hooks/use-workflows", () => require("../../api/hooks/use-workflows"));
mock.module("@/api/hooks/use-approval-requests", () =>
  require("../../api/hooks/use-approval-requests"),
);
mock.module("@/lib/config", () => require("../../lib/config"));
const {
  AttemptHistory,

  SubWorkflowOutput,
} = await import("./step-card");

/** Hooks stay pending under static rendering, so these render the step output alone. */
function renderWithQuery(node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("SubWorkflowOutput", () => {
  test("links the child run and lists each child node result", () => {
    const html = renderWithQuery(
      <SubWorkflowOutput
        step={{
          id: "step-3",
          runId: "run-1",
          nodeId: "call",
          nodeType: "sub-workflow",
          status: "completed",
          output: {
            runId: "61a5d1a2-0000-4000-8000-000000000003",
            outputs: { run: { id: "61a5d1a2" }, check: { passed: true }, summarize: "done" },
          },
          startedAt: "2026-09-28T10:00:00.000Z",
        }}
      />,
    );
    expect(html).toContain("/workflow-runs/61a5d1a2-0000-4000-8000-000000000003");
    expect(html).toContain("Node results (2)");
    expect(html).toContain("check");
    expect(html).toContain("summarize");
  });
});

describe("foreach attempt history", () => {
  const failedAttempt: WorkflowRunStep = {
    id: "attempt-0",
    runId: "run-1",
    nodeId: "fan#beta",
    nodeType: "agent-task",
    status: "failed",
    error: "e2e: first attempt failed",
    input: { itemKey: "beta", index: 1, attempt: 0 },
    output: { taskId: "00000000-0000-4000-8000-0000000000aa" },
    startedAt: "2026-10-21T10:00:00.000Z",
    finishedAt: "2026-10-21T10:05:00.000Z",
  };

  test("an open disclosure lists each attempt with status, error and task link", () => {
    const html = renderWithQuery(<AttemptHistory attempts={[failedAttempt]} defaultOpen />);
    expect(html).toContain("Attempt 1");
    expect(html).toContain("FAILED");
    expect(html).toContain("e2e: first attempt failed");
    expect(html).toContain("/tasks/00000000-0000-4000-8000-0000000000aa");
  });
});

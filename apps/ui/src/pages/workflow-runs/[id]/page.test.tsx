import { afterAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useLayoutEffect } from "react";
import type { Workflow, WorkflowRunStep, WorkflowRunWithSteps } from "../../../api/types";

// A DOM for the render tests; removed after this file so other files keep
// their server-render environment.
GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// react-dom reads the DOM when it first loads: import it after the DOM exists.
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, Route, Routes } = await import("react-router-dom");
mock.module("@radix-ui/react-use-layout-effect", () => ({ useLayoutEffect }));
window.matchMedia ??= (() => ({
  matches: false,
  addEventListener: () => {},
  removeEventListener: () => {},
})) as unknown as typeof window.matchMedia;
globalThis.requestAnimationFrame ??= (cb: FrameRequestCallback) => setTimeout(cb, 0) as never;

// The page's data comes from these two values. `active` limits the fakes to
// this file: other files in the same process get the real hooks.
let active = true;
let run: WorkflowRunWithSteps | undefined;
let workflow: Workflow | undefined;
afterAll(async () => {
  active = false;
  await GlobalRegistrator.unregister();
});

// The test runner cannot resolve ui's `@/` alias: map the rest of the page's
// graph to the real files.
for (const [alias, path] of [
  ["@/api/hooks/use-agents", "../../../api/hooks/use-agents"],
  ["@/api/hooks/use-approval-requests", "../../../api/hooks/use-approval-requests"],
  ["@/components/kibo-ui/spinner", "../../../components/kibo-ui/spinner"],
  ["@/components/shared/agent-link", "../../../components/shared/agent-link"],
  ["@/components/shared/animated-reveal", "../../../components/shared/animated-reveal"],
  ["@/components/shared/collapsible-section", "../../../components/shared/collapsible-section"],
  ["@/components/shared/json-tree", "../../../components/shared/json-tree"],
  ["@/components/shared/show-more", "../../../components/shared/show-more"],
  ["@/components/shared/status-badge", "../../../components/shared/status-badge"],
  ["@/components/shared/task-status-icon", "../../../components/shared/task-status-icon"],
  ["@/components/ui/alert", "../../../components/ui/alert"],
  ["@/components/ui/badge", "../../../components/ui/badge"],
  ["@/components/ui/button", "../../../components/ui/button"],
  ["@/components/ui/page-header", "../../../components/ui/page-header"],
  ["@/components/ui/scroll-area", "../../../components/ui/scroll-area"],
  ["@/components/ui/skeleton", "../../../components/ui/skeleton"],
  ["@/components/ui/spinner", "../../../components/ui/spinner"],
  ["@/components/ui/tabs", "../../../components/ui/tabs"],
  ["@/components/workflows/foreach-step-group", "../../../components/workflows/foreach-step-group"],
  ["@/components/workflows/graph-utils", "../../../components/workflows/graph-utils"],
  ["@/components/workflows/step-card", "../../../components/workflows/step-card"],
  ["@/hooks/use-copy-to-clipboard", "../../../hooks/use-copy-to-clipboard"],
  ["@/hooks/use-mobile", "../../../hooks/use-mobile"],
  ["@/hooks/use-url-search-state", "../../../hooks/use-url-search-state"],
  ["@/lib/config", "../../../lib/config"],
  ["@/lib/json-output", "../../../lib/json-output"],
  ["@/lib/status-labels", "../../../lib/status-labels"],
  ["@/lib/synthetic-step-id", "../../../lib/synthetic-step-id"],
  ["@/lib/utils", "../../../lib/utils"],
] as const) {
  mock.module(alias, () => require(path));
}
const realWorkflows = require("../../../api/hooks/use-workflows");
// Picks this file's fake or the real hook per call; `active` is fixed for the
// whole file, so a component always gets the same one.
const fakeOrReal =
  <A extends unknown[], R>(fake: (...args: A) => R, real: (...args: A) => R) =>
  (...args: A) =>
    (active ? fake : real)(...args);
mock.module("@/api/hooks/use-workflows", () => ({
  ...realWorkflows,
  useWorkflowRun: fakeOrReal(() => ({ data: run, isLoading: false }), realWorkflows.useWorkflowRun),
  useWorkflow: fakeOrReal(() => ({ data: workflow, isError: false }), realWorkflows.useWorkflow),
  useRetryWorkflowRun: fakeOrReal(
    () => ({ mutate: () => {}, isPending: false }),
    realWorkflows.useRetryWorkflowRun,
  ),
}));
mock.module("@/components/workflows/workflow-graph", () => ({
  WorkflowGraph: fakeOrReal(
    () => null,
    (props: Record<string, unknown>) =>
      require("../../../components/workflows/workflow-graph").WorkflowGraph(props),
  ),
}));
const { default: WorkflowRunDetailPage } = await import("./page");

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const WORKFLOW_ID = "22222222-2222-4222-8222-222222222222";

function step(id: string, nodeId: string, nodeType: string): WorkflowRunStep {
  return {
    id,
    runId: RUN_ID,
    nodeId,
    nodeType,
    status: "completed",
    output: { ok: true },
    startedAt: "2026-12-03T10:00:00.000Z",
    finishedAt: "2026-12-03T10:00:01.000Z",
  };
}

const parent = step("33333333-3333-4333-8333-333333333333", "each", "foreach");
const child = step("44444444-4444-4444-8444-444444444444", "each#a", "swarm-script");

function renderPage(container: HTMLElement) {
  const root = createRoot(container);
  // A new element each time: React skips a render of the identical element.
  const tree = () => (
    <MemoryRouter initialEntries={[`/workflow-runs/${RUN_ID}?step=${child.id}`]}>
      <Routes>
        <Route path="/workflow-runs/:id" element={<WorkflowRunDetailPage />} />
      </Routes>
    </MemoryRouter>
  );
  return { rerender: () => root.render(tree()), unmount: () => root.unmount() };
}

describe("workflow run page ?step= link", () => {
  test("a cold visit opens the completed foreach group once the definition arrives", async () => {
    // The run (all children completed, so the group's default is closed)
    // loads before its workflow definition.
    run = {
      id: RUN_ID,
      workflowId: WORKFLOW_ID,
      status: "completed",
      startedAt: "2026-12-03T10:00:00.000Z",
      finishedAt: "2026-12-03T10:00:02.000Z",
      steps: [parent, child],
    } as WorkflowRunWithSteps;
    workflow = undefined;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const page = renderPage(container);
    await act(async () => page.rerender());

    workflow = {
      id: WORKFLOW_ID,
      name: "fan-out",
      definition: {
        nodes: [
          {
            id: "each",
            type: "foreach",
            config: { body: { type: "swarm-script", config: { scriptName: "x" } } },
          },
        ],
      },
    } as unknown as Workflow;
    await act(async () => page.rerender());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    // Opened: the group's toggle says "Hide items", and the linked item renders expanded.
    expect(container.querySelector('[title="Hide items"]')).not.toBeNull();
    expect(container.querySelector('[title="Show items"]')).toBeNull();
    expect(container.textContent).toContain("swarm-script · item");
    expect(container.textContent).toContain("Show output");

    await act(async () => page.unmount());
    container.remove();
  });
});

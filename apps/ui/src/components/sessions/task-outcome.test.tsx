import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import type { AgentTask } from "../../api/types";

// The root-level test run cannot resolve ui's `@/` alias. Plain lib utils map
// to their real modules; the Copy button's UI primitives are stubbed.
mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/lib/json-output", () => require("../../lib/json-output"));
mock.module("@/lib/task-reason", () => require("../../lib/task-reason"));
mock.module("@/hooks/use-copy-to-clipboard", () => require("../../hooks/use-copy-to-clipboard"));
mock.module("@/components/shared/inline-identifier-code", () => ({
  InlineIdentifierCode: ({ children }: { children?: ReactNode }) => <code>{children}</code>,
}));
mock.module("@/components/shared/markdown-link-chip", () => ({
  SwarmLinkChip: () => null,
  useSwarmLinkPlugins: () => [],
}));
mock.module("@/components/shared/show-more", () => ({
  ShowMore: ({ children }: { children?: ReactNode }) => <section>{children}</section>,
}));
mock.module("@/components/shared/json-tree", () => ({ JsonTree: () => null }));
mock.module("@/components/shared/task-ui-spec-view", () => ({ TaskUiSpecView: () => null }));
mock.module("@/components/ui/button", () => ({
  Button: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
}));
mock.module("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
}));
const { taskReason } = await import("../../lib/task-reason");

function task(overrides: Partial<AgentTask>): AgentTask {
  return { id: "t1", task: "Answer the thread", status: "completed", ...overrides } as AgentTask;
}

describe("taskReason", () => {
  test("no reason without a terminal status or a non-blank text", () => {
    expect(taskReason(task({ status: "skipped", failureReason: "   " }))).toBeNull();
    expect(taskReason(task({ status: "skipped" }))).toBeNull();
    expect(taskReason(task({ status: "completed", failureReason: "stale" }))).toBeNull();
  });
});

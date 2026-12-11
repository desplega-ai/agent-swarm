import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
mock.module("@/components/shared/markdown-image", () => ({
  MarkdownImage: ({ src, alt }: { src?: string; alt?: string }) => (
    <button type="button" data-markdown-image="image" data-src={src} aria-label={alt} />
  ),
}));
mock.module("@/components/shared/markdown-link-chip", () => ({
  SwarmLinkChip: () => null,
  SwarmLinkView: ({ link }: { link: { href: string } }) => <a href={link.href}>chip</a>,
  useSwarmLinkOrigins: () => ({
    dashboard: "https://swarm.test",
    configuredDashboard: null,
    agentFsLive: null,
    agentFsApi: null,
  }),
  useSwarmLinkPlugins: () => [],
}));
mock.module("@/components/shared/show-more", () => ({
  ShowMore: ({ children }: { children?: ReactNode }) => <section>{children}</section>,
}));
mock.module("@/components/shared/json-tree", () => ({ JsonTree: () => null }));
// The sources line renders for real, so the outcome test sees its check icon.
mock.module("@/components/shared/task-citation-sources", () =>
  require("../shared/task-citation-sources"),
);
mock.module("@/lib/json-render/tip", () => require("../../lib/json-render/tip"));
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
const { TaskOutcome } = await import("./task-outcome");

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

describe("TaskOutcome", () => {
  test("renders embedded markdown images through MarkdownImage", () => {
    const html = renderToStaticMarkup(
      <TaskOutcome
        task={task({
          output: "Updated view:\n\n![Session shot](https://cdn.example.com/session.png)",
        })}
      />,
    );
    expect(html).toContain('data-markdown-image="image"');
    expect(html).toContain('data-src="https://cdn.example.com/session.png"');
    expect(html).toContain('aria-label="Session shot"');
  });

  test("renders the sources line and the verified check under it", () => {
    const html = renderToStaticMarkup(
      <TaskOutcome
        task={task({
          output: "Release fixed.",
          citations: [
            {
              index: 1,
              kind: "url",
              ref: "https://example.com/check",
              label: "Release page",
              resolvedUrl: "https://example.com/check",
              verified: "unchecked",
              verifies: "release page loads 200",
            },
          ],
        })}
      />,
    );
    expect(html).toContain("General sources:");
    expect(html).toContain("Release page");
    expect(html).toMatch(/<a [^>]*href="https:\/\/example\.com\/check"[^>]*aria-label="Verified/);
    expect(html.indexOf("General sources:")).toBeLessThan(html.indexOf("Verified"));
  });
});

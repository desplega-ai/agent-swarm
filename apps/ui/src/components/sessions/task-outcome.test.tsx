import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AgentTask } from "../../api/types";

// The root-level test run cannot resolve ui's `@/` alias. Plain lib utils map
// to their real modules; the Copy button's UI primitives are stubbed.
mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/api/hooks/use-users", () => ({
  useUsers: () => ({
    data: [{ id: "u1", name: "Eze", identities: [{ kind: "slack", externalId: "U0EZE" }] }],
  }),
}));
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
mock.module("@/components/ui/popover", () => require("../ui/popover"));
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
const { outcomeCopyText, TaskOutcome } = await import("./task-outcome");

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

  test("a mention in a reply or a stop reason reads as the person's name", () => {
    const html = renderToStaticMarkup(
      <>
        <TaskOutcome task={task({ output: "<@U0EZE> Yes, ask <@U0NOPE>." })} />
        <TaskOutcome
          task={task({ status: "cancelled", failureReason: "Stopped from Slack by <@U0EZE>" })}
        />
      </>,
    );
    // A link to the person, which `SwarmLinkChip` (stubbed here) draws as a chip.
    expect(html.match(/data-href="\/people\/u1"/g)).toHaveLength(2);
    const text = html.replace(/<[^>]+>/g, "");
    expect(text).toContain("@Eze Yes, ask @someone.");
    expect(text).toContain("Stopped from Slack by @Eze");
    expect(html).not.toContain("U0EZE");
  });

  test("Copy formats prose and leaves JSON output raw", () => {
    const format = (text: string) => text.replaceAll("<@U0EZE>", "@Eze");
    expect(outcomeCopyText(task({ output: "<@U0EZE> Yes" }), format)).toBe("@Eze Yes");
    expect(outcomeCopyText(task({ output: '{"to":"<@U0EZE>"}' }), format)).toBe(
      '{"to":"<@U0EZE>"}',
    );
  });

  test("a verification draws an inline check and the footer check, not a sources line", () => {
    const html = renderToStaticMarkup(
      <TaskOutcome
        task={task({
          output: "Release fixed [citation:1].",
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
    expect(html).not.toContain("Sources:");
    expect(html).not.toContain("[1]");
    const checks = html.match(
      /<a [^>]*href="https:\/\/example\.com\/check"[^>]*aria-label="Verified/g,
    );
    // One inline in the text, one in the footer under it.
    expect(checks).toHaveLength(2);
    expect(html.indexOf("Release fixed")).toBeLessThan(html.indexOf("Verified"));
    expect(html.indexOf('data-slot="verified-checks"')).toBeGreaterThan(html.indexOf("Verified"));
  });
});

import { describe, expect, test } from "bun:test";
import {
  buildCompletedBlockBatches,
  buildCompletedBlocks,
  buildFailedBlocks,
  buildTreeBlocks,
  getTaskLink,
  markdownToSlack,
  type TreeNode,
} from "../slack/blocks";
import type { TaskAttachment } from "../types";

describe("markdownToSlack", () => {
  test("preserves formatting and whitespace inside code", () => {
    const code =
      "```ts\r\n**bold** __bold__ *italic* ~~strike~~\r\n- [link](https://example.com)\r\n![image](https://example.com/a.png)\n\n\n\n`inline`\n```";
    expect(markdownToSlack(code)).toBe(code);
    expect(markdownToSlack("``a ` **x** [link](url)``")).toBe("``a ` **x** [link](url)``");
    expect(markdownToSlack("`**x**\n# code`")).toBe("`**x**\n# code`");
    expect(markdownToSlack("```\n# unfinished\n**x**")).toBe("```\n# unfinished\n**x**");
  });

  test("keeps asterisk bullets and spaced asterisks out of italic", () => {
    expect(markdownToSlack("* one\n* two\n* three")).toBe("* one\n* two\n* three");
    expect(markdownToSlack("* **API**: up\n* *web*: down")).toBe("* *API*: up\n* _web_: down");
    expect(markdownToSlack("2 * 3 * 4")).toBe("2 * 3 * 4");
    expect(markdownToSlack("an *italic phrase* here")).toBe("an _italic phrase_ here");
  });
});

describe("getTaskLink", () => {
  test("always returns a Slack hyperlink with clickable short ID", () => {
    const taskId = "abcdef12-3456-7890-abcd-ef1234567890";
    const link = getTaskLink(taskId);
    // Slack mrkdwn link syntax: <url|label>
    expect(link).toMatch(
      /^<https?:\/\/.+\/tasks\/abcdef12-3456-7890-abcd-ef1234567890\|`abcdef12`>$/,
    );
    expect(link).toContain("|`abcdef12`>");
    expect(link).toContain(taskId);
  });
});

describe("buildCompletedBlocks", () => {
  test("returns single-line header + body section", () => {
    const blocks = buildCompletedBlocks({
      agentName: "Alpha",
      taskId: "abcdef12-3456-7890-abcd-ef1234567890",
      body: "Task output here",
    });

    expect(blocks.length).toBe(2);
    // First block: single-line with emoji, agent name, task link
    expect(blocks[0].type).toBe("section");
    expect(blocks[0].text.text).toContain("✅");
    expect(blocks[0].text.text).toContain("Alpha");
    expect(blocks[0].text.text).toContain("abcdef12");
    // Second block: body content
    expect(blocks[1].type).toBe("section");
    expect(blocks[1].text.text).toBe("Task output here");
  });

  test("splits long body into multiple sections", () => {
    const longBody = "x".repeat(6000);
    const blocks = buildCompletedBlocks({
      agentName: "Alpha",
      taskId: "abcdef12-3456-7890-abcd-ef1234567890",
      body: longBody,
    });

    // 1 header line + N body sections
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    const bodySections = blocks.slice(1);
    expect(bodySections.length).toBeGreaterThanOrEqual(2);
    const totalText = bodySections.map((s) => s.text.text).join("");
    expect(totalText).toBe(longBody);
  });

  test("batches very long body across multiple Slack messages without losing text", () => {
    const longBody = "x".repeat(140_000);
    const batches = buildCompletedBlockBatches({
      agentName: "Alpha",
      taskId: "abcdef12-3456-7890-abcd-ef1234567890",
      body: longBody,
    });

    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) {
      expect(batch.length).toBeLessThanOrEqual(45);
    }

    const bodyText = batches
      .flatMap((batch) => batch.slice(1))
      .map((block) => block.text.text)
      .join("");
    expect(bodyText).toBe(longBody);
    expect(batches[1][0].text.text).toContain("continued · part 2");
  });
});

describe("buildFailedBlocks", () => {
  test("returns single-line header + error section", () => {
    const blocks = buildFailedBlocks({
      agentName: "Beta",
      taskId: "12345678-abcd-ef12-3456-7890abcdef12",
      reason: "Something broke",
    });

    expect(blocks.length).toBe(2);
    expect(blocks[0].type).toBe("section");
    expect(blocks[0].text.text).toContain("❌");
    expect(blocks[0].text.text).toContain("Beta");
    expect(blocks[0].text.text).toContain("12345678");
    expect(blocks[1].type).toBe("section");
    expect(blocks[1].text.text).toContain("Something broke");
  });
});

// --- buildTreeBlocks tests ---

function makeTaskId(prefix: string): string {
  return `${prefix}-0000-0000-0000-000000000000`;
}

describe("buildTreeBlocks", () => {
  test("empty tree omits the section with empty text", () => {
    const blocks = buildTreeBlocks([]);

    expect(blocks).toHaveLength(0);
    expect(blocks.every((block) => block.type !== "section" || block.text.text.length > 0)).toBe(
      true,
    );
  });

  test("single root, no children", () => {
    const root: TreeNode = {
      taskId: makeTaskId("aaaa0001"),
      agentName: "Lead",
      status: "in_progress",
      children: [],
    };

    const blocks = buildTreeBlocks([root]);
    const text = blocks[0].text.text;

    expect(blocks[0].type).toBe("section");
    expect(text).toContain("⏳");
    expect(text).toContain("*Lead*");
    expect(text).toContain("aaaa0001");
    // Should have a cancel button since it's in_progress
    expect(blocks.length).toBe(2);
    expect(blocks[1].type).toBe("actions");
    expect(blocks[1].elements[0].action_id).toBe("cancel_task");
    expect(blocks[1].elements[0].value).toBe(makeTaskId("aaaa0001"));
  });

  test("root + 2 completed children (one with slackReplySent, one without)", () => {
    const root: TreeNode = {
      taskId: makeTaskId("bbbb0001"),
      agentName: "Lead",
      status: "completed",
      duration: "3m 20s",
      children: [
        {
          taskId: makeTaskId("bbbb0002"),
          agentName: "Worker1",
          status: "completed",
          duration: "2m 14s",
          slackReplySent: true,
          output: "This should NOT appear",
          children: [],
        },
        {
          taskId: makeTaskId("bbbb0003"),
          agentName: "Worker2",
          status: "completed",
          duration: "1m 30s",
          slackReplySent: false,
          output: "Here is the analysis result",
          children: [],
        },
      ],
    };

    const blocks = buildTreeBlocks([root]);
    const text = blocks[0].text.text;

    // Root line
    expect(text).toContain("✅");
    expect(text).toContain("*Lead*");
    expect(text).toContain("3m 20s");

    // Worker1 — slackReplySent, so no output
    expect(text).toContain("*Worker1*");
    expect(text).toContain("2m 14s");
    expect(text).not.toContain("This should NOT appear");

    // Worker2 — no slackReplySent, output shown
    expect(text).toContain("*Worker2*");
    expect(text).toContain("1m 30s");
    expect(text).toContain("Here is the analysis result");

    // No cancel button (all completed)
    expect(blocks.length).toBe(1);
  });

  test("failed child always shows error text regardless of slackReplySent", () => {
    const root: TreeNode = {
      taskId: makeTaskId("hhhh0001"),
      agentName: "Lead",
      status: "completed",
      children: [
        {
          taskId: makeTaskId("hhhh0002"),
          agentName: "Worker1",
          status: "failed",
          failureReason: "Out of memory",
          slackReplySent: true,
          children: [],
        },
      ],
    };

    const blocks = buildTreeBlocks([root]);
    const text = blocks[0].text.text;

    expect(text).toContain("Error: Out of memory");
  });

  test("multiple roots — separate cancel buttons per active root", () => {
    const roots: TreeNode[] = [
      {
        taskId: makeTaskId("kkkk0001"),
        agentName: "Agent1",
        status: "in_progress",
        children: [],
      },
      {
        taskId: makeTaskId("kkkk0002"),
        agentName: "Agent2",
        status: "in_progress",
        children: [],
      },
    ];

    const blocks = buildTreeBlocks(roots);

    // section + 2 cancel buttons
    expect(blocks.length).toBe(3);
    expect(blocks[1].type).toBe("actions");
    expect(blocks[1].elements[0].value).toBe(makeTaskId("kkkk0001"));
    expect(blocks[2].type).toBe("actions");
    expect(blocks[2].elements[0].value).toBe(makeTaskId("kkkk0002"));
  });
});

// --- buildTreeBlocks attachment rendering (Phase 2a follow-up) ---

function mkAttachment(overrides: Partial<TaskAttachment>): TaskAttachment {
  return {
    id: crypto.randomUUID(),
    taskId: "00000000-0000-0000-0000-000000000000",
    agentId: null,
    name: overrides.name ?? "attachment.txt",
    kind: overrides.kind ?? "url",
    isPrimary: overrides.isPrimary ?? false,
    createdAt: "2026-05-22T00:00:00.000Z",
    ...overrides,
  };
}

type AnyBlock = any;

function sectionTexts(blocks: AnyBlock[]): string[] {
  return blocks
    .filter((b: AnyBlock) => b.type === "section")
    .map((b: AnyBlock) => b.text?.text ?? "");
}

describe("buildTreeBlocks — attachments rendering", () => {
  test("completed node with 2 attachments adds a dedicated attachment block", () => {
    const root: TreeNode = {
      taskId: makeTaskId("aatt0010"),
      agentName: "Lead",
      status: "completed",
      duration: "1m",
      children: [
        {
          taskId: makeTaskId("aatt0011"),
          agentName: "Worker",
          status: "completed",
          duration: "30s",
          slackReplySent: true,
          attachments: [
            mkAttachment({ kind: "url", name: "report", url: "https://x.test/r" }),
            mkAttachment({ kind: "url", name: "log", url: "https://x.test/l" }),
          ],
          children: [],
        },
      ],
    };

    const blocks = buildTreeBlocks([root]);
    // 1 tree section + 1 attachment section.
    expect(blocks.length).toBe(2);
    const texts = sectionTexts(blocks);
    // Tree section contains the worker.
    expect(texts[0]).toContain("*Worker*");
    // Attachment section contains the header AND the two attachments.
    const attachmentSection = texts[1];
    expect(attachmentSection).toContain("*Worker*");
    expect(attachmentSection).toContain("Attachments (2):");
    expect(attachmentSection).toContain("https://x.test/r");
    expect(attachmentSection).toContain("https://x.test/l");
  });

  test("per-tree-message cap: 12 completed children with attachments → 10 blocks + footer", () => {
    const children: TreeNode[] = Array.from({ length: 12 }, (_, i) => ({
      taskId: makeTaskId(`aatt${(30 + i).toString().padStart(4, "0")}`),
      agentName: `Worker${i}`,
      status: "completed",
      duration: "1s",
      slackReplySent: true,
      attachments: [mkAttachment({ kind: "url", name: `a${i}`, url: `https://x.test/${i}` })],
      children: [],
    }));
    const root: TreeNode = {
      taskId: makeTaskId("aatt0029"),
      agentName: "Lead",
      status: "completed",
      duration: "1m",
      children,
    };

    const blocks = buildTreeBlocks([root]);
    // 1 tree section + 10 attachment sections + 1 context footer.
    const sectionBlocks = blocks.filter((b: AnyBlock) => b.type === "section");
    const contextBlocks = blocks.filter((b: AnyBlock) => b.type === "context");
    expect(sectionBlocks.length).toBe(1 + 10);
    expect(contextBlocks.length).toBe(1);
    const footerText = contextBlocks[0].elements[0].text as string;
    expect(footerText).toContain("2 more");
    expect(footerText).toContain("completed task");
  });
});

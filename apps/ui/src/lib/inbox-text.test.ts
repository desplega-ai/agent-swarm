import { describe, expect, test } from "bun:test";
import type { TaskCitation } from "../../../../src/utils/task-citations";
import { inboxMarkdown, inboxPlainText, isShortQuestion, saysTheSame } from "./inbox-text";

const source = (index: number, over: Partial<TaskCitation> = {}): TaskCitation => ({
  index,
  kind: "url",
  ref: `https://example.com/${index}`,
  label: `Source ${index}`,
  resolvedUrl: `https://example.com/${index}`,
  verified: "unchecked",
  ...over,
});
const people = (id: string) => (id === "U123" ? { id: "p1", name: "Robin" } : undefined);

const markdown = (text: string, citations: TaskCitation[] = []) =>
  inboxMarkdown(text, citations, people);
const plain = (text: string) =>
  inboxPlainText(text, people, {
    dashboard: "https://swarm.test",
    configuredDashboard: null,
    agentFsLive: "https://fs.test",
    agentFsApi: null,
  });

describe("inboxMarkdown", () => {
  test("a claim gets one check, and another source gets a reference, with or without a link", () => {
    const citations = [
      source(1, { verifies: "the disk is fine" }),
      source(2),
      source(3, { kind: "memory", resolvedUrl: null }),
      source(4, { verifies: "the  disk is fine" }),
    ];
    expect(
      markdown(
        "No bigger disk [citation:1][citation:4]. Runs daily [citation:2] [citation:3].",
        citations,
      ),
    ).toBe(
      "No bigger disk\u00a0[✓](#verified-1). Runs daily\u00a0[2](#source-2)\u00a0[3](#source-3).",
    );
  });

  test("a marker inside code stays as written", () => {
    expect(markdown("Write `[citation:1]` after it [citation:1].", [source(1)])).toBe(
      "Write `[citation:1]` after it\u00a0[1](#source-1).",
    );
  });

  test("Slack tokens are readable, and people are links", () => {
    expect(markdown("Ask <@U123> or <@U9>: <https://example.com/a|the plan> [citation:1]")).toBe(
      "Ask [@Robin](/people/p1) or @someone: [the plan](https://example.com/a)",
    );
  });
});

// No entry, an entry that does not render, and an older server without the field are the same.
describe.each([
  ["markdown", markdown],
  [
    "markdown, a dropped source",
    (text: string) => markdown(text, [source(1, { verified: "false" })]),
  ],
  ["plain", plain],
])("%s: a marker that cannot be drawn leaves nothing", (_name, shown) => {
  test.each([
    [
      "No bigger disk needed. [citation:1] The daily job runs.",
      "No bigger disk needed. The daily job runs.",
    ],
    ["The fix is live [citation:1].", "The fix is live."],
    ["The fix is live [citation:1] [citation:2], and fast", "The fix is live, and fast"],
    ["[citation:1] The fix is live", "The fix is live"],
    ["[citation:1]", ""],
    // The API cuts a long text and adds an ellipsis.
    ["The fix is live [citation:1]…", "The fix is live…"],
    ["The fix is live [citat…", "The fix is live…"],
    ["The fix is live. […", "The fix is live.…"],
    ["The fix is live [citation:1] [citation:1…", "The fix is live…"],
    ["The fix is live\n\n[citation:…", "The fix is live…"],
    // It adds none when spaces at the start of the text were cut too.
    ["The fix is live [citation", "The fix is live"],
    ["Ask <@U12…", "Ask…"],
    ["Read <https://example.com/a|the pl…", "Read…"],
  ])("%j", (text, expected) => {
    expect(shown(text)).toBe(expected);
  });

  test("other brackets at the end of a cut text stay", () => {
    expect(shown("The list has a [todo…")).toBe("The list has a [todo…");
    expect(shown("a < b…")).toBe("a < b…");
  });
});

describe("saysTheSame", () => {
  const reason =
    "**What happened:** A worker stopped before a change.\n\n**What you need to decide:** Say whether it may go on.\n\nPick one option.";
  test.each([
    [
      "each sentence is there, after a heading",
      "A worker stopped before a change. Say whether it may go on.",
      true,
    ],
    ["a whole line, without its dot", "Pick one option", true],
    ["one sentence is new", "A worker stopped before a change. Robin waits.", false],
    ["only a part of a sentence", "before a change", false],
    ["another question", "May it go on?", false],
  ])("%s", (_name, question, expected) => {
    expect(saysTheSame(reason, question)).toBe(expected);
  });
});

test("a question is short without a link, a line break or many words", () => {
  expect(isShortQuestion("Merge now?\n")).toBe(true);
  expect(isShortQuestion("Merge https://example.com/1?")).toBe(false);
  expect(isShortQuestion("Merge [this](/pages/1)?")).toBe(false);
  expect(isShortQuestion("Merge now?\nThe checks are green.")).toBe(false);
  expect(isShortQuestion("a".repeat(121))).toBe(false);
});

test.each([
  ["Ask <@U123|Robin B>: <https://example.com/a|the plan>", "Ask @Robin B: the plan"],
  ["Closed https://github.com/acme/shop/pull/242.", "Closed shop#242."],
  ["(https://github.com/acme/shop/issues/7) waits", "(shop#7) waits"],
  ["See https://swarm.test/pages/cfd9bc4bc838487ea7cde4708dfb4dc1!", "See Page cfd9bc4b!"],
  ["See https://fs.test/file/~/org-1/drive-1/plan.md", "See plan.md"],
  ["See https://example.com/a?b=1, please", "See https://example.com/a?b=1, please"],
])("a plain line has no link marks: %j", (text, expected) => {
  expect(plain(text)).toBe(expected);
});

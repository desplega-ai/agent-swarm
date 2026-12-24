import { describe, expect, test } from "bun:test";
import { renderTaskCitations } from "../../../../src/utils/task-citations";
import {
  formatSlackMentions,
  formatSlackReply,
  linkSlackPeople,
  parseSlackPrompt,
} from "./slack-text";

// The completed task on the QA stack mirrors a production Slack task.
const PROD_PROMPT = `<@U08NR6QD6CS|Taras>: <@U0A3YMSRKJB> (that's you) what are the events we support via the extensions of the swarm?

<thread_context>
Thread in #swarm-dev (3 earlier messages)
- Taras: we should make the extension system the default way to hook into the swarm
- Lead: agreed, the contract lives in src/extensions/contract.ts
- Taras: ok so which ones can I subscribe to today?
</thread_context>

Reply in the thread. Keep it short and link the doc if one exists.`;

describe("parseSlackPrompt", () => {
  test("the production shape: speaker, ask, and quoted thread", () => {
    const parsed = parseSlackPrompt(PROD_PROMPT);
    expect(parsed.speaker).toBe("Taras");
    expect(parsed.ask).toBe(
      "<@U0A3YMSRKJB> (that's you) what are the events we support via the extensions of the swarm?\n\nReply in the thread. Keep it short and link the doc if one exists.",
    );
    expect(parsed.thread).toEqual([
      {
        speaker: "Taras",
        text: "we should make the extension system the default way to hook into the swarm",
      },
      { speaker: "Lead", text: "agreed, the contract lives in src/extensions/contract.ts" },
      { speaker: "Taras", text: "ok so which ones can I subscribe to today?" },
    ]);
  });
});

test("a message mirrored from the dashboard is a person's own entry, not the agent's", () => {
  const { thread } = parseSlackPrompt(
    "<thread_context>\n[Agent]: The epic is live.\n[Person via dashboard]: nice, does it work?\n</thread_context>\n\n<@U1|Ana>: what is that?",
  );
  expect(thread).toEqual([
    { speaker: "Agent", text: "The epic is live." },
    { speaker: undefined, text: "nice, does it work?" },
  ]);
});

describe("formatSlackReply", () => {
  const nameOf = (id: string) => (id === "U0EZE" ? "Eze" : undefined);
  const reply = (markdown: string) => formatSlackReply(markdown, nameOf);

  test.each([
    [
      "a known ID reads as the name",
      "<@U0EZE> Yes, as an ads agent.",
      "@Eze Yes, as an ads agent.",
    ],
    ["an unknown ID never shows the token", "Ask <@U0NOPE> first.", "Ask @someone first."],
    ["a token with its own name", "Ask <@U0NOPE|Ana> first.", "Ask @Ana first."],
    [
      "a labelled link stays a link",
      "See <https://x.test/a|PR #4>.",
      "See [PR #4](https://x.test/a).",
    ],
    [
      "a label and URL that would break the markdown link",
      "<https://x.test/a_(b)|[draft] notes>",
      "[\\[draft\\] notes](https://x.test/a_%28b%29)",
    ],
    ["inline code", "`<@U0EZE>` is <@U0EZE>", "`<@U0EZE>` is @Eze"],
    [
      "a code block",
      "```\n<@U0EZE> <https://x.test|y>\n```\n<@U0EZE>",
      "```\n<@U0EZE> <https://x.test|y>\n```\n@Eze",
    ],
    [
      "markdown links and autolinks",
      "<@U0EZE> [a](<https://x.test/a|b>) [b](https://x.test/b) <https://x.test/c>",
      "@Eze [a](<https://x.test/a|b>) [b](https://x.test/b) <https://x.test/c>",
    ],
    ["no Slack token", "a < b, **bold** <br>", "a < b, **bold** <br>"],
  ])("%s", (_name, markdown, expected) => {
    expect(reply(markdown)).toBe(expected);
  });

  test("a citation next to a mention still links to its source", () => {
    const citation = {
      index: 1,
      kind: "url",
      ref: "https://x.test/src",
      resolvedUrl: "https://x.test/src",
      verified: "unchecked",
    } as const;
    expect(
      renderTaskCitations(reply("Ask <@U0EZE> [citation:1]."), [citation], "markdown", false),
    ).toBe("Ask @Eze [[1]](https://x.test/src).");
  });

  test("prompts have no lookup: a bare mention stays @someone and a link reads as its label", () => {
    expect(formatSlackMentions("<@U0EZE> see <https://x.test|docs>")).toBe("@someone see docs");
  });
});

describe("linkSlackPeople", () => {
  const personOf = (id: string) => (id === "U0EZE" ? { id: "u1", name: "Eze" } : undefined);
  const CHIP = "[@Eze](/people/u1)";

  test.each([
    ["a known ID", "Ask <@U0EZE> first.", `Ask ${CHIP} first.`],
    ["a known ID keeps the name in its token", "<@U0EZE|ezequiel>", "[@ezequiel](/people/u1)"],
    ["a token the swarm could not name", "<@U0EZE> (unknown user) hi", `${CHIP} hi`],
    ["an unknown ID", "Ask <@U0NOPE> or <@U0NOPE|Ana>.", "Ask <@U0NOPE> or <@U0NOPE|Ana>."],
    ["the swarm's own bot", "<@U0EZE> (that's you) go", "<@U0EZE> (that's you) go"],
    [
      "code",
      "`<@U0EZE>` <@U0EZE>\n```\n<@U0EZE>\n```",
      `\`<@U0EZE>\` ${CHIP}\n\`\`\`\n<@U0EZE>\n\`\`\``,
    ],
    [
      "a link label, because a link cannot hold a link",
      "[for <@U0EZE> [v2]](https://x.test/a) <@U0EZE>",
      `[for <@U0EZE> [v2]](https://x.test/a) ${CHIP}`,
    ],
  ])("%s", (_name, markdown, expected) => {
    expect(linkSlackPeople(markdown, personOf)).toBe(expected);
  });

  test("a citation next to a mention still links to its source", () => {
    const citation = {
      index: 1,
      kind: "url",
      ref: "https://x.test/src",
      resolvedUrl: "https://x.test/src",
      verified: "unchecked",
    } as const;
    expect(
      renderTaskCitations(
        linkSlackPeople("Ask <@U0EZE>[citation:1].", personOf),
        [citation],
        "markdown",
        false,
      ),
    ).toBe(`Ask ${CHIP}[[1]](https://x.test/src).`);
  });
});

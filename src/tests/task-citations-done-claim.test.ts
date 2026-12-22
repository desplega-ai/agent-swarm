import { describe, expect, test } from "bun:test";
import {
  blockClickableLinks,
  clickableLinks,
  linkKey,
  outputLinks,
} from "../slack/reviewed-deliverables";
import {
  doneClaim,
  renderTaskCitationSources,
  renderTaskCitations,
  stripInvalidTaskCitations,
  type TaskCitation,
  taskCitationCaptionItems,
  taskCitationIssues,
  visibleCheckClaims,
} from "../utils/task-citations";

// The done-claim phrase corpus. The store-progress refusal itself is covered
// by the core-task-verification-check e2e scenario.
const citation: TaskCitation = {
  index: 1,
  kind: "url",
  ref: "https://example.com/",
  label: "Evidence",
  resolvedUrl: "https://example.com/",
  verified: "true",
};

describe("done claims and verification claims", () => {
  test.each([
    "Done.",
    "Fixed the flaky test.",
    "Merged and working.",
    "Merged and working on prod at abc123",
    "Deployed to prod.",
    "CI is green.",
    "The page is live.",
    "CI passed.",
    "Deploy succeeded.",
    "Shipped v2.",
    "Merged #123 at abc123.",
    "B2 is fixed.",
    "Demo reset succeeded.",
    "Typecheck passes.",
  ])("%s is a done claim", (text) => {
    expect(doneClaim(text)).toBe(text);
  });

  test.each([
    "Answer",
    "Merged, not yet verified.",
    "The tests aren't passing.",
    "The tests aren’t passing.",
    "It isn’t deployed yet.",
    "The fix cannot be deployed today.",
    "Opened the PR; CI still running.",
    "Passed it to Reviewer.",
    "Replied with the merged PR.",
    "I merge once CI is green.",
    "It will be deployed.",
    "They won't merge.",
    "Added a PR-merged wake.",
    "Nothing merged.",
    "Merged fixes:",
    "- Other checks passed:",
  ])("%s is not a done claim", (text) => {
    expect(doneClaim(text)).toBeNull();
  });

  test("a blank verifies is absent: no check mark, and the citation needs a marker", () => {
    const blank = { ...citation, verifies: " \n\t " };
    expect(renderTaskCitationSources("Answer", [blank])).toBe(
      "General sources: <https://example.com/|[1]> Evidence",
    );
    expect(taskCitationIssues("Answer", [blank]).unreferenced).toEqual([1]);
    const real = { ...citation, verifies: "  page   loads 200 " };
    expect(renderTaskCitationSources("Answer", [real])).toBe(
      "General sources: <https://example.com/|[1]> ✓ page loads 200",
    );
    expect(taskCitationIssues("Answer", [real]).unreferenced).toEqual([]);
  });

  test("citations proving the same claim merge into one ✓ item and one inline check", () => {
    const second = {
      ...citation,
      index: 2,
      ref: "https://ci.example.com/",
      resolvedUrl: "https://ci.example.com/",
      verifies: "page loads   200",
    };
    const proofs = [{ ...citation, verifies: "page loads 200" }, second, { ...citation, index: 3 }];
    expect(
      renderTaskCitationSources("Up [citation:1] [citation:2], see [citation:3]", proofs),
    ).toBe(
      "Sources: <https://example.com/|[1]> <https://ci.example.com/|[2]> ✓ page loads 200 · <https://example.com/|[3]> Evidence",
    );
    expect(
      renderTaskCitations(
        "Up [citation:1] [citation:2], see [citation:3].",
        proofs,
        "markdown",
        false,
        true,
      ),
    ).toBe("Up [✓](#verified-1), see [[3]](https://example.com/).");
    // Only the second proof is cited: it draws the check.
    expect(renderTaskCitations("Up [citation:2].", proofs, "markdown", false, true)).toBe(
      "Up [✓](#verified-2).",
    );
    // Off by default.
    expect(renderTaskCitations("Up [citation:1].", proofs, "markdown", false)).toBe(
      "Up [[1]](https://example.com/).",
    );
  });

  const sameClaim: TaskCitation[] = [
    { ...citation, verifies: "page loads 200" },
    {
      ...citation,
      index: 2,
      ref: "https://ci.example.com/",
      resolvedUrl: "https://ci.example.com/",
      verifies: "page loads 200",
    },
  ];

  test("a claim draws one inline check, at its first marker in the text", () => {
    expect(
      renderTaskCitations(
        "Up [citation:2] and stable [citation:1], again [citation:1].",
        sameClaim,
        "markdown",
        false,
        true,
      ),
    ).toBe("Up [✓](#verified-2) and stable, again.");
    expect(
      renderTaskCitations("A [citation:1]. B [citation:1].", sameClaim, "markdown", false, true),
    ).toBe("A [✓](#verified-1). B.");
  });

  test("a merged claim goes under Sources when the text cites any of its proofs", () => {
    expect(renderTaskCitationSources("Up [citation:2].", sameClaim)).toBe(
      "Sources: <https://example.com/|[1]> <https://ci.example.com/|[2]> ✓ page loads 200",
    );
    expect(renderTaskCitationSources("Up.", sameClaim)).toBe(
      "General sources: <https://example.com/|[1]> <https://ci.example.com/|[2]> ✓ page loads 200",
    );
  });

  test("Slack draws a verified claim as one check linked to its proof", () => {
    expect(
      renderTaskCitations(
        "Up [citation:2] and stable [citation:1].",
        sameClaim,
        "slack",
        false,
        true,
      ),
    ).toBe("Up <https://ci.example.com/|✓> and stable.");
    // A proof without a link borrows its claim's linked proof; none linked, the check is plain.
    const memoryProof = { ...sameClaim[0]!, kind: "memory" as const, resolvedUrl: null };
    expect(
      renderTaskCitations("Up [citation:1].", [memoryProof, sameClaim[1]!], "slack", false, true),
    ).toBe("Up <https://ci.example.com/|✓>.");
    expect(renderTaskCitations("Up [citation:1].", [memoryProof], "slack", false, true)).toBe(
      "Up ✓.",
    );
  });

  test("the Slack caption counts checks and leaves out links the body already has", () => {
    const citations: TaskCitation[] = [
      ...sameClaim,
      {
        ...citation,
        index: 3,
        label: "Spec",
        ref: "https://docs.example.com/spec#intro",
        resolvedUrl: "https://docs.example.com/spec#intro",
      },
      {
        ...citation,
        index: 4,
        label: "Changelog",
        ref: "https://docs.example.com/changelog",
        resolvedUrl: "https://docs.example.com/changelog",
      },
      {
        ...citation,
        index: 5,
        label: "Guide",
        ref: "https://guide.example.com/",
        resolvedUrl: "https://guide.example.com/",
        general: true,
      },
    ];
    // The body links the spec inline, Slack-wrapped and with a trailing slash.
    const text =
      "Up [citation:1], per <https://docs.example.com/spec/|the spec> [citation:3] and [citation:4].";
    const inline = new Set(outputLinks(text).map(linkKey));
    expect(
      taskCitationCaptionItems(text, citations, true, (url) => inline.has(linkKey(url))),
    ).toEqual([
      "✓ 1 checked (2 sources)",
      "<https://docs.example.com/changelog|[4]> Changelog",
      "📚 <https://guide.example.com/|Guide>",
    ]);
    // Checks off, a verification is an ordinary source and nothing is skipped.
    expect(taskCitationCaptionItems(text, citations, false)).toEqual([
      "<https://example.com/|[1]> Evidence",
      "<https://docs.example.com/spec#intro|[3]> Spec",
      "<https://docs.example.com/changelog|[4]> Changelog",
      "📚 <https://ci.example.com/|Evidence>",
      "📚 <https://guide.example.com/|Guide>",
    ]);
  });

  test("texts of one Slack reply share their checks: one per claim across all of them", () => {
    const drawn = new Map<string, string>();
    const render = (text: string) =>
      renderTaskCitations(text, sameClaim, "slack", false, true, drawn);
    expect(render("Up [citation:1].")).toBe("Up <https://example.com/|✓>.");
    // The second section cites the same claim through its other proof: no second check.
    expect(render("Still up [citation:2].")).toBe("Still up.");
    expect([...drawn]).toEqual([["page loads 200", "<https://example.com/|✓>"]]);
    // A separate render (the notification text) starts over.
    expect(renderTaskCitations("Up [citation:2].", sameClaim, "slack", false, true)).toBe(
      "Up <https://ci.example.com/|✓>.",
    );
  });

  test("a verification with no visible check keeps a linked check in the caption", () => {
    const docs: TaskCitation = {
      ...citation,
      index: 3,
      ref: "https://docs.example.com/",
      resolvedUrl: "https://docs.example.com/",
      verifies: "Docs published",
    };
    const citations = [...sameClaim, docs];
    const drawn = new Map<string, string>();
    renderTaskCitations("Up [citation:1].", citations, "slack", false, true, drawn);
    expect(
      taskCitationCaptionItems(
        "Up [citation:1].",
        citations,
        true,
        undefined,
        new Set(drawn.keys()),
      ),
    ).toEqual(["✓ 1 checked (2 sources)", "<https://docs.example.com/|✓> Docs published"]);
    // No check drawn at all (cut off, or never marked): every claim carries its own link.
    expect(taskCitationCaptionItems("No markers.", citations, true, undefined, new Set())).toEqual([
      "<https://example.com/|✓> page loads 200",
      "<https://docs.example.com/|✓> Docs published",
    ]);
    // Without a drawn set, a claim the text cites counts as drawn.
    expect(taskCitationCaptionItems("Up [citation:2].", citations, true)).toEqual([
      "✓ 1 checked (2 sources)",
      "<https://docs.example.com/|✓> Docs published",
    ]);
  });

  test("a marker in code stays as written and leaves the claim's check to prose or the caption", () => {
    const drawn = new Map<string, string>();
    const render = (text: string) =>
      renderTaskCitations(text, sameClaim, "slack", false, true, drawn);
    // Code only: nothing drawn, so the caption carries the claim's linked check.
    expect(render("Cite with `[citation:1]`.")).toBe("Cite with `[citation:1]`.");
    expect(drawn.size).toBe(0);
    expect(taskCitationCaptionItems("", sameClaim, true, undefined, new Set(drawn.keys()))).toEqual(
      ["<https://example.com/|✓> page loads 200"],
    );
    // Code in one section, prose in the next: the prose draws the clickable check.
    expect(render("Up [citation:2].")).toBe("Up <https://ci.example.com/|✓>.");
    expect([...drawn.keys()]).toEqual(["page loads 200"]);
    // In one text, and in fences and Markdown, code never consumes the check.
    expect(
      renderTaskCitations(
        "```\n[citation:2]\n```\n`[citation:1]` up [citation:1].",
        sameClaim,
        "markdown",
        false,
        true,
      ),
    ).toBe("```\n[citation:2]\n```\n`[citation:1]` up [✓](#verified-1).");
  });

  test("a quoted ``` inside a fence does not close it, so the next paragraph's marker draws the check", () => {
    const sample =
      '```js\nconst fence = "```";\nconst cite = "[citation:1]";\n```\n\nUp [citation:2].';
    expect(renderTaskCitations(sample, sameClaim, "slack", false, true)).toBe(
      '```js\nconst fence = "```";\nconst cite = "[citation:1]";\n```\n\nUp <https://ci.example.com/|✓>.',
    );
    // Only a line of the opening char, at least as long, closes a fence; ~~~ and an unclosed fence too.
    expect(
      renderTaskCitations(
        "````\n```\n[citation:2]\n````\n~~~\n[citation:2]",
        sameClaim,
        "slack",
        false,
        true,
      ),
    ).toBe("````\n```\n[citation:2]\n````\n~~~\n[citation:2]");
    // A one-line ```code``` is an inline span, not a fence opener.
    expect(
      renderTaskCitations("```[citation:1]``` up [citation:2].", sameClaim, "slack", false, true),
    ).toBe("```[citation:1]``` up <https://ci.example.com/|✓>.");
  });

  test("only checks still in the shown text count as drawn", () => {
    const drawn = new Map([
      ["a", "<https://a.example.com/|✓>"],
      ["b", "✓"],
      ["c", "<https://c.example.com/|✓>"],
    ]);
    const full = "A <https://a.example.com/|✓>, b ✓, c <https://c.example.com/|✓>.";
    expect([...visibleCheckClaims(full, drawn)]).toEqual(["a", "b", "c"]);
    expect([...visibleCheckClaims(full.slice(0, full.indexOf(", c")), drawn)]).toEqual(["a", "b"]);
  });

  test("links in code are not clickable, and citation links are not body links", () => {
    const text = [
      "See `https://guide.example.com/` and <https://pr.example.com/7|PR 7>.",
      "```",
      "curl https://fenced.example.com/",
      "```",
      "Proof <https://ci.example.com/|✓> and <https://docs.example.com/|[2]>; \\`https://escaped.example.com/ \\`",
    ].join("\n");
    expect(clickableLinks(text)).toEqual([
      "https://pr.example.com/7",
      "https://escaped.example.com/",
    ]);
    expect(
      blockClickableLinks([
        { type: "section", text: { type: "mrkdwn", text: "`https://code.example.com/`" } },
        { type: "section", text: { type: "plain_text", text: "https://plain.example.com/" } },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              url: "https://button.example.com/",
              text: { type: "plain_text", text: "Open" },
            },
          ],
        },
        { type: "markdown", text: "[Spec](https://spec.example.com/)" },
      ]),
    ).toEqual(["https://button.example.com/", "https://spec.example.com/"]);
  });
});

test.each([
  "Use `[citation:9]` here",
  "```\n[citation:9]\n```",
])("markers in code are not citations: %j", (text) => {
  expect(taskCitationIssues(text, []).missingEntries).toEqual([]);
  expect(stripInvalidTaskCitations(text, [])).toBe(text);
});

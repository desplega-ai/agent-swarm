import { describe, expect, test } from "bun:test";
import { linkKey, outputLinks } from "../slack/reviewed-deliverables";
import {
  doneClaim,
  renderTaskCitationSources,
  renderTaskCitations,
  type TaskCitation,
  taskCitationCaptionItems,
  taskCitationIssues,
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
});

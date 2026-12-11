import { describe, expect, test } from "bun:test";
import {
  doneClaim,
  renderTaskCitationSources,
  renderTaskCitations,
  type TaskCitation,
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
    // Off by default, and never on Slack.
    expect(renderTaskCitations("Up [citation:1].", proofs, "markdown", false)).toBe(
      "Up [[1]](https://example.com/).",
    );
    expect(renderTaskCitations("Up [citation:1].", proofs, "slack", false, true)).toBe(
      "Up <https://example.com/|[1]>.",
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
});

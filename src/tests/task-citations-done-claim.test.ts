import { describe, expect, test } from "bun:test";
import {
  doneClaim,
  renderTaskCitationSources,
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
});

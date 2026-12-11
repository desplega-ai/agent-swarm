import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskCitation } from "../../../../../src/utils/task-citations";

// The root-level test run cannot resolve ui's `@/` alias (same pattern as client.test.tsx).
mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/components/ui/tooltip", () => require("../ui/tooltip"));
mock.module("@/components/ui/popover", () => require("../ui/popover"));
mock.module("@/lib/json-render/tip", () => require("../../lib/json-render/tip"));

const { rehypeVerifiedChecks, TaskCitationSources, TaskVerifiedChecks, verifiedCheckComponents } =
  await import("./task-citation-sources");
const { TooltipProvider } = await import("../ui/tooltip");
const { defaultRehypePlugins, Streamdown } = await import("streamdown");
const { renderTaskCitations } = await import("../../../../../src/utils/task-citations");

const base: TaskCitation = {
  index: 1,
  kind: "url",
  ref: "https://example.com/release",
  label: "Release page",
  resolvedUrl: "https://example.com/release",
  verified: "unchecked",
};

function render(output: string, citations: TaskCitation[]): string {
  return renderToStaticMarkup(
    <TooltipProvider>
      <TaskCitationSources text={output} citations={citations} />
    </TooltipProvider>,
  );
}

function renderChecks(_output: string, citations: TaskCitation[]): string {
  return renderToStaticMarkup(
    <TooltipProvider>
      <TaskVerifiedChecks citations={citations} />
    </TooltipProvider>,
  );
}

describe("TaskCitationSources", () => {
  test("a verification shows its label in the sources line, with no check or claim", () => {
    const html = render("Merged and working.", [
      { ...base, verifies: "release page loads 200 at abc123" },
    ]);
    expect(html).toContain("General sources:");
    expect(html).toContain("Release page");
    expect(html).not.toContain("Verified");
    expect(html).not.toContain("release page loads 200");
    expect(html).not.toContain("✓");
  });

  test("a plain source has no check, and a dropped one does not render", () => {
    const html = render("Answer [citation:1].", [
      base,
      { ...base, index: 2, verified: "false", verifies: "page loads" },
    ]);
    expect(html).toContain("Sources:");
    expect(html).toContain('href="https://example.com/release"');
    expect(html).not.toContain("Verified");
    expect(html).not.toContain("[2]");
  });

  test("inlineVerified leaves verifications out, plain sources stay", () => {
    const html = renderToStaticMarkup(
      <TaskCitationSources
        text="Deployed [citation:1], see [citation:2]."
        citations={[
          { ...base, verifies: "release page loads 200" },
          { ...base, index: 2, label: "Changelog" },
        ]}
        inlineVerified
      />,
    );
    expect(html).toContain("Changelog");
    expect(html).not.toContain("Release page");
    expect(
      renderToStaticMarkup(
        <TaskCitationSources
          text="Deployed [citation:1]."
          citations={[{ ...base, verifies: "release page loads 200" }]}
          inlineVerified
        />,
      ),
    ).toBe("");
  });
});

const proofs: TaskCitation[] = [
  { ...base, verifies: "release page loads 200" },
  {
    ...base,
    index: 2,
    label: "CI run",
    ref: "https://ci.example.com/1",
    resolvedUrl: "https://ci.example.com/1",
    verifies: " release page  loads 200 ",
  },
];

describe("inline verified check", () => {
  test("the marker draws as one check through Streamdown's own plugins", () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <Streamdown
          components={verifiedCheckComponents(proofs)}
          rehypePlugins={[...Object.values(defaultRehypePlugins), rehypeVerifiedChecks]}
        >
          {renderTaskCitations(
            "Deployed [citation:1][citation:2].",
            proofs,
            "markdown",
            false,
            true,
          )}
        </Streamdown>
      </TooltipProvider>,
    );
    expect(html.match(/aria-label="Verified: release page loads 200"/g)).toHaveLength(1);
    // Two linked proofs: the check opens their list, so Tab can reach each one.
    expect(html).toMatch(/<button [^>]*aria-label="Verified[^>]*aria-haspopup="dialog"/);
    expect(html).not.toContain("[1]");
    expect(html).not.toContain("#verified");
  });

  test("an author's own #verified-N link stays a link", () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <Streamdown
          components={verifiedCheckComponents(proofs)}
          rehypePlugins={[...Object.values(defaultRehypePlugins), rehypeVerifiedChecks]}
        >
          {renderTaskCitations(
            "Read [the verified section](#verified-1). Deployed [citation:1].",
            proofs,
            "markdown",
            false,
            true,
          )}
        </Streamdown>
      </TooltipProvider>,
    );
    // Streamdown draws a link as its own link control.
    expect(html).toMatch(/data-streamdown="link"[^>]*>the verified section</);
    expect(html.match(/aria-label="Verified: release page loads 200"/g)).toHaveLength(1);
  });
});

describe("TaskVerifiedChecks", () => {
  test("citations proving the same claim share one check", () => {
    const html = renderChecks("Deployed.", [
      ...proofs,
      { ...base, index: 3, verifies: "tests pass" },
    ]);
    expect(html.match(/aria-label="Verified: release page loads 200"/g)).toHaveLength(1);
    expect(html.match(/aria-label="Verified: /g)).toHaveLength(2);
  });

  test("with evidence the check is a link, so Enter on it follows the evidence", () => {
    const html = renderChecks("Merged.", [{ ...base, verifies: "release page loads 200" }]);
    expect(html).toMatch(
      /<a [^>]*href="https:\/\/example\.com\/release"[^>]*aria-label="Verified: release page loads 200"/,
    );
    expect(html).toContain('target="_blank"');
  });

  test("with several linked proofs the check is a button that opens their list", () => {
    const html = renderChecks("Deployed.", proofs);
    expect(html).toMatch(
      /<button [^>]*aria-label="Verified: release page loads 200"[^>]*aria-haspopup="dialog"/,
    );
    expect(html).not.toMatch(/<a [^>]*aria-label="Verified/);
  });

  test("without evidence the check is a button", () => {
    const html = renderChecks("Ran it.", [
      { ...base, kind: "memory", ref: "m1", resolvedUrl: null, verifies: "ran locally" },
    ]);
    expect(html).toMatch(/<button[^>]*aria-label="Verified: ran locally"/);
  });

  test("no verification, or only a dropped one, draws nothing", () => {
    expect(renderChecks("Answer [citation:1].", [base])).toBe("");
    expect(renderChecks("Answer.", [{ ...base, verified: "false", verifies: "page loads" }])).toBe(
      "",
    );
  });

  test.each(["", " \n\t "])("a blank ref (%j) draws no check", (ref) => {
    const blank = { ...base, kind: "slack" as const, ref, resolvedUrl: null };
    expect(renderChecks("Done.", [{ ...blank, verifies: "check passed" }])).toBe("");
  });
});

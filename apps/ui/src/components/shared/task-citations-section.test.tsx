import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskCitation } from "../../../../../src/utils/task-citations";

// The root-level test run cannot resolve ui's `@/` alias (same pattern as client.test.tsx).
mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/components/ui/badge", () => require("../ui/badge"));
mock.module("@/components/shared/in-app-or-external-link", () =>
  require("./in-app-or-external-link"),
);
mock.module("@/components/shared/collapsible-section", () => ({
  CollapsibleSection: ({ title, children }: { title: string; children: ReactNode }) => (
    <section>
      <h3>{title}</h3>
      {children}
    </section>
  ),
}));
mock.module("@/hooks/use-comb-links", () => ({ useCombLinks: () => () => null }));

const { TaskCitationsSection } = await import("./task-citations-section");

const base: TaskCitation = {
  index: 1,
  kind: "url",
  ref: "https://example.com/release",
  label: "Release page",
  resolvedUrl: "https://example.com/release",
  verified: "unchecked",
};

function render(output: string, citations: TaskCitation[]): string {
  return renderToStaticMarkup(<TaskCitationsSection output={output} citations={citations} />);
}

describe("TaskCitationsSection verifications", () => {
  test("a markerless verification is valid and shows the claim it verifies", () => {
    const html = render("Merged and working.", [
      { ...base, verifies: "release page loads 200 at abc123" },
    ]);
    expect(html).toContain(">verification<");
    expect(html).not.toContain("not referenced");
    expect(html).toContain("✓ Verifies: release page loads 200 at abc123");
  });

  test("a blank verifies is absent: the markerless citation is still flagged", () => {
    const html = render("Answer.", [{ ...base, verifies: "   " }]);
    expect(html).toContain("not referenced");
    expect(html).not.toContain("Verifies:");
  });

  test("a dropped verification stays dropped", () => {
    const html = render("Answer.", [{ ...base, verified: "false", verifies: "page loads" }]);
    expect(html).toContain(">dropped<");
    expect(html).not.toContain(">verification<");
    expect(html).not.toContain("Verifies:");
  });
});

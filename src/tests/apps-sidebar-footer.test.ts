import { describe, expect, test } from "bun:test";
import { parseAppDefinition } from "../apps/definition";

/** `sidebarFooter`: an extra root like `headerActions`, valid only in the sidebar layout. */

function definition(page: Record<string, unknown>) {
  return {
    models: {},
    layout: "sidebar",
    pages: {
      home: {
        title: "Home",
        root: "body",
        elements: {
          body: { type: "Text", props: { content: "body" } },
          foot: { type: "Text", props: { content: "footer" } },
        },
        ...page,
      },
    },
    defaultPage: "home",
  };
}

async function issuesFor(page: Record<string, unknown>) {
  const parsed = await parseAppDefinition(definition(page));
  return parsed.success ? [] : parsed.issues.map((issue) => `${issue.path}: ${issue.message}`);
}

describe("sidebarFooter validation", () => {
  test("an element outside root's tree renders as the footer", async () => {
    expect(await issuesFor({ sidebarFooter: "foot" })).toEqual([]);
  });

  test("a missing element, the root itself, or a non-sidebar layout are rejected", async () => {
    expect(await issuesFor({ sidebarFooter: "nope" })).toContain(
      'pages.home.sidebarFooter: element "nope" not found',
    );
    expect((await issuesFor({ sidebarFooter: "body" })).join()).toContain("already rendered");
    const plain = await parseAppDefinition({
      ...definition({ sidebarFooter: "foot" }),
      layout: undefined,
    });
    expect(plain.success).toBe(false);
  });
});

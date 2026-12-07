import { describe, expect, test } from "bun:test";
import { parseAppDefinition } from "../apps/definition";

const definition = await Bun.file(
  new URL("./fixtures/catalog-table-definition.json.txt", import.meta.url),
).json();

type Elements = Record<string, { type: string; props: Record<string, unknown> }>;

function withProps(elementId: string, props: Record<string, unknown>) {
  const copy = structuredClone(definition);
  const elements = copy.pages.main.elements as Elements;
  elements[elementId]!.props = { ...elements[elementId]!.props, ...props };
  return copy;
}

async function issuesFor(input: unknown) {
  const parsed = await parseAppDefinition(input);
  return parsed.success ? [] : parsed.issues;
}

describe("Table list layer and icons", () => {
  test("the example app with row click, new column kinds and icons passes validation", async () => {
    const parsed = await parseAppDefinition(definition);
    if (!parsed.success) console.error(parsed.issues);
    expect(parsed.success).toBe(true);
  });

  test("onRowClick is an action chain with $row checked against the model", async () => {
    const issues = await issuesFor(
      withProps("table", {
        onRowClick: [
          {
            action: "app.navigate",
            params: { page: "main", params: { panel: { $row: "ownr" } } },
          },
        ],
      }),
    );
    expect(
      issues.some((i) => i.path.startsWith("pages.main.elements.table.props.onRowClick")),
    ).toBe(true);
  });
});

describe("Table row selection", () => {
  const idIssue = (issues: { path: string }[]) =>
    issues.filter((i) => i.path === "pages.main.elements.table.props.id");

  test("selectable without an id is rejected at props.id", async () => {
    const issues = await issuesFor(withProps("table", { selectable: true }));
    expect(idIssue(issues)).toHaveLength(1);
    expect(idIssue(issues)[0]!.message).toContain("/ui/<id>/selected");
  });
});

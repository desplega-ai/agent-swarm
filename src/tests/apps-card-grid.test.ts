import { describe, expect, test } from "bun:test";
import { parseAppDefinition } from "../apps/definition";

/**
 * Validator coverage for `CardGrid` and the Table column `format` template.
 * Pure `parseAppDefinition` calls — no DB, no HTTP — mirroring
 * `apps-catalog-additions.test.ts`.
 */

type Element = { type: string; props?: Record<string, unknown>; children?: string[] };

function appWith(elements: Record<string, Element>) {
  return {
    models: {
      doc: {
        columns: {
          title: { kind: "string", required: true },
          author: { kind: "string" },
          cover: { kind: "string" },
          status: { kind: "enum", enum: ["draft", "published"], default: "draft" },
        },
      },
    },
    queries: {
      docs: { model: "doc" },
      docById: { model: "doc", filter: { id: { $param: "doc" } } },
    },
    pages: {
      main: { title: "Main", root: "root", elements },
      detail: {
        title: "Detail",
        params: { doc: { kind: "string" }, position: { kind: "number" } },
        root: "detailRoot",
        elements: { detailRoot: { type: "Text", props: { content: "Detail" } } },
      },
    },
    defaultPage: "main",
  };
}

async function issuesFor(input: unknown) {
  const parsed = await parseAppDefinition(input);
  return parsed.success ? [] : parsed.issues;
}

function cardGrid(props: Record<string, unknown>) {
  return appWith({
    root: { type: "Stack", props: {}, children: ["cards"] },
    cards: {
      type: "CardGrid",
      props: {
        data: { $state: "/queries/docs/data" },
        loading: { $state: "/queries/docs/loading" },
        error: { $state: "/queries/docs/error" },
        titleKey: "title",
        ...props,
      },
    },
  });
}

const navigateToDetail = [
  { action: "app.navigate", params: { page: "detail", params: { doc: { $row: "id" } } } },
];

describe("CardGrid", () => {
  test("onClick running app.navigate to a declared page with $row params passes", async () => {
    const issues = await issuesFor(
      cardGrid({
        imageKey: "cover",
        fields: [
          { key: "author" },
          { key: "createdAt", kind: "date" },
          { key: "status", kind: "badge", tones: { published: "success" } },
        ],
        columns: { base: 1, md: 2, lg: 4 },
        emptyMessage: "No documents yet",
        onClick: navigateToDetail,
      }),
    );
    if (issues.length > 0) console.error(issues);
    expect(issues).toEqual([]);
  });
});

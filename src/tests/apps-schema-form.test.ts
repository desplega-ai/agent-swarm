import { describe, expect, test } from "bun:test";
import { parseAppDefinition } from "../apps/definition";

/**
 * Validator coverage for the `SchemaForm` component: its `onChange` action
 * chain and the `$state` `rowId` binding a nested-document editor persists
 * with. Pure `parseAppDefinition` calls — no DB, no HTTP.
 */

async function expectParseIssue(definition: unknown, message: string): Promise<void> {
  const parsed = await parseAppDefinition(definition);
  expect(parsed.success).toBe(false);
  if (parsed.success) return;
  expect(parsed.issues.some((entry) => entry.message.includes(message))).toBe(true);
}

/**
 * A definition with a `screen` model and a `SchemaForm` whose `onChange` chain
 * runs an `app.mutate` against the named model.
 */
function schemaFormDefinition(model = "screen", id = "props") {
  return {
    models: {
      screen: { columns: { doc: { kind: "json" } } },
    },
    queries: {},
    pages: {
      main: {
        root: "root",
        elements: {
          root: { type: "Stack", props: {}, children: ["props"] },
          props: {
            type: "SchemaForm",
            props: {
              id,
              schema: { type: "object", properties: { title: { type: "string" } } },
              onChange: [
                {
                  action: "app.mutate",
                  params: { model, op: "update", rowId: "r1", values: { doc: { $form: "" } } },
                },
              ],
            },
          },
        },
      },
    },
    defaultPage: "main",
  };
}

describe("SchemaForm validation", () => {
  test("accepts a SchemaForm onChange app.mutate chain against a declared model", async () => {
    const parsed = await parseAppDefinition(schemaFormDefinition());
    expect(parsed.success).toBe(true);
  });
});

describe("SchemaForm id", () => {
  test.each(["a/b", "__proto__"])("rejects the id %p", async (id) => {
    await expectParseIssue(schemaFormDefinition("screen", id), "SchemaForm id must match");
  });
});

/**
 * A document-editing page: a Tree selects an element of a row's `doc`, and a
 * SchemaForm merges edits into it (`baseDoc` + `nodeKey`) and persists the
 * whole doc with an `app.mutate` keyed by the route param.
 */
function documentEditorDefinition(rowId: unknown) {
  return {
    models: { screen: { columns: { doc: { kind: "json" }, name: { kind: "string" } } } },
    queries: { screenById: { model: "screen", filter: { id: { $param: "screenId" } }, limit: 1 } },
    pages: {
      editor: {
        params: { screenId: { kind: "string", required: true } },
        root: "root",
        elements: {
          root: { type: "Stack", props: {}, children: ["tree", "props"] },
          tree: {
            type: "Tree",
            props: { id: "tree", nodes: { $state: "/queries/screenById/data/0/doc" } },
          },
          props: {
            type: "SchemaForm",
            props: {
              id: "props",
              schema: { $state: "/ui/props/schema" },
              baseDoc: { $state: "/queries/screenById/data/0/doc" },
              nodeKey: { $state: "/ui/tree/value" },
              onChange: [
                {
                  action: "app.mutate",
                  params: {
                    model: "screen",
                    op: "update",
                    rowId,
                    values: { doc: { $state: "/ui/props/value" } },
                  },
                },
              ],
            },
          },
        },
      },
    },
    defaultPage: "editor",
  };
}

describe("app.mutate rowId binding", () => {
  test("accepts a $state rowId bound to a route param (editor persists by screenId)", async () => {
    const parsed = await parseAppDefinition(
      documentEditorDefinition({ $state: "/route/params/screenId" }),
    );
    expect(parsed.success).toBe(true);
  });
});

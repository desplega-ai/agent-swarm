import { describe, expect, test } from "bun:test";
import { parseAppDefinition } from "../apps/definition";

/**
 * Validator coverage for the agent-fs `Files` and `File` components: literal
 * paths must be absolute without `..`, bound paths pass, and `Files.onSelect`
 * is a `$row` chain over the entry fields. Pure `parseAppDefinition` calls.
 */

const el = (id: string) => `pages.docs.elements.${id}`;

function filesDefinition(
  filesProps: Record<string, unknown> = {},
  fileProps: Record<string, unknown> = {},
) {
  return {
    models: { note: { columns: { title: { kind: "string" } } } },
    pages: {
      docs: {
        title: "Docs",
        params: { file: { kind: "string" } },
        root: "root",
        elements: {
          root: { type: "Split", props: {}, children: ["docs", "viewer"] },
          docs: {
            type: "Files",
            props: {
              path: "/apps/launch-tracker/docs",
              mode: "browser",
              selectedPath: { $state: "/route/params/file" },
              emptyMessage: "No docs yet",
              onSelect: [
                {
                  action: "app.navigate",
                  params: { page: "docs", params: { file: { $row: "path" } } },
                },
              ],
              ...filesProps,
            },
          },
          viewer: {
            type: "File",
            props: { path: { $state: "/route/params/file" }, fill: true, ...fileProps },
          },
        },
      },
    },
    defaultPage: "docs",
  };
}

async function issuesFor(input: unknown) {
  const parsed = await parseAppDefinition(input);
  return parsed.success ? [] : parsed.issues;
}

describe("Files and File validation", () => {
  test("the plan's list + viewer page validates", async () => {
    const issues = await issuesFor(filesDefinition());
    if (issues.length > 0) console.error(issues);
    expect(issues).toEqual([]);
  });

  test.each([
    ["relative", "apps/docs"],
    ["parent segment", "/apps/../secrets"],
  ])("rejects a %s Files path", async (_label, path) => {
    const issues = await issuesFor(filesDefinition({ path }));
    expect(issues.map((i) => i.path)).toContain(`${el("docs")}.props.path`);
  });
});

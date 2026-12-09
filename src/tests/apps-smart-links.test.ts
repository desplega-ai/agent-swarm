import { describe, expect, test } from "bun:test";
import { parseAppDefinition } from "../apps/definition";

/**
 * Validator coverage for smart links (`href` / `linkLabel`, the `link` field
 * kind), the Table column `hint` and `popover`. Pure `parseAppDefinition`
 * calls, like `apps-card-grid.test.ts`.
 */

type Element = { type: string; props?: Record<string, unknown>; children?: string[] };

function appWith(elements: Record<string, Element>) {
  return {
    models: {
      pr: {
        columns: {
          repo: { kind: "string" },
          number: { kind: "number" },
          title: { kind: "string" },
          url: { kind: "string" },
          mergeReason: { kind: "string" },
          ci: { kind: "string" },
          workUrl: { kind: "string" },
        },
      },
    },
    queries: { prs: { model: "pr" } },
    pages: { main: { title: "Main", root: "root", elements } },
    defaultPage: "main",
  };
}

async function issuesFor(input: unknown) {
  const parsed = await parseAppDefinition(input);
  return parsed.success ? [] : parsed.issues;
}

const BOUND = {
  data: { $state: "/queries/prs/data" },
  loading: { $state: "/queries/prs/loading" },
  error: { $state: "/queries/prs/error" },
};

const table = (columns: unknown[]) =>
  appWith({
    root: { type: "Stack", props: {}, children: ["t"] },
    t: { type: "Table", props: { ...BOUND, columns } },
  });

describe("Table smart links", () => {
  test("href, linkLabel, hint and a popover with DetailList fields pass", async () => {
    const issues = await issuesFor(
      table([
        {
          key: "number",
          label: "PR",
          format: "{{repo}}#{{number}}",
          href: "url",
          hint: "The pull request",
          popover: {
            title: "{{title}}",
            trigger: "hover",
            fields: [
              { key: "mergeReason", label: "Merge detail" },
              { key: "ci", kind: "badge", tones: { green: "success" } },
              { key: "title", kind: "link", href: "url", linkLabel: "{{repo}}#{{number}}" },
            ],
          },
        },
        { key: "workUrl", kind: "link", linkLabel: "Task" },
      ]),
    );
    expect(issues).toEqual([]);
  });
});

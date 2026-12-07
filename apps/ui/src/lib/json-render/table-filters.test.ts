import { describe, expect, mock, test } from "bun:test";
import { applyColumnFilters, type FilterColumn } from "./table-filters";

// `format-value` pulls `@/lib/utils`; resolve it the way format-value.test.ts does.
mock.module("@/lib/utils", () => require("../utils"));

const columns: FilterColumn[] = [
  { key: "title", label: "Title" },
  { key: "ci", label: "CI on head", kind: "badge", muted: ["none"] },
  { key: "draft", label: "Draft", kind: "boolean" },
  { key: "n", kind: "number" },
  { key: "pr", kind: undefined, format: "{{repo}}#{{n}}" },
];
const byKey = new Map(columns.map((c) => [c.key, c]));
const read = (row: Record<string, unknown>, column: FilterColumn) =>
  column.format ? `${row.repo}#${row.n}` : row[column.key];

const rows = [
  { title: "fix: a", ci: "green", draft: false, n: 1, repo: "x" },
  { title: "feat: b", ci: "green", draft: true, n: 2, repo: "x" },
  { title: "fix: c", ci: "red", draft: false, n: 3, repo: "y" },
  { title: "chore: d", ci: "none", draft: false, n: 4, repo: "y" },
  { title: "docs: e", ci: null, draft: "true", n: 5, repo: "y" },
];

describe("matching", () => {
  test("a values filter is OR within the column and AND across columns", () => {
    const hit = (filters: Parameters<typeof applyColumnFilters>[1]) =>
      applyColumnFilters(rows, filters, byKey, read).map((r) => r.title);
    expect(hit({ ci: ["green", "red"] })).toEqual(["fix: a", "feat: b", "fix: c"]);
    expect(hit({ ci: ["green"], draft: ["false"] })).toEqual(["fix: a"]);
    expect(hit({})).toHaveLength(5);
  });
});

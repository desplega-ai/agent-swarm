import { describe, expect, test } from "bun:test";
import type { DiffChange } from "../agent-fs/types";
import { DIFF_MAX_ROWS, diffLines, diffRows } from "./diff-lines";

const add = (content: string, newLine?: number): DiffChange => ({ type: "add", content, newLine });

describe("diffRows cap", () => {
  test("the default limit keeps big diffs to DIFF_MAX_ROWS rows plus the cap row", () => {
    const lines = diffLines(Array.from({ length: DIFF_MAX_ROWS + 250 }, (_, i) => add(`l${i}`)));
    const rows = diffRows(lines);
    expect(rows).toHaveLength(DIFF_MAX_ROWS + 1);
    expect(rows.at(-1)).toEqual({ kind: "cap", lines: 250 });
    expect(diffRows(lines.slice(0, DIFF_MAX_ROWS)).some((row) => row.kind === "cap")).toBe(false);
  });
});

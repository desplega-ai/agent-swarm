import { describe, expect, test } from "bun:test";
import type { AppRow } from "../apps/row-store";
import { sortRowsByColumn } from "../http/apps";

describe("sortRowsByColumn", () => {
  test("does not mutate its input and keeps ties stable", () => {
    const rows: AppRow[] = [
      { id: "a", at: "2026-01-01T00:00:00Z" },
      { id: "b", at: "2026-01-01T00:00:00.000Z" },
      { id: "c", at: "2025-01-01T00:00:00Z" },
    ];
    const sorted = sortRowsByColumn(rows, "at", "asc", true);
    expect(sorted.map((r) => r.id)).toEqual(["c", "a", "b"]);
    expect(rows.map((r) => r.id)).toEqual(["a", "b", "c"]);
  });
});

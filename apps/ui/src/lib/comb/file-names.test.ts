import { describe, expect, test } from "bun:test";
import { normalizeRelativePath } from "./file-names";

describe("normalizeRelativePath", () => {
  test("an empty name or a dot segment is an error", () => {
    expect(normalizeRelativePath("  / ")).toEqual({ error: "Enter a name." });
    expect(normalizeRelativePath("a/../b")).toEqual({
      error: "Paths cannot contain . or .. segments.",
    });
    expect(normalizeRelativePath("./a")).toHaveProperty("error");
  });
});

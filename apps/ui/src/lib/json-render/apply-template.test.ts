import { describe, expect, test } from "bun:test";
import { applyTemplate } from "./apply-template";

describe("applyTemplate", () => {
  test("replaces each {{field}} with the row value", () => {
    expect(applyTemplate("{{first}} {{last}}", { first: "Ada", last: "Lovelace" })).toBe(
      "Ada Lovelace",
    );
  });
});

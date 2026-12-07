import { describe, expect, test } from "bun:test";
import { favoriteApiPath, favoriteCombPath } from "./favorites";

describe("favorite paths", () => {
  test("a folder star gets its trailing slash in Comb and loses it for agent-fs", () => {
    expect(favoriteCombPath({ path: "/docs", kind: "directory" })).toBe("/docs/");
    expect(favoriteCombPath({ path: "docs/a.md", kind: "file" })).toBe("/docs/a.md");
    expect(favoriteApiPath("/docs/")).toBe("/docs");
    expect(favoriteApiPath("/docs/a.md")).toBe("/docs/a.md");
  });
});

import { describe, expect, test } from "bun:test";
import { snippetParts } from "./search";

describe("snippetParts", () => {
  test("keeps file HTML as plain text", () => {
    const parts = snippetParts(
      '<img src=x onerror="alert(1)"> and <b>files</b><script>x()</script>',
    );
    expect(parts).toEqual([
      { text: '<img src=x onerror="alert(1)"> and ', hit: false },
      { text: "files", hit: true },
      { text: "<script>x()</script>", hit: false },
    ]);
  });
});

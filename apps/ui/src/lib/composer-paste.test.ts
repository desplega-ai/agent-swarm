import { describe, expect, test } from "bun:test";
import { linkOverSelection, pastedUrl, tsvToMarkdownTable } from "./composer-paste";

describe("smart paste", () => {
  test("anything else is not a table", () => {
    expect(tsvToMarkdownTable("one line\twith tab")).toBeNull();
    expect(tsvToMarkdownTable("a\tb\nno tab here")).toBeNull();
    expect(tsvToMarkdownTable("a\tb\nc\td\te")).toBeNull();
    expect(tsvToMarkdownTable("plain\ntext")).toBeNull();
  });

  test("a URL over a selection becomes a link", () => {
    expect(pastedUrl(" https://example.com/a?b=1 ")).toBe("https://example.com/a?b=1");
    expect(pastedUrl("see https://example.com")).toBeNull();
    expect(pastedUrl("javascript:alert(1)")).toBeNull();
    expect(linkOverSelection("the [docs]", "https://x.dev/a_(b)")).toBe(
      "[the \\[docs\\]](https://x.dev/a_%28b%29)",
    );
  });
});

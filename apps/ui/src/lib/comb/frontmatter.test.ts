import { describe, expect, test } from "bun:test";
import { splitFrontmatter } from "./frontmatter";

const asText = (value: string) => ({ kind: "text", text: value });

describe("splitFrontmatter", () => {
  test("a mapping parses into entries and keeps the body's line numbers", () => {
    const text = [
      "---",
      "date: 2026-10-14",
      "author: Researcher",
      "builds_on: [thoughts/a/research/one.md, thoughts/b/plans/two.md]",
      "status: complete",
      "---",
      "# Title",
    ].join("\n");
    const { frontmatter, body } = splitFrontmatter(text);
    expect(frontmatter?.error).toBeNull();
    expect(frontmatter?.entries).toEqual([
      { key: "date", value: asText("2026-10-14") },
      { key: "author", value: asText("Researcher") },
      {
        key: "builds_on",
        value: { kind: "list", items: ["thoughts/a/research/one.md", "thoughts/b/plans/two.md"] },
      },
      { key: "status", value: asText("complete") },
    ]);
    const lines = body.split("\n");
    expect(lines).toHaveLength(7);
    expect(lines.slice(0, 6).every((line) => line === "")).toBe(true);
    expect(lines[6]).toBe("# Title");
  });

  test("YAML that does not parse is read line by line, never throws", () => {
    const { frontmatter, body } = splitFrontmatter("---\ntitle: [unclosed\n  bad: : x\n---\nBody.");
    expect(frontmatter?.lenient).toBe(true);
    expect(frontmatter?.error).toBeTruthy();
    expect(frontmatter?.entries).toEqual([{ key: "title", value: asText("[unclosed bad: : x") }]);
    expect(frontmatter?.raw).toBe("title: [unclosed\n  bad: : x");
    expect(body).toBe("\n\n\n\nBody.");
  });
});

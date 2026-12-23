import { describe, expect, test } from "bun:test";
import {
  composerDocToText,
  composerTextToDoc,
  mentionedPeople,
  mentionMarkdown,
  parseMentions,
} from "./composer-mentions";

const AGENT = "/agents/16990304-0000-4000-8000-000000000000";

describe("mention serializer", () => {
  test("escapes brackets in the label and wraps an href with spaces", () => {
    const md = mentionMarkdown({ char: "@", label: "Fix [WIP] x", href: "/comb/a b(1).md" });
    expect(md).toBe("[@Fix \\[WIP\\] x](</comb/a b(1).md>)");
    expect(parseMentions(md)).toEqual([
      { char: "@", label: "Fix [WIP] x", href: "/comb/a b(1).md" },
    ]);
  });

  test("parses only @ and / links to root-relative routes", () => {
    expect(parseMentions(`ask [@Researcher](${AGENT}) about [docs](https://x.dev)`)).toEqual([
      "ask ",
      { char: "@", label: "Researcher", href: AGENT },
      " about [docs](https://x.dev)",
    ]);
    expect(parseMentions("[@x](https://evil.dev)")).toEqual(["[@x](https://evil.dev)"]);
  });

  test("text round-trips through the editor doc", () => {
    const text = `line one [@Researcher](${AGENT})\n\nuse [/pr-review](/skills/s1) now`;
    const doc = composerTextToDoc(text);
    expect(doc.content).toHaveLength(3);
    expect(doc.content[1]).toEqual({ type: "paragraph" });
    expect(doc.content[0].content?.[1]).toEqual({
      type: "mention",
      attrs: { id: AGENT, label: "Researcher", mentionSuggestionChar: "@" },
    });
    expect(composerDocToText(doc)).toBe(text);
  });

  test("names each mentioned person once, and nobody else", () => {
    const text = [
      `[@Ana](/people/u1) and [@Researcher](${AGENT})`,
      "[@Sam](/people/u2) [@Ana again](/people/u1)",
      "[Ana](/people/u3) [/Ana](/people/u4) [@Tab](/people/u5/activity) [@All](/people)",
    ].join("\n");
    expect(mentionedPeople(text)).toEqual([
      { id: "u1", name: "Ana" },
      { id: "u2", name: "Sam" },
    ]);
  });
});

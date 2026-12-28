import { describe, expect, test } from "bun:test";
import { htmlToText } from "./html";

describe("htmlToText entities", () => {
  test("numeric hex references decode (#4626)", () => {
    expect(htmlToText("<div>It&#x27;s &#34;hi&#34;</div>")).toBe(`It's "hi"`);
  });

  test("numeric decimal references decode", () => {
    expect(htmlToText("<div>&#8212;&#160;spaced&#39;</div>")).toBe("— spaced'");
  });

  test("apos and named punctuation entities decode (#4626)", () => {
    expect(
      htmlToText("<div>&apos;quoted&apos; &mdash; &ndash; &rsquo; &ldquo;q&rdquo;</div>"),
    ).toBe(`'quoted' — – ’ “q”`);
  });

  test("the literal six still decode", () => {
    expect(htmlToText("<div>a&amp;b &lt;c&gt; &quot;d&quot; &nbsp;x</div>")).toBe(`a&b <c> "d" x`);
  });

  test("an unknown or malformed reference stays as written", () => {
    expect(htmlToText("<div>&nosuch; &#xZZ; &amp</div>")).toBe("&nosuch; &#xZZ; &amp");
  });

  test("an out-of-range or surrogate reference stays as written", () => {
    expect(htmlToText("<div>&#x110000; &#xd800;</div>")).toBe("&#x110000; &#xd800;");
  });

  test("a NUL reference stays as written, in both spellings", () => {
    expect(htmlToText("<div>a&#0;b &#x0;c &#x00;d</div>")).toBe("a&#0;b &#x0;c &#x00;d");
  });

  test("an astral-plane reference decodes whole", () => {
    expect(htmlToText("<div>&#128076;</div>")).toBe("👌");
  });

  test("an entity in a tag attribute is stripped with the tag", () => {
    expect(htmlToText('<a href="?a=1&amp;b=2">link</a>')).toBe("link");
  });
});

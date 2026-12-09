import { afterAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const { anchorFromRange, buildDomTextSpace } = await import("./dom-text-space");
const { assetCommentAnchor } = await import("./assets");

function mount(html: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  return root;
}

/** A text viewer row, as `TextLines` renders it (gutter, then one text span). */
function row(line: number, text: string): string {
  return `<div data-line-start="${line}" data-line-end="${line}" data-comb-row=""><span aria-hidden="true" data-comb-skip="">${line}</span><span>${text}</span></div>`;
}

/** Two text viewer rows, a skipped notice, a paragraph with a button, and Streamdown chrome. */
function renderPane(): HTMLElement {
  return mount(
    [
      '<div data-comb-skip=""><p>Showing the first 2 lines.</p></div>',
      row(1, "const a = 1;"),
      row(2, "const b = 2;"),
      '<p data-line-start="3" data-line-end="3">Hello <button>Copy</button>world</p>',
      '<div data-streamdown="code-block-header">ts</div>',
      '<span data-streamdown="image-fallback">Image not available</span>',
    ].join(""),
  );
}

/** The text node of a text viewer row. */
function rowText(root: HTMLElement, line: number): Text {
  const node = root.querySelector(`[data-line-start="${line}"] span:last-child`)?.firstChild;
  if (!(node instanceof Text)) throw new Error(`row ${line} has no text`);
  return node;
}

function rangeOf(start: [Node, number], end: [Node, number]): Range {
  const range = document.createRange();
  range.setStart(...start);
  range.setEnd(...end);
  return range;
}

describe("dom-text-space", () => {
  test("data-comb-skip content, buttons, and Streamdown chrome are not document text", () => {
    const space = buildDomTextSpace(renderPane());
    expect(space.text).toBe("const a = 1;\nconst b = 2;\nHello world\n");
  });

  test("offsets map to the stamped source lines", () => {
    const space = buildDomTextSpace(renderPane());
    expect(space.offsetToLine(space.text.indexOf("b = 2"))).toBe(2);
    expect(space.offsetToLine(space.text.indexOf("world"))).toBe(3);
    const [start, end] = space.lineRangeToOffsets(2, 2) ?? [0, 0];
    expect(space.text.slice(start, end)).toBe("const b = 2;");
  });

  test("a selection becomes a quote with context and a line range", () => {
    const root = renderPane();
    const text = rowText(root, 2);
    const anchor = anchorFromRange(
      buildDomTextSpace(root),
      rangeOf([text, "const ".length], [text, "const b = 2".length]),
    );
    expect(anchor?.quote).toEqual({
      exact: "b = 2",
      prefix: "const a = 1;\nconst ",
      suffix: ";\nHello world\n",
    });
    expect(anchor?.lineStart).toBe(2);
    expect(anchor?.lineEnd).toBe(2);
    expect(anchor?.quotedContent).toBe("b = 2");
  });

  test("text rows are the file's own text: blank lines stay, so a quote is verbatim", () => {
    const source = "const a = 1;\n\n  const b = 2;\n";
    const root = mount([row(1, "const a = 1;"), row(2, ""), row(3, "  const b = 2;")].join(""));
    const space = buildDomTextSpace(root);
    expect(space.text).toBe(source);
    const anchor = anchorFromRange(
      space,
      rangeOf([rowText(root, 1), 0], [rowText(root, 3), "  const b = 2;".length]),
    );
    expect(anchor?.quote?.exact).toBe("const a = 1;\n\n  const b = 2;");
    expect(source.includes(anchor?.quote?.exact ?? "missing")).toBe(true);
    expect([anchor?.lineStart, anchor?.lineEnd]).toEqual([1, 3]);
  });

  test("rows 1-2 selected give L1-2, also when the selection ends at the start of row 3", () => {
    const root = mount([row(1, "one"), row(2, "two"), row(3, "three")].join(""));
    const space = buildDomTextSpace(root);
    const exact = anchorFromRange(space, rangeOf([rowText(root, 1), 0], [rowText(root, 2), 3]));
    expect([exact?.lineStart, exact?.lineEnd, exact?.quote?.exact]).toEqual([1, 2, "one\ntwo"]);
    // Triple-click style: the end is the next row's element boundary.
    const row3 = root.querySelector('[data-line-start="3"]') as Element;
    const toNext = anchorFromRange(space, rangeOf([rowText(root, 1), 0], [row3, 0]));
    expect([toNext?.lineStart, toNext?.lineEnd, toNext?.quote?.exact]).toEqual([1, 2, "one\ntwo"]);
  });

  test("a selection across blocks spans the first block's start to the last block's end", () => {
    const root = mount(
      [
        '<p data-line-start="1" data-line-end="2">First block.</p>',
        '<ul data-line-start="4" data-line-end="6"><li data-line-start="4" data-line-end="4">item one</li><li data-line-start="5" data-line-end="6">item two</li></ul>',
      ].join(""),
    );
    const space = buildDomTextSpace(root);
    const first = root.querySelector("p")?.firstChild as Text;
    const last = root.querySelectorAll("li")[1].firstChild as Text;
    const anchor = anchorFromRange(space, rangeOf([first, "First ".length], [last, 4]));
    expect(anchor?.quote?.exact).toBe("block.\nitem one\nitem");
    expect([anchor?.lineStart, anchor?.lineEnd]).toEqual([1, 6]);
  });
});

// Syntax highlighting (`code-tokens.tsx`) splits a line into one text node per
// token: a colored token is a span, a plain token is bare text. `tok` marks a
// colored token, a bare string is plain.
const tok = (text: string) => ({ text });
type Part = string | { text: string };

const SOURCE = ["const s = z.object({", "  ids: z.array(z.string()),", "});"];
const TOKENS: Part[][] = [
  [tok("const"), " s ", tok("="), " z", tok("."), tok("object"), tok("("), tok("{")],
  [
    "  ids",
    tok(":"),
    " z",
    tok("."),
    tok("array"),
    tok("("),
    "z",
    tok("."),
    tok("string"),
    tok("("),
    tok(")"),
    tok(")"),
    tok(","),
  ],
  [tok("}"), tok(")"), tok(";")],
];

function tokenHtml(parts: Part[]): string {
  return parts
    .map((p) =>
      typeof p === "string" ? p : `<span style="color: rgb(86, 156, 214)">${p.text}</span>`,
    )
    .join("");
}

/** A highlighted text viewer row: gutter, then the line's token spans and bare text. */
function tokenRow(line: number, parts: Part[]): string {
  return `<div data-line-start="${line}" data-line-end="${line}" data-comb-row=""><span aria-hidden="true" data-comb-skip="">${line}</span><span>${tokenHtml(parts)}</span></div>`;
}

const plainPane = () => mount(SOURCE.map((text, i) => row(i + 1, text)).join(""));
const tokenPane = () => mount(TOKENS.map((parts, i) => tokenRow(i + 1, parts)).join(""));

/** The text node that holds `text` in row `line` (the `nth` match, 0-based). */
function textNode(root: HTMLElement, line: number, text: string, nth = 0): Text {
  const walker = document.createTreeWalker(
    root.querySelector(`[data-line-start="${line}"] > span:last-child`) as Node,
    NodeFilter.SHOW_TEXT,
  );
  let seen = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if ((node as Text).data === text && seen++ === nth) return node as Text;
  }
  throw new Error(`row ${line} has no text node "${text}"`);
}

describe("dom-text-space over highlighted code (one text node per token)", () => {
  test("a selection across tokens gives the same anchor as on the plain rows", () => {
    const tokens = tokenPane();
    // From inside "array" to inside "string": five text nodes in between.
    const onTokens = anchorFromRange(
      buildDomTextSpace(tokens),
      rangeOf([textNode(tokens, 2, "array"), 2], [textNode(tokens, 2, "string"), 3]),
    );
    const plain = plainPane();
    const line = rowText(plain, 2);
    const onPlain = anchorFromRange(
      buildDomTextSpace(plain),
      rangeOf([line, SOURCE[1].indexOf("array") + 2], [line, SOURCE[1].indexOf("string") + 3]),
    );
    expect(onTokens?.quote?.exact).toBe("ray(z.str");
    expect(onTokens).toEqual(onPlain);
    expect([onTokens?.lineStart, onTokens?.lineEnd]).toEqual([2, 2]);
  });
});

describe("comments on assets", () => {
  // A paragraph with text, an image alone in its paragraph, and a diagram.
  const root = mount(
    [
      '<p data-line-start="1" data-line-end="1">Intro text.</p>',
      '<p data-line-start="3" data-line-end="3"><span data-comb-asset=""><img alt="Chart" /><span data-comb-skip=""><button>Comment</button></span></span></p>',
      '<div data-line-start="5" data-line-end="9"><div data-comb-asset=""><div data-comb-skip="">svg</div></div></div>',
      '<p data-line-start="11" data-line-end="11">Outro.</p>',
    ].join(""),
  );
  const image = root.querySelectorAll("[data-comb-asset]")[0] as HTMLElement;
  const diagram = root.querySelectorAll("[data-comb-asset]")[1] as HTMLElement;

  test("a comment on an asset anchors on its block's source lines, with no quote", () => {
    expect(assetCommentAnchor(image)).toEqual({ lineStart: 3, lineEnd: 3, quotedContent: "" });
    expect(assetCommentAnchor(diagram)).toEqual({ lineStart: 5, lineEnd: 9, quotedContent: "" });
    expect(assetCommentAnchor(root)).toBeNull();
  });
});

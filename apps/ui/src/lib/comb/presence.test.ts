import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  PEER_COLOR_COUNT,
  type PresenceData,
  parsePeer,
  SELECTION_EXACT_MAX,
  selectionQuote,
} from "./presence";

function data(overrides: Partial<PresenceData> = {}): PresenceData {
  return {
    v: 1,
    who: { id: "u-bob", name: "Bob Chen" },
    file: { path: "/docs/spec.md", version: 4 },
    sel: null,
    ptr: null,
    t: 1_000,
    ...overrides,
  };
}

function raw(connection: string, value: unknown, kind = "guest") {
  return { userId: connection, name: "Guest abc123", kind, data: value };
}

describe("parsePeer", () => {
  test("accepts a valid peer and keeps the server connection id", () => {
    const sel = { exact: "the goal", prefix: "open questions. ", suffix: " of", lineStart: 3 };
    const peer = parsePeer(raw("guest-1", data({ sel, ptr: { line: 3.5, frac: 0.25 } })));
    expect(peer).toEqual({
      connection: "guest-1",
      data: data({ sel: { ...sel, lineEnd: 3 }, ptr: { line: 3.5, frac: 0.25 } }),
    });
  });

  test("rejects agents, other versions, and malformed data", () => {
    expect(parsePeer(raw("a", data(), "agent"))).toBeNull();
    expect(parsePeer(raw("a", { ...data(), v: 2 }))).toBeNull();
    expect(parsePeer(raw("a", { ...data(), t: "now" }))).toBeNull();
    expect(parsePeer(raw("a", { ...data(), who: { name: "No id" } }))).toBeNull();
    expect(
      parsePeer(raw("a", { ...data(), who: { id: "x".repeat(200), name: "Long" } })),
    ).toBeNull();
    expect(parsePeer(raw("", data()))).toBeNull();
    expect(parsePeer({ userId: "a", kind: "guest" })).toBeNull();
    expect(parsePeer("peer")).toBeNull();
    expect(parsePeer(null)).toBeNull();
    // The server's empty presence before the first publish.
    expect(parsePeer(raw("a", {}))).toBeNull();
  });

  test("cleans the name: control and bidi characters go, length is capped", () => {
    const peer = parsePeer(
      raw("a", data({ who: { id: "u1", name: ` Eve‮\u0000 ${"x".repeat(200)}` } })),
    );
    expect(peer?.data.who.name.startsWith("Eve ")).toBe(true);
    expect(peer?.data.who.name).not.toContain("‮");
    expect(peer?.data.who.name.length).toBe(80);
    // An empty name falls back to the start of the id.
    expect(
      parsePeer(raw("a", data({ who: { id: "user-1234567", name: " " } })))?.data.who.name,
    ).toBe("user-123");
  });

  test("keeps only an https avatar", () => {
    const avatar = (value: string) =>
      parsePeer(raw("a", data({ who: { id: "u", name: "U", avatar: value } })))?.data.who.avatar;
    expect(avatar("https://example.com/a.png")).toBe("https://example.com/a.png");
    expect(avatar("javascript:alert(1)")).toBeUndefined();
    expect(avatar("http://example.com/a.png")).toBeUndefined();
  });
});

// WCAG contrast of the palette in `styles/globals.css`: the first block of
// values is the light theme (`@theme`), the second is `.dark`.
describe("peer palette contrast", () => {
  const css = readFileSync(new URL("../../styles/globals.css", import.meta.url), "utf8");
  const values = (name: string): string[] =>
    [...css.matchAll(new RegExp(`--color-${name}:\\s*(oklch\\([^)]*\\))`, "g"))].map((m) => m[1]);

  function luminance(oklch: string): number {
    const [L, C, h] = oklch.slice(6, -1).trim().split(/\s+/).map(Number);
    const a = C * Math.cos((h * Math.PI) / 180);
    const b = C * Math.sin((h * Math.PI) / 180);
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
    const rgb = [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
    // In the sRGB gamut, so no browser clipping shifts the color.
    for (const channel of rgb) {
      expect(channel).toBeGreaterThanOrEqual(-0.001);
      expect(channel).toBeLessThanOrEqual(1.001);
    }
    const [r, g, bl] = rgb.map((c) => Math.min(1, Math.max(0, c)));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  }
  const contrast = (x: string, y: string) => {
    const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p);
    return (hi + 0.05) / (lo + 0.05);
  };

  for (const [theme, index] of [
    ["light", 0],
    ["dark", 1],
  ] as const) {
    test(`${theme}: names are readable on every color, and every color stands out from the page`, () => {
      const foreground = values("peer-foreground")[index];
      const page = [values("background")[index], values("card")[index]];
      expect(foreground).toBeDefined();
      for (let slot = 1; slot <= PEER_COLOR_COUNT; slot++) {
        const color = values(`peer-${slot}`)[index];
        expect(color).toBeDefined();
        expect(contrast(color, foreground)).toBeGreaterThanOrEqual(4.5);
        for (const surface of page) expect(contrast(color, surface)).toBeGreaterThanOrEqual(3);
      }
    });
  }
});

describe("selectionQuote", () => {
  const text = "The goal of this introduction is to give every reader enough background.";

  test("trims the edges and keeps context on both sides", () => {
    const start = text.indexOf(" give");
    const picked = selectionQuote(text, start, text.indexOf(" enough"));
    expect(picked?.quote.exact).toBe("give every reader");
    expect(picked?.quote.prefix).toBe(text.slice(Math.max(0, start + 1 - 32), start + 1));
    expect(picked?.quote.suffix).toBe(" enough background.");
    expect(text.slice(picked?.start, picked?.end)).toBe("give every reader");
  });

  test("a long selection sends its first part with matching context", () => {
    const long = `${"word ".repeat(400)}tail`;
    const picked = selectionQuote(long, 0, long.length);
    expect(picked?.quote.exact.length).toBeLessThanOrEqual(SELECTION_EXACT_MAX);
    expect(long.slice(picked?.end, (picked?.end ?? 0) + 32)).toBe(picked?.quote.suffix ?? "");
  });
});

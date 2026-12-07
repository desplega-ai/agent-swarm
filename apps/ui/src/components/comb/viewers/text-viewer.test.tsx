import { afterAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

// A DOM for client renders; removed after this file so other files keep their
// server-render environment.
GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const theme: "dark" | "light" = "dark";
mock.module("@/hooks/use-theme", () => ({ useTheme: () => ({ theme }) }));
mock.module("@/lib/utils", () => require("../../../lib/utils"));
mock.module("@/components/ui/alert-callout", () => require("../../ui/alert-callout"));
mock.module("@/lib/comb/code-language", () => require("../../../lib/comb/code-language"));
mock.module("@/lib/comb/text-lines", () => require("../../../lib/comb/text-lines"));
// `TextViewer` loads bytes through `TextGate`. These tests render `TextLines` only.
mock.module("./text-gate", () => ({ TextGate: () => null }));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TextLines } = await import("./text-viewer");
const { anchorFromRange, buildDomTextSpace } = await import("../../../lib/comb/dom-text-space");
const { resolveAnchor } = await import("../../../lib/comb/comment-anchor");

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const SOURCE = [
  'import { z } from "zod";',
  "",
  "// One batch holds up to 50 comments.",
  "export const Batch = z.object({",
  "  commentIds: z.array(z.string()).min(1).max(50),",
  "});",
  "",
].join("\n");

async function mountLines(text: string, language: string | null) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<TextLines text={text} language={language} />);
  });
  return {
    container,
    rerender: (next: string) =>
      act(async () => {
        root.render(<TextLines text={next} language={language} />);
      }),
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("TextLines with syntax highlighting", () => {
  test("a comment anchored on the plain rows paints the same passage once highlighted", async () => {
    const plain = await mountLines(SOURCE, null);
    const space = buildDomTextSpace(plain.container);
    const exact = "z.array(z.string()).min(1)";
    const at = space.text.indexOf(exact);
    const created = anchorFromRange(space, space.toRange(at, at + exact.length) as Range);
    expect(created?.quote?.exact).toBe(exact);
    expect([created?.lineStart, created?.lineEnd]).toEqual([5, 5]);
    await plain.unmount();

    const highlighted = await mountLines(SOURCE, "ts");
    const tokens = buildDomTextSpace(highlighted.container);
    const resolved = resolveAnchor(tokens, {
      quote: created?.quote,
      lineStart: created?.lineStart,
      lineEnd: created?.lineEnd,
    });
    expect([resolved.status, resolved.start, resolved.end]).toEqual([
      "anchored",
      at,
      at + exact.length,
    ]);
    const range = tokens.toRange(at, at + exact.length);
    expect(range?.toString()).toBe(exact);
    // The range starts and ends inside different token nodes.
    expect(range?.startContainer).not.toBe(range?.endContainer);
    await highlighted.unmount();
  });
});

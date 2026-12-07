import { describe, expect, test } from "bun:test";
import { markdownMediaKind } from "./markdown-images";

describe("markdownMediaKind", () => {
  test("rejects non-media paths and non-http schemes", () => {
    expect(markdownMediaKind("https://x.dev/card.png.html")).toBeNull();
    expect(markdownMediaKind("https://x.dev/page?file=card.png")).toBeNull();
    expect(markdownMediaKind("https://github.com/desplega-ai/agent-swarm")).toBeNull();
    expect(markdownMediaKind("javascript:alert(1)//.png")).toBeNull();
    expect(markdownMediaKind("javascript:alert(1)", "demo.mp4")).toBeNull();
    expect(markdownMediaKind("/file/~/org/drive/demo.mp4")).toBeNull();
  });
});

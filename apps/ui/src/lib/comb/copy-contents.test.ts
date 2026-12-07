import { describe, expect, test } from "bun:test";
import { type ClipboardEnv, copyCheck, loadTextToCopy, writeTextWhenReady } from "./copy-contents";

const SMALL = 2_000;

describe("copyCheck", () => {
  test("text-like files copy", () => {
    for (const [path, contentType] of [
      ["/notes.md", "text/markdown"],
      ["/data.csv", "text/csv"],
      ["/src/app.ts", "application/octet-stream"],
      ["/config.yaml", undefined],
      ["/logo.svg", "image/svg+xml"],
      ["/report.json", "application/json"],
      // An unknown extension that agent-fs reports as text.
      ["/notes.weird", "text/plain"],
      ["/feed.unknown", "application/atom+xml"],
      ["/compose.conf2", "application/yaml"],
      // No extension and the generic type: the text viewer sniffs it.
      ["/README", "application/octet-stream"],
    ] as const) {
      expect(copyCheck(path, { size: SMALL, contentType })).toEqual({ copyable: true });
    }
  });
});

/** A clipboard that records what it got. `write` reads every item's text/plain blob. */
function fakeClipboard(opts: { writeFails?: boolean; writeTextFails?: boolean } = {}) {
  const calls: string[] = [];
  const clipboard = {
    write: async (items: ClipboardItems) => {
      calls.push("write");
      for (const item of items) {
        const blob = await (item as unknown as FakeItem).data["text/plain"];
        calls.push(`write:${await blob.text()}`);
      }
      if (opts.writeFails) throw new Error("NotAllowedError");
    },
    writeText: async (text: string) => {
      calls.push(`writeText:${text}`);
      if (opts.writeTextFails) throw new Error("NotAllowedError");
    },
  };
  return { calls, clipboard };
}

class FakeItem {
  constructor(readonly data: Record<string, Promise<Blob>>) {}
}

function env(
  clipboard: ReturnType<typeof fakeClipboard>["clipboard"],
  withItem = true,
): ClipboardEnv {
  return {
    clipboard: clipboard as unknown as ClipboardEnv["clipboard"],
    ClipboardItem: withItem ? (FakeItem as unknown as typeof ClipboardItem) : undefined,
  };
}

describe("writeTextWhenReady", () => {
  test("writes a ClipboardItem before the text resolves (Safari keeps the gesture)", async () => {
    const { calls, clipboard } = fakeClipboard();
    let resolve: (text: string) => void = () => {};
    const text = new Promise<string>((r) => {
      resolve = r;
    });
    const done = writeTextWhenReady(text, env(clipboard));
    // The write started synchronously, with the text still loading.
    expect(calls).toEqual(["write"]);
    resolve("contents");
    expect(await done).toBe(true);
    expect(calls).toEqual(["write", "write:contents"]);
  });

  test("falls back to writeText when the ClipboardItem write fails", async () => {
    const { calls, clipboard } = fakeClipboard({ writeFails: true });
    expect(await writeTextWhenReady(Promise.resolve("again"), env(clipboard))).toBe(true);
    expect(calls).toEqual(["write", "write:again", "writeText:again"]);
  });
});

describe("loadTextToCopy", () => {
  const STAT = { size: 4, contentType: "text/plain" };

  test("copies fetched text within the cap", async () => {
    let fetches = 0;
    const text = await loadTextToCopy("/a.txt", STAT, undefined, async () => {
      fetches++;
      return new Blob(["abcd"]);
    });
    expect(text).toBe("abcd");
    expect(fetches).toBe(1);
  });
});

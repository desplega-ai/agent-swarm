import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  clearLinkPreviewCache,
  getLinkPreview,
  LinkPreviewRefusedError,
  parseOpenGraph,
} from "../be/link-preview";

const PUBLIC = async () => ["93.184.216.34"];

function html(body: string, init: ResponseInit = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
    ...init,
  });
}

const enc = (text: string) => [...new TextEncoder().encode(text)];
let pageCount = 0;

/** The preview title of a page served with these bytes and Content-Type. */
async function titleOf(bytes: number[], contentType: string): Promise<string | null> {
  const page = new Response(new Uint8Array(bytes), { headers: { "content-type": contentType } });
  const preview = await getLinkPreview(`https://example.com/${pageCount++}`, {
    fetch: (async () => page) as unknown as typeof fetch,
    resolve: PUBLIC,
  });
  return preview.title;
}

const PAGE = `<html><head>
<title>Fallback title</title>
<meta content="PR title &amp; more" property="og:title">
<meta property='og:description' content='A short description'>
<meta property="og:image" content="/og.png">
<meta property="og:site_name" content="GitHub">
</head></html>`;

beforeEach(() => clearLinkPreviewCache());
afterEach(() => mock.restore());

describe("parseOpenGraph", () => {
  test("falls back to <title> and meta description, drops a non-http image", () => {
    const parsed = parseOpenGraph(
      `<title> Plain  page </title><meta name="description" content="Desc"><meta property="og:image" content="javascript:alert(1)">`,
      "https://example.com/",
    );
    expect(parsed).toEqual({
      title: "Plain page",
      description: "Desc",
      image: null,
      siteName: null,
    });
  });

  test("keeps a > inside an attribute and decodes common named entities", () => {
    const parsed = parseOpenGraph(
      `<meta property="og:title" content="A > B: why"><meta property="og:description" content="Caf&eacute; &mdash; caf&#233; &hellip;">`,
      "https://example.com/",
    );
    expect(parsed.title).toBe("A > B: why");
    expect(parsed.description).toBe("Café — café …");
  });

  test("decodes once and leaves an unknown name as written", () => {
    const parsed = parseOpenGraph(
      `<meta property="og:title" content="&amp;lt;b&amp;gt; &#xC9;T&Eacute; &bogus; &qacute; &etilde; &constructor;">`,
      "https://example.com/",
    );
    expect(parsed.title).toBe("&lt;b&gt; ÉTÉ &bogus; &qacute; &etilde; &constructor;");
  });

  test("opens a quoted value only after '=', like a browser", () => {
    const parsed = parseOpenGraph(
      `<meta name="description" content="foo""><meta property="og:title" content=it's><meta property="og:site_name" content="cut`,
      "https://example.com/",
    );
    expect(parsed).toMatchObject({ title: "it's", description: "foo", siteName: null });
  });

  test("parses hostile <meta> floods in linear time", () => {
    const started = performance.now();
    for (const page of [
      `<meta "${"a".repeat(40_000)}>`,
      '<meta "'.repeat(30_000),
      "<meta content=it's ".repeat(10_000),
    ]) {
      expect(parseOpenGraph(page, "https://example.com/").title).toBeNull();
    }
    // A few ms here; each page took seconds with a quadratic scan.
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("getLinkPreview", () => {
  test("decodes a Shift_JIS page by its declared charset", async () => {
    // <title>日本語</title> in Shift_JIS, declared by <meta charset>, with no charset in the header
    const nihongo = [0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea];
    const bytes = new Uint8Array([
      ...new TextEncoder().encode('<html><head><meta charset="shift_jis"><title>'),
      ...nihongo,
      ...new TextEncoder().encode("</title></head></html>"),
    ]);
    const fetchMock = mock(
      async () => new Response(bytes, { headers: { "content-type": "text/html" } }),
    );
    const preview = await getLinkPreview("https://example.jp/page", {
      fetch: fetchMock as unknown as typeof fetch,
      resolve: PUBLIC,
    });
    expect(preview).toMatchObject({ ok: true, title: "日本語" });
  });

  test("prefers the header charset and reads an unknown header label as UTF-8", async () => {
    // "Café" in ISO-8859-1
    const cafe = (charset: string) => [
      ...enc(`<meta charset="${charset}"><title>Caf`),
      0xe9,
      ...enc("</title>"),
    ];
    expect(await titleOf(cafe("utf-8"), "text/html; charset=iso-8859-1")).toBe("Café");
    // Not the <meta> label: an unknown header label reads as UTF-8.
    expect(await titleOf(cafe("iso-8859-1"), "text/html; charset=x-bogus")).toBe("Caf\ufffd");
  });

  test("reads the charset of an http-equiv Content-Type", async () => {
    const meta = '<meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS">';
    // 日本 in Shift_JIS
    const bytes = [...enc(`${meta}<title>`), 0x93, 0xfa, 0x96, 0x7b, ...enc("</title>")];
    expect(await titleOf(bytes, "text/html")).toBe("日本");
  });

  test("puts a byte-order mark first and reads a UTF-16 <meta> as UTF-8", async () => {
    const utf8 = [0xef, 0xbb, 0xbf, ...enc("<title>Café</title>")];
    expect(await titleOf(utf8, "text/html; charset=iso-8859-1")).toBe("Café");
    expect(await titleOf(enc('<meta charset="utf-16"><title>Café</title>'), "text/html")).toBe(
      "Café",
    );
  });

  test("returns the parsed preview and caches it", async () => {
    const fetchMock = mock(async () => html(PAGE));
    const deps = { fetch: fetchMock as unknown as typeof fetch, resolve: PUBLIC };
    const first = await getLinkPreview("https://example.com/a#frag", deps);
    expect(first).toMatchObject({
      ok: true,
      title: "PR title & more",
      url: "https://example.com/a",
    });
    await getLinkPreview("https://example.com/a", deps);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("refuses loopback, private and metadata literals without fetching", async () => {
    const fetchMock = mock(async () => html(PAGE));
    for (const url of [
      "http://127.0.0.1/",
      "http://localhost:3013/health",
      "http://10.1.2.3/",
      "http://192.168.0.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/",
      "ftp://example.com/",
    ]) {
      await expect(
        getLinkPreview(url, { fetch: fetchMock as unknown as typeof fetch, resolve: PUBLIC }),
      ).rejects.toBeInstanceOf(LinkPreviewRefusedError);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("refuses a public name that resolves to a private address", async () => {
    const fetchMock = mock(async () => html(PAGE));
    await expect(
      getLinkPreview("https://rebind.example.com/", {
        fetch: fetchMock as unknown as typeof fetch,
        resolve: async () => ["10.0.0.5"],
      }),
    ).rejects.toBeInstanceOf(LinkPreviewRefusedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("refuses a redirect to a loopback host", async () => {
    const fetchMock = mock(
      async () =>
        new Response(null, { status: 302, headers: { location: "http://127.0.0.1:3013/" } }),
    );
    await expect(
      getLinkPreview("https://example.com/redirect", {
        fetch: fetchMock as unknown as typeof fetch,
        resolve: PUBLIC,
      }),
    ).rejects.toBeInstanceOf(LinkPreviewRefusedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test(
    "an endless body stops at the 512 KB cap and still reads the title",
    async () => {
      const chunk = new Uint8Array(64 * 1024).fill(0x20);
      const head = new TextEncoder().encode("<html><head><title>Endless</title></head><body>");
      let pulled = 0;
      let first = true;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          // Endless from the reader's view; a hard stop at 4 MB keeps a broken cap from hanging the run.
          if (pulled >= 4 * 1024 * 1024) return controller.close();
          const next = first ? new Uint8Array([...head, ...chunk.subarray(head.length)]) : chunk;
          first = false;
          pulled += next.byteLength;
          controller.enqueue(next);
        },
      });
      const deps = {
        fetch: (async () => html(body as unknown as string)) as unknown as typeof fetch,
        resolve: PUBLIC,
      };
      const preview = await getLinkPreview("https://example.com/endless", deps);
      expect(preview).toMatchObject({ ok: true, title: "Endless" });
      // The reader stops at the cap: 8 chunks of 64 KB, plus at most the stream's lookahead.
      expect(pulled).toBeGreaterThanOrEqual(512 * 1024);
      expect(pulled).toBeLessThanOrEqual(512 * 1024 + 2 * 64 * 1024);
    },
    { timeout: 5_000 },
  );
});

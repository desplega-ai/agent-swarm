/**
 * Open Graph previews for links in agent replies (the dashboard's link hover
 * card). The API fetches the page once, keeps title, description, image and
 * site name, and caches the answer in memory. A failure is cached too, for a
 * shorter time, so a dead link is not fetched on every hover.
 *
 * Every hop goes through the egress guard: loopback, private and link-local
 * hosts are refused, by literal and by DNS answer, so the preview route can
 * never read the swarm's own network.
 */
import { assertUrlSafe, createGuardedFetch, EgressDeniedError } from "../utils/egress-guard";

export interface LinkPreview {
  url: string;
  ok: boolean;
  title: string | null;
  description: string | null;
  image: string | null;
  siteName: string | null;
}

export class LinkPreviewRefusedError extends Error {}

const FETCH_TIMEOUT_MS = 5_000;
const MAX_HTML_BYTES = 512 * 1024;
// A longer og:image URL is dropped, so a hostile page cannot fill the cache with it.
const MAX_IMAGE_URL_CHARS = 2048;
const OK_TTL_MS = 6 * 60 * 60_000;
const FAIL_TTL_MS = 10 * 60_000;
// shortcut: a per-process Map, not shared across API replicas; move to KV if previews get hot.
const MAX_ENTRIES = 500;
const cache = new Map<string, { at: number; value: LinkPreview }>();

export function clearLinkPreviewCache(): void {
  cache.clear();
}

/** Refuses a non-http(s) URL and a loopback or private literal host. Returns the parsed URL. */
export function assertPreviewUrl(raw: string): URL {
  try {
    return assertUrlSafe(raw, { allowInsecure: true, allowPrivateHosts: false });
  } catch (error) {
    throw new LinkPreviewRefusedError(error instanceof Error ? error.message : String(error));
  }
}

// Named references that show up in titles and descriptions; any other name stays as written.
const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  bull: "•",
  middot: "·",
  copy: "©",
  reg: "®",
  trade: "™",
  euro: "€",
  szlig: "ß",
};

// &eacute;, &Uuml;, &ccedil; and the other Latin-1 accented letters: the letter plus a
// combining mark, for the letters HTML names with that mark.
const MARKS: Record<string, [mark: string, letters: string]> = {
  acute: ["\u0301", "aeiouyAEIOUY"],
  grave: ["\u0300", "aeiouAEIOU"],
  circ: ["\u0302", "aeiouAEIOU"],
  uml: ["\u0308", "aeiouyAEIOUY"],
  tilde: ["\u0303", "anoANO"],
  cedil: ["\u0327", "cC"],
  ring: ["\u030a", "aA"],
};

function namedEntity(name: string): string | undefined {
  const [, letter = "", mark = ""] =
    /^([a-zA-Z])(acute|grave|circ|uml|tilde|cedil|ring)$/.exec(name) ?? [];
  const [combining, letters] = MARKS[mark] ?? [];
  if (combining && letters?.includes(letter)) return `${letter}${combining}`.normalize("NFC");
  const key = name.toLowerCase();
  return Object.hasOwn(ENTITIES, key) ? ENTITIES[key] : undefined;
}

/** Decodes numeric and common named character references, in one pass. */
function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const n =
        code[1] === "x" || code[1] === "X"
          ? Number.parseInt(code.slice(2), 16)
          : Number(code.slice(1));
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    }
    return namedEntity(code) ?? whole;
  });
}

function clean(value: string | undefined, max: number): string | null {
  if (!value) return null;
  const text = decodeEntities(value).replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The `og:` / `twitter:` / `description` metadata and `<title>` of an HTML document. */
export function parseOpenGraph(html: string, pageUrl: string): Omit<LinkPreview, "url" | "ok"> {
  const meta = new Map<string, string>();
  // As in a browser, a quote opens a value only right after '=': a quoted '>' stays in the tag,
  // a stray quote does not swallow the next tag, and an unclosed value runs to the next matching
  // quote or the end. A tag the end cuts off is skipped. The scan stops only at '>' or the end, so
  // it never backtracks, and an attribute name starts at a name boundary: both stay linear.
  for (const tag of html.matchAll(/<meta\b(?:[^>"'=]+|=\s*(?:"[^"]*"?|'[^']*'?)?|["'])*/gi)) {
    if (html[tag.index + tag[0].length] !== ">") continue;
    const attrs = new Map<string, string>();
    for (const attr of tag[0].matchAll(
      /(?<![a-z:-])([a-z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    )) {
      attrs.set((attr[1] ?? "").toLowerCase(), attr[2] ?? attr[3] ?? attr[4] ?? "");
    }
    const key = (attrs.get("property") ?? attrs.get("name") ?? "").toLowerCase();
    const content = attrs.get("content");
    if (key && content !== undefined && !meta.has(key)) meta.set(key, content);
  }
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const rawImage = meta.get("og:image") ?? meta.get("og:image:url") ?? meta.get("twitter:image");
  let image: string | null = null;
  if (rawImage) {
    try {
      const resolved = new URL(decodeEntities(rawImage.trim()), pageUrl);
      const httpScheme = resolved.protocol === "https:" || resolved.protocol === "http:";
      if (httpScheme && resolved.href.length <= MAX_IMAGE_URL_CHARS) image = resolved.href;
    } catch {
      image = null;
    }
  }
  return {
    title: clean(meta.get("og:title") ?? meta.get("twitter:title") ?? titleTag, 200),
    description: clean(
      meta.get("og:description") ?? meta.get("twitter:description") ?? meta.get("description"),
      400,
    ),
    image,
    siteName: clean(meta.get("og:site_name"), 80),
  };
}

/** Reads at most `max` bytes of a body, then cancels the rest. */
async function readCapped(response: Response, max: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < max) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  return Buffer.concat(chunks).subarray(0, max);
}

// Byte-order marks, which outrank any declared charset.
const BOMS: [label: string, ...bytes: number[]][] = [
  ["utf-8", 0xef, 0xbb, 0xbf],
  ["utf-16be", 0xfe, 0xff],
  ["utf-16le", 0xff, 0xfe],
];

/**
 * Decodes a page by its byte-order mark, else the charset its Content-Type names, else the one a
 * `<meta>` in the first 1024 bytes declares, else as UTF-8. An unknown label reads as UTF-8, and
 * so does a UTF-16 one in a `<meta>`, as in a browser: markup readable as ASCII is not UTF-16.
 */
function decodeHtml(bytes: Uint8Array, contentType: string): string {
  const bom = BOMS.find(([, ...mark]) => mark.every((byte, i) => bytes[i] === byte))?.[0];
  const declared = bom ?? /\bcharset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)?.[1];
  const head = declared ? "" : Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
  const label =
    declared ?? /<meta\b[^>]*\bcharset\s*=\s*["']?([\w.:-]+)/i.exec(head)?.[1] ?? "utf-8";
  try {
    const decoder = new TextDecoder(label.toLowerCase() as Bun.Encoding, { fatal: false });
    if (!declared && decoder.encoding.startsWith("utf-16")) return new TextDecoder().decode(bytes);
    return decoder.decode(bytes);
  } catch {
    // TextDecoder throws a RangeError for a label it does not know.
    return new TextDecoder().decode(bytes);
  }
}

export interface LinkPreviewDeps {
  fetch?: typeof fetch;
  resolve?: (hostname: string) => Promise<string[]>;
  now?: () => number;
}

/**
 * The preview of `raw`. Throws `LinkPreviewRefusedError` for a URL the guard
 * refuses (bad scheme, private or loopback host, a redirect to one). Any
 * other failure (timeout, HTTP error, not HTML) returns `ok: false`.
 */
export async function getLinkPreview(
  raw: string,
  deps: LinkPreviewDeps = {},
): Promise<LinkPreview> {
  const url = assertPreviewUrl(raw);
  url.hash = "";
  const key = url.href;
  const now = deps.now ?? Date.now;
  const hit = cache.get(key);
  if (hit && now() - hit.at < (hit.value.ok ? OK_TTL_MS : FAIL_TTL_MS)) return hit.value;

  const guarded = createGuardedFetch(
    deps.fetch ?? (((input, init) => fetch(input, init)) as typeof fetch),
    {
      policy: { allowPrivate: false, allowlist: null },
      resolve: deps.resolve,
      checkUrl: (hop) => {
        assertPreviewUrl(hop.href);
      },
      label: "Link preview refused",
    },
  );
  const empty = { title: null, description: null, image: null, siteName: null };
  let value: LinkPreview;
  try {
    const response = await guarded(key, {
      headers: {
        Accept: "text/html,application/xhtml+xml",
        "User-Agent": "agent-swarm-link-preview/1.0",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const type = response.headers.get("content-type") ?? "";
    if (!response.ok || !/html/i.test(type)) {
      await response.body?.cancel().catch(() => {});
      value = { url: key, ok: false, ...empty };
    } else {
      const parsed = parseOpenGraph(
        decodeHtml(await readCapped(response, MAX_HTML_BYTES), type),
        response.url || key,
      );
      value = { url: key, ok: parsed.title !== null, ...parsed };
    }
  } catch (error) {
    if (error instanceof LinkPreviewRefusedError) throw error;
    // A name that resolves to a private address is refused; one that does not resolve is a dead link.
    if (error instanceof EgressDeniedError && /private or loopback/.test(error.message)) {
      throw new LinkPreviewRefusedError(error.message);
    }
    value = { url: key, ok: false, ...empty };
  }
  if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
  cache.set(key, { at: now(), value });
  return value;
}

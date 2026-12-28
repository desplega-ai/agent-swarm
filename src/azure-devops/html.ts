/**
 * Minimal HTML helpers for Azure Boards text. Work-item descriptions and
 * comments are HTML; prompts want plain text.
 */

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
  "&#39;": "'",
  "&nbsp;": " ",
  "&mdash;": "—",
  "&ndash;": "–",
  "&rsquo;": "’",
  "&lsquo;": "‘",
  "&rdquo;": "”",
  "&ldquo;": "“",
  "&hellip;": "…",
  "&copy;": "©",
  "&reg;": "®",
  "&trade;": "™",
};

const NAMED_ENTITY =
  /&(?:amp|lt|gt|quot|apos|#39|nbsp|mdash|ndash|rsquo|lsquo|rdquo|ldquo|hellip|copy|reg|trade);/g;

/**
 * Decode a numeric character reference's code point to its character, or
 * null when it names nothing a reference may name: beyond 0x10ffff, in the
 * surrogate range, or NUL. A reference the browser would render is one the
 * prompt should read as its character; one it would not is left as text.
 */
function fromNumericReference(cp: number): string | null {
  if (cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
  // a no-break space reads as a plain one, as &nbsp; does: prompts want
  // text the whitespace collapse below can fold
  if (cp === 0xa0 || cp === 0x202f || cp === 0x2007) return " ";
  return String.fromCodePoint(cp);
}

/** Strip tags, decode the common entities, and collapse whitespace. */
export function htmlToText(html: string | null | undefined): string {
  if (!html) return "";
  return html
    .replace(/<br\s*\/?>|<\/(?:div|p|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&#x([0-9a-f]+);|&#(\d+);/gi, (ref, hex, dec) => {
      const cp = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
      return fromNumericReference(cp) ?? ref;
    })
    .replace(NAMED_ENTITY, (entity) => ENTITIES[entity] ?? entity)
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

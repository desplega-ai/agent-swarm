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
  "&nbsp;": "\u00a0",
  "&mdash;": "—",
  "&ndash;": "–",
  "&hellip;": "…",
  "&lsquo;": "‘",
  "&rsquo;": "’",
  "&ldquo;": "“",
  "&rdquo;": "”",
};

/** Strip tags, decode the common entities, and collapse whitespace. */
export function htmlToText(html: string | null | undefined): string {
  if (!html) return "";
  return html
    .replace(/<br\s*\/?>|<\/(?:div|p|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(?:#(\d+)|#[xX]([\da-fA-F]+)|[a-z]+);/g, (entity, decimal, hex) => {
      if (decimal === undefined && hex === undefined) return ENTITIES[entity] ?? entity;
      const codePoint = decimal === undefined ? Number.parseInt(hex, 16) : Number(decimal);
      if (codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
        return entity;
      }
      return String.fromCodePoint(codePoint);
    })
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

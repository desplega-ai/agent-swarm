// Free text for the slides: titles from asks, and model ids merged across spellings.
// Nothing here may let an id, an email or a Slack id reach a slide.

import { modelVendor } from "../../../lib/model-vendor";
import type { TitleSource } from "../types";

/** A title on a slide is cut at this many characters. */
export const MAX_TITLE_CHARS = 80;

/** `Ship it`, or `A very long t...` cut at a word near `max`. */
export function clip(text: string, max = MAX_TITLE_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 3);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}...`;
}

const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;
/** Slack user, bot, workspace and channel ids (U0A3YMSRKJB, D0A4T383F, C...). */
const SLACK_ID = /\b[UBWCDG](?=[A-Z0-9]*\d)[A-Z0-9]{8,}\b/g;

/**
 * The first line a person typed, from the raw start of an ask. Slack asks
 * start with the thread history and a "[Thread follow-up]" note: both go.
 * Slack markup becomes plain text, and ids and emails are removed.
 */
export function askHeadline(raw: string | null): string | null {
  if (!raw) return null;
  let text = raw;
  const close = text.lastIndexOf("</thread_context>");
  if (close >= 0) text = text.slice(close + "</thread_context>".length);
  else if (text.trimStart().startsWith("<thread_context>")) return null;
  for (const line of text.split("\n")) {
    const clean = line
      // Leading tags such as `[goal:...]`, `[Linear DES-1]` or `[Thread follow-up ...]`.
      .replace(/^(\s*\[[^\]]*\]\s*)+/, "")
      // The speaker of a Slack line: `<@U123|Ana>: ` at the start.
      .replace(/^\s*<@[^>|]+(\|[^>]*)?>:\s*/, "")
      .replace(/<@[^>|]+\|([^>]+)>/g, "@$1")
      .replace(/<@[^>]+>/g, "")
      .replace(/<#[^>|]+\|([^>]+)>/g, "#$1")
      .replace(/<(https?:[^>|]+)\|([^>]+)>/g, "$2")
      .replace(/<(https?:[^>]+)>/g, "$1")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(EMAIL, "")
      .replace(SLACK_ID, "")
      .trim();
    if (/[\p{L}\p{N}]/u.test(clean)) return clip(clean);
  }
  return null;
}

/** The first of: own title, a title from the same session, the ask's first line. */
export function pickTitle(
  title: string | null,
  sessionTitle: string | null,
  head: string | null,
): { title: string | null; titleSource: TitleSource | null } {
  if (title) return { title: clip(title), titleSource: "title" };
  if (sessionTitle) return { title: clip(sessionTitle), titleSource: "session" };
  const line = askHeadline(head);
  return line ? { title: line, titleSource: "message" } : { title: null, titleSource: null };
}

/**
 * One id for every spelling of a model: lower case, no route or maker prefix
 * (`openrouter/deepseek/`), no date suffix, catalog names (`DeepSeek: DeepSeek
 * V4 Flash`) as ids, and Claude version dots as dashes. Null for placeholders.
 */
export function canonicalModel(raw: string | null): string | null {
  let id = (raw ?? "").trim().toLowerCase();
  if (!id || id === "unknown" || id.startsWith("<")) return null;
  const colon = id.indexOf(": ");
  if (colon >= 0) id = id.slice(colon + 2);
  id = id.replace(/\s+/g, "-");
  id = id.slice(id.lastIndexOf("/") + 1).replace(/^~/, "");
  id = id.replace(/-\d{8}$/, "");
  if (id.startsWith("claude")) id = id.replace(/(\d)\.(\d)/g, "$1-$2");
  return id || null;
}

/** The maker of a canonical model id, for the brand mark. */
export function vendorOf(model: string): string | null {
  return modelVendor(model);
}

/** A name from a table (page, app, skill, schedule, memory) for a slide: no ids, no emails, cut. */
export function safeTitle(raw: string | null): string | null {
  if (!raw) return null;
  const clean = raw.replace(EMAIL, "").replace(SLACK_ID, "").replace(/\s+/g, " ").trim();
  return /[\p{L}\p{N}]/u.test(clean) ? clip(clean) : null;
}

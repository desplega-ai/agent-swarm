/**
 * Atlassian Document Format (ADF) walker.
 *
 * Jira REST v3 returns rich-text fields (issue descriptions, comment bodies)
 * as ADF JSON trees. We need plaintext for prompt rendering and structured
 * mention extraction for bot-mention detection on inbound webhooks.
 *
 * Reference: https://developer.atlassian.com/cloud/jira/platform/apis/document/structure/
 *
 * Supported node types: paragraph, heading, bulletList, orderedList, listItem,
 * taskList, taskItem, text (with its link mark), mention, emoji, status, date,
 * hardBreak, codeBlock, blockquote, inlineCard, blockCard, embedCard. Unknown
 * types descend into `content` if present, else are skipped silently. In
 * non-prod environments a debug line is emitted so unhandled cases surface
 * during dev.
 */

import { getNodeEnv } from "../utils/node-env";

type AdfNode = {
  type?: string;
  text?: string;
  content?: unknown[];
  attrs?: Record<string, unknown>;
  marks?: unknown[];
};

function isNode(value: unknown): value is AdfNode {
  return !!value && typeof value === "object";
}

function asNodeArray(value: unknown): AdfNode[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isNode);
}

/** The target of a text node's link mark, or "" when it has none. */
function linkHref(node: AdfNode): string {
  const href = asNodeArray(node.marks).find((mark) => mark.type === "link")?.attrs?.href;
  return typeof href === "string" ? href : "";
}

/**
 * Recursively concatenate text from an ADF tree. Mentions are inlined as
 * `@<displayName>` (or `@<accountId>` if no displayName is present). Card nodes
 * emit their `attrs.url`, since a pasted Confluence or GitHub link carries no
 * text content of its own.
 *
 * Block-level nodes insert a trailing newline so consecutive paragraphs render
 * as separate lines. Hard breaks and list items also produce newlines. Ordered
 * list items are numbered from `attrs.order` (default 1). Task items are marked
 * `- [ ]` or `- [x]`. A link typed over text is followed by its URL in brackets.
 */
export function extractText(adf: unknown): string {
  if (!isNode(adf)) return "";

  const out: string[] = [];

  // A list passes each listItem its marker ("- " or "3. "); every other node
  // visits its children without one.
  const visit = (node: AdfNode, marker?: string): void => {
    const type = typeof node.type === "string" ? node.type : "";

    switch (type) {
      case "text": {
        if (typeof node.text !== "string") return;
        const href = linkHref(node);
        out.push(href && href !== node.text ? `${node.text} (${href})` : node.text);
        return;
      }
      case "mention": {
        const attrs = node.attrs ?? {};
        // Atlassian mention `text` already starts with "@" sometimes, and is
        // "" when unhydrated. Use it when it names someone, else the accountId,
        // with a single leading "@". Emit nothing when neither does.
        const label = (value: unknown): string =>
          typeof value === "string" ? value.trim().replace(/^@+/, "").trim() : "";
        const display = label(attrs.text) || label(attrs.id);
        if (display) out.push(`@${display}`);
        return;
      }
      case "emoji": {
        // `text` is the character itself and is optional; `shortName` is ":thumbsup:".
        const { text, shortName } = node.attrs ?? {};
        if (typeof text === "string" && text) out.push(text);
        else if (typeof shortName === "string") out.push(shortName);
        return;
      }
      case "status": {
        const text = node.attrs?.text;
        if (typeof text === "string") out.push(text);
        return;
      }
      case "date": {
        // `timestamp` is epoch milliseconds as a string. A blank one would parse
        // as 0 (1970-01-01), so treat it as invalid.
        const timestamp = String(node.attrs?.timestamp ?? "").trim();
        const date = new Date(timestamp ? Number(timestamp) : Number.NaN);
        if (!Number.isNaN(date.getTime())) out.push(date.toISOString().slice(0, 10));
        return;
      }
      case "hardBreak": {
        out.push("\n");
        return;
      }
      case "paragraph":
      case "heading":
      case "blockquote":
      case "codeBlock": {
        for (const child of asNodeArray(node.content)) visit(child);
        out.push("\n");
        return;
      }
      case "bulletList": {
        for (const child of asNodeArray(node.content)) visit(child, "- ");
        return;
      }
      case "orderedList": {
        // ADF allows an `order` of 0 or more, so a zero-start list keeps its 0;
        // only a missing or non-integer value falls back to 1.
        const order = node.attrs?.order;
        const start =
          typeof order === "number" && Number.isInteger(order) && order >= 0 ? order : 1;
        asNodeArray(node.content).forEach((child, index) => {
          visit(child, `${start + index}. `);
        });
        return;
      }
      case "listItem":
      case "taskItem": {
        const checkbox = node.attrs?.state === "DONE" ? "- [x] " : "- [ ] ";
        out.push(type === "taskItem" ? checkbox : (marker ?? "- "));
        for (const child of asNodeArray(node.content)) visit(child);
        // Block children inside a listItem already trail a newline, so we don't
        // double-add. But if the item only contained inline content, as a
        // taskItem always does, ensure we end on a newline.
        if (out.length > 0 && !out[out.length - 1]?.endsWith("\n")) {
          out.push("\n");
        }
        return;
      }
      case "inlineCard":
      case "blockCard":
      case "embedCard": {
        const url = node.attrs?.url;
        if (typeof url === "string" && url.length > 0) out.push(url);
        // Block and embed cards stand alone on their own line; an inline card
        // sits inside a line of text.
        if (type !== "inlineCard") out.push("\n");
        return;
      }
      case "taskList":
      case "doc": {
        for (const child of asNodeArray(node.content)) visit(child);
        return;
      }
      default: {
        // Unknown node — descend into content if present.
        if (getNodeEnv() !== "production" && type) {
          console.log(`[jira.adf] unknown node type: ${type}`);
        }
        for (const child of asNodeArray(node.content)) visit(child);
        return;
      }
    }
  };

  visit(adf);

  // Collapse trailing whitespace, preserve internal newlines.
  return out.join("").replace(/\n+$/g, "");
}

/**
 * Collect Atlassian `accountId` values from every `mention` node in the tree.
 * Returns an empty array when no mentions exist or the input is malformed.
 */
export function extractMentions(adf: unknown): string[] {
  if (!isNode(adf)) return [];

  const ids: string[] = [];

  const visit = (node: AdfNode): void => {
    if (node.type === "mention") {
      const id = node.attrs?.id;
      if (typeof id === "string" && id.length > 0) ids.push(id);
      return;
    }
    for (const child of asNodeArray(node.content)) visit(child);
  };

  visit(adf);

  return ids;
}

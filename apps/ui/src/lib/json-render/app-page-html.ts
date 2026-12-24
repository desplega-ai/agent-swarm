/**
 * The document of a `PageFrame` with an `html` prop: a page that ships inside
 * the app definition instead of living in the pages store.
 *
 * It runs in a `srcdoc` iframe WITHOUT `allow-same-origin`. A `srcdoc` document
 * otherwise takes the dashboard's origin, and the dashboard's storage holds the
 * viewer's keys. So the page has an opaque origin: no storage, no cookies, no
 * swarm API. All it can reach is `window.appContext`.
 *
 * Pure (no React, no DOM), so the rules are unit-testable.
 */
import { APP_CONTEXT_JS } from "../../../../../src/pages/browser-sdk";
import { buildPageHeadV2 } from "../../../../../src/pages/page-head";
import { resolvePageTheme } from "../../../../../src/themes/page-theme";

/** Never add `allow-same-origin` here (see above). Popups escape, or a dashboard link would open signed out. */
export const APP_PAGE_SANDBOX =
  "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox";

// `http:` media: a self-hosted dashboard on plain http has plain-http storage links.
const APP_PAGE_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https://cdn.jsdelivr.net",
  "style-src 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com data:",
  "img-src https: http: data: blob:",
  "media-src https: http: data: blob:",
].join("; ");

/**
 * The page with the CSP, the pages design system and `window.appContext` in
 * front. The parser moves the author's own `<head>` content into the same head,
 * so the page may be a whole document or a fragment. `nonce` ties the handshake
 * to this document: an opaque origin reads "null", which any document has.
 */
export function buildAppPageHtml({
  html,
  appId,
  nonce,
  mode,
  preset,
}: {
  html: string;
  appId: string;
  nonce: string;
  mode: "light" | "dark";
  preset: string | null;
}): string {
  const own = JSON.stringify({ id: appId, nonce }).replace(/</g, "\\u003c");
  return [
    "<!doctype html>",
    `<meta http-equiv="Content-Security-Policy" content="${APP_PAGE_CSP}">`,
    buildPageHeadV2({ theme: resolvePageTheme({ viewerTheme: preset }), mode }),
    `<script>window.__swarmApp = ${own};${APP_CONTEXT_JS}</script>`,
    html,
  ].join("\n");
}

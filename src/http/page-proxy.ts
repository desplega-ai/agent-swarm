import type { IncomingMessage, ServerResponse } from "node:http";
import { claimsExtensionActor } from "@desplega/extensions/runtime-operations";
import { getPage } from "../be/db";
import { managedOwner } from "../be/extensions/ownership";
import { getApiKey } from "../utils/api-key";
import {
  extractLegacyPageSession,
  extractPageSession,
  isCookieSafePageId,
} from "../utils/page-session";
import { route } from "./route-def";
import { jsonError } from "./utils";

/**
 * `/@swarm/api/*` proxy. Lives on the MAIN API server and authenticates via
 * the page-session cookie.
 *
 * Flow:
 *   1. Browser hits `/@swarm/api/<rest>` from inside an iframe of `/p/:id`.
 *   2. The browser SDK names its page in `X-Swarm-Page-Id` (else we read the
 *      same-host `/p/<id>` Referer). We read that page's `page_session_<id>`
 *      cookie (or the legacy `page_session`), verify HMAC + expiry, and
 *      require the signed payload to name the same page.
 *   3. Look up the page and recover the signed viewer identity.
 *   4. Re-issue the request to the same API server's `/api/<rest>` with
 *      the operator bearer plus the original signed session token. The bearer NEVER
 *      touches the browser, and the page owner's agent id is not forwarded.
 *
 * Cookie IS the auth — this route opts out of the global bearer gate via
 * `route({ auth: { apiKey: false } })`. Unknown paths fail closed (the
 * `isPublicRoute` check defaults to bearer-required), so we must declare the
 * route here even though we don't use route().match() for the actual
 * dispatch (we use a startsWith check below — segment-based matching gets
 * unwieldy for an arbitrary suffix).
 */

// Registered purely so the global bearer-gate (`isPublicRoute`) skips the
// API-key check for /@swarm/api/* requests. The handler below does its own
// cookie validation. The path pattern uses a single dynamic segment as a
// stand-in; the actual route accepts ANY suffix and is matched manually via
// `req.url.startsWith("/@swarm/api/")` for clarity.
route({
  method: "get",
  path: "/@swarm/api/{path}",
  pattern: ["@swarm", "api", null],
  exact: false,
  summary: "Cookie-gated proxy to the swarm API (used by db-backed page iframes)",
  tags: ["Pages"],
  responses: {
    200: {
      description: "Proxied response from the underlying /api/* endpoint",
      unstructured:
        "Body is forwarded verbatim from the proxied /api/* endpoint; shape and content-type vary per target route",
    },
    401: { description: "No or invalid page-session cookie" },
    404: { description: "Page referenced by the cookie no longer exists" },
  },
  auth: { apiKey: false },
});
route({
  method: "post",
  path: "/@swarm/api/{path}",
  pattern: ["@swarm", "api", null],
  exact: false,
  summary: "Cookie-gated proxy to the swarm API (POST)",
  tags: ["Pages"],
  responses: {
    200: {
      description: "Proxied response",
      unstructured:
        "Body is forwarded verbatim from the proxied /api/* endpoint; shape and content-type vary per target route",
    },
    401: { description: "No or invalid page-session cookie" },
  },
  auth: { apiKey: false },
  rbac: {
    ungated:
      "the page-session cookie is the credential; the handler allowlists the target and re-issues it to /api/*",
  },
});
route({
  method: "put",
  path: "/@swarm/api/{path}",
  pattern: ["@swarm", "api", null],
  exact: false,
  summary: "Cookie-gated proxy to the swarm API (PUT)",
  tags: ["Pages"],
  responses: {
    200: {
      description: "Proxied response",
      unstructured:
        "Body is forwarded verbatim from the proxied /api/* endpoint; shape and content-type vary per target route",
    },
    401: { description: "No or invalid page-session cookie" },
  },
  auth: { apiKey: false },
  rbac: {
    ungated:
      "the page-session cookie is the credential; the handler allowlists the target and re-issues it to /api/*",
  },
});
route({
  method: "delete",
  path: "/@swarm/api/{path}",
  pattern: ["@swarm", "api", null],
  exact: false,
  summary: "Cookie-gated proxy to the swarm API (DELETE)",
  tags: ["Pages"],
  responses: {
    200: {
      description: "Proxied response",
      unstructured:
        "Body is forwarded verbatim from the proxied /api/* endpoint; shape and content-type vary per target route",
    },
    401: { description: "No or invalid page-session cookie" },
  },
  auth: { apiKey: false },
  rbac: {
    ungated:
      "the page-session cookie is the credential; the handler allowlists the target and re-issues it to /api/*",
  },
});
route({
  method: "patch",
  path: "/@swarm/api/{path}",
  pattern: ["@swarm", "api", null],
  exact: false,
  summary: "Cookie-gated proxy to the swarm API (PATCH)",
  tags: ["Pages"],
  responses: {
    200: {
      description: "Proxied response",
      unstructured:
        "Body is forwarded verbatim from the proxied /api/* endpoint; shape and content-type vary per target route",
    },
    401: { description: "No or invalid page-session cookie" },
  },
  auth: { apiKey: false },
  rbac: {
    ungated:
      "the page-session cookie is the credential; the handler allowlists the target and re-issues it to /api/*",
  },
});

const PROXY_PREFIX = "/@swarm/api/";

/** Request header the browser SDK uses to say which page's session to use. */
export const PAGE_ID_REQUEST_HEADER = "x-swarm-page-id";

const PAGE_PATH_RE = /^\/p\/([^/.]+)/;

/**
 * Which page the caller claims to be: the `X-Swarm-Page-Id` header, else the
 * `/p/<id>` path of a same-host Referer (pages that call `fetch` directly
 * instead of the SDK). This only selects which cookie to read. It grants
 * nothing: the cookie's signed payload must still name this page, and the
 * forwarded `X-Page-Id` comes from that payload. `undefined` means the caller
 * named no page (a client predating per-page cookies). `null` means it named
 * one that cannot be a page id.
 * Exported for tests.
 */
export function requestedPageId(req: IncomingMessage): string | null | undefined {
  const raw = req.headers[PAGE_ID_REQUEST_HEADER];
  const fromHeader = Array.isArray(raw) ? raw[0] : raw;
  if (fromHeader !== undefined) return isCookieSafePageId(fromHeader) ? fromHeader : null;

  const referer = req.headers.referer;
  if (!referer) return undefined;
  let refererUrl: URL;
  try {
    refererUrl = new URL(referer);
  } catch {
    return undefined;
  }
  // A cross-site Referer must not pick a cookie: a custom header would force a
  // CORS preflight, a Referer does not.
  if (refererUrl.host !== req.headers.host) return undefined;
  const match = PAGE_PATH_RE.exec(refererUrl.pathname);
  if (!match) return undefined;
  let fromReferer: string;
  try {
    fromReferer = decodeURIComponent(match[1]!);
  } catch {
    return undefined;
  }
  return isCookieSafePageId(fromReferer) ? fromReferer : undefined;
}

/**
 * Reject a proxied suffix that smells like path traversal or an attempt to
 * smuggle an extra path segment via percent-encoding (e.g. `%2e%2e`, `%2f`).
 * This is a normalization guard, not a route allowlist — it doesn't track the
 * browser-SDK surface as a second source of truth, it just refuses to
 * forward anything that doesn't decode into a clean, traversal-free segment
 * sequence.
 */
function isSafeProxySuffix(suffix: string): boolean {
  if (suffix.length === 0) return true;
  for (const raw of suffix.split("/")) {
    let seg: string;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      return false; // malformed percent-encoding
    }
    if (seg.length === 0) return false; // empty segment (e.g. "//") — reject
    if (seg === "." || seg === "..") return false; // path traversal
    // A decoded segment containing a slash or backslash means the raw
    // segment smuggled an encoded separator (`%2F`, `%5C`) past the naive
    // `split("/")` above — reject rather than let a segment boundary sneak
    // past this check unaccounted for.
    if (seg.includes("/") || seg.includes("\\")) return false;
  }
  return true;
}

/**
 * What a guest page session (a password-page cookie with no signed-in user) and
 * a page that an extension installed may reach. Everything else is refused before it is forwarded:
 *   - `GET pages/<its own id>`: the page reads its own record.
 *   - `kv`, `kv/*`: the page's key-value store. The KV handler pins every such
 *     request to `task:page:<own id>` through the `X-Page-Id` header set below.
 * Exported for tests.
 */
export function isGuestAllowedProxyPath(method: string, suffix: string, pageId: string): boolean {
  const segments = suffix.split("/").map((seg) => decodeURIComponent(seg));
  if (segments[0] === "kv") return true;
  return (
    method === "GET" && segments.length === 2 && segments[0] === "pages" && segments[1] === pageId
  );
}

/**
 * Handle `/@swarm/api/*` requests. Returns `true` if the request was handled
 * (response sent), `false` if not — caller continues to the next handler.
 *
 * Place BEFORE `handlePages` in the central `handlers` array — `/@swarm/api/*`
 * does not overlap `/api/pages/*` segment-wise (different first segment), but
 * we keep the ordering explicit.
 */
export async function handlePageProxy(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = req.url ?? "";
  if (!url.startsWith(PROXY_PREFIX)) return false;

  // Strip query string for cookie/path checks, but preserve it for the
  // forwarded URL so callers like `/me?include=inbox` still work.
  const queryIdx = url.indexOf("?");
  const pathPart = queryIdx === -1 ? url : url.slice(0, queryIdx);
  const queryPart = queryIdx === -1 ? "" : url.slice(queryIdx);

  // ─── Suffix normalization ─────────────────────────────────────────────────
  // Reject path-traversal / percent-encoded segment-smuggling before doing
  // any auth work. This does NOT restrict which `/api/*` routes may be
  // forwarded — see the module comment for why a route allowlist was
  // deliberately dropped here.
  const method = (req.method ?? "GET").toUpperCase();
  const suffix = pathPart.slice(PROXY_PREFIX.length);
  if (!isSafeProxySuffix(suffix)) {
    jsonError(res, "not found", 404);
    return true;
  }

  // ─── Cookie validation ────────────────────────────────────────────────────
  const claimedPageId = requestedPageId(req);
  const session =
    claimedPageId === undefined
      ? await extractLegacyPageSession(req)
      : claimedPageId === null
        ? null
        : await extractPageSession(req, claimedPageId);
  if (!session) {
    jsonError(res, "no page session", 401);
    return true;
  }
  const { payload } = session;

  const page = await getPage(payload.pageId);
  if (!page) {
    // Cookie was issued before the page was deleted. Treat as a stale session
    // rather than 404 so the client knows to refresh / re-launch.
    jsonError(res, "page session no longer valid", 401);
    return true;
  }

  // A password-page session carries no user, so only the allowlist above is reachable.
  if (!payload.uid && !payload.op && !isGuestAllowedProxyPath(method, suffix, page.id)) {
    jsonError(res, "forbidden", 403);
    return true;
  }

  // The code of an extension page is package code, and this proxy would run its calls with the
  // rights of whoever opens it. An extension holds only its granted permissions, so its pages get
  // the same allowlist, for every viewer. A page that the extension still owns after its management
  // ended (an uninstall that kept user data) holds that code too. An agent that detaches the page
  // becomes its owner, which lifts the limit. This is a guardrail, not a security boundary: all
  // pages share this origin, so page code that knows the ID of another page can use a session that
  // the viewer has for it.
  if (
    !isGuestAllowedProxyPath(method, suffix, page.id) &&
    (claimsExtensionActor(page.agentId) ||
      (await managedOwner("page", { id: page.id, name: page.slug })))
  ) {
    jsonError(
      res,
      "A page that an extension installed may call only its own key-value store (/@swarm/api/kv). Show it in an app of the extension to give it data and actions (PageFrame, window.appContext).",
      403,
    );
    return true;
  }

  // ─── Rewrite + forward ─────────────────────────────────────────────────────
  // `/@swarm/api/me` → `/api/me`. Preserve query string.
  //
  // This is an IN-PROCESS proxy — we always dispatch to the same server we're
  // running in. We deliberately do NOT use `deriveApiBaseUrl(req)`: that would
  // honour `MCP_BASE_URL` (which may be an ngrok tunnel or other external host
  // pointing back at us), forcing a network round-trip through the public
  // surface and breaking when `localhost:<PORT>` is reachable but the public
  // URL isn't (test envs, offline dev, restrictive networks).
  const rewrittenPath = pathPart.replace(PROXY_PREFIX, "/api/");
  const port = process.env.PORT || "3013";
  const baseUrl = `http://127.0.0.1:${port}`;
  const targetUrl = `${baseUrl}${rewrittenPath}${queryPart}`;

  const apiKey = getApiKey();
  // `X-Page-Id` is the trust anchor for page-scoped KV: only the page-proxy
  // ever sets it (any external `X-Page-Id` header is dropped because we don't
  // forward the original headers). The KV handler treats this as the highest-
  // priority namespace source so a page can't escape `task:page:<own>`.
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "X-Page-Id": page.id,
    "X-Page-Session": session.token,
  };
  // The page owner is not the browser viewer. The receiving auth layer
  // verifies this original signed token before resolving any user identity.
  // It also loads the page's execution context for agent-scoped memory operations.

  // Forward content-type / accept verbatim for non-GET so JSON bodies work.
  const reqContentType = req.headers["content-type"];
  if (reqContentType) {
    headers["Content-Type"] = Array.isArray(reqContentType) ? reqContentType[0]! : reqContentType;
  }
  const reqAccept = req.headers.accept;
  if (reqAccept) {
    headers.Accept = Array.isArray(reqAccept) ? reqAccept[0]! : reqAccept;
  }

  // Pull the body if there is one. We DO buffer here — page traffic is
  // expected to be small JSON payloads, and streaming would complicate cookie
  // failure-mode handling. `method` was already resolved above for the
  // allowlist check.
  let body: Buffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (chunks.length > 0) body = Buffer.concat(chunks);
  }

  let upstream: Response;
  try {
    upstream = await fetch(targetUrl, {
      method,
      headers,
      body,
      // Prevent the runtime from following redirects — surface them to the
      // caller as-is so the SDK sees the same response it would direct-fetching.
      redirect: "manual",
    });
  } catch (err) {
    // Don't echo the underlying error to the client (could leak target URL
    // shape under some env-var typos). Log to server, send generic 502.
    console.error("[page-proxy] upstream fetch failed:", err);
    jsonError(res, "upstream error", 502);
    return true;
  }

  // Pipe upstream response back. Preserve status + content-type.
  const upstreamCt = upstream.headers.get("content-type");
  if (upstreamCt) res.setHeader("Content-Type", upstreamCt);

  // Copy a small allowlist of useful headers. Don't blanket-forward — upstream
  // may include `Set-Cookie` we don't want to re-emit, etc.
  const cacheControl = upstream.headers.get("cache-control");
  if (cacheControl) res.setHeader("Cache-Control", cacheControl);

  res.writeHead(upstream.status);
  const buf = Buffer.from(await upstream.arrayBuffer());
  res.end(buf);
  return true;
}

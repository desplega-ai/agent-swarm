import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { AssetKeyAuthorizationError } from "../be/asset-key-auth";
import { encryptSecret, getEncryptionKey } from "../be/crypto";
import {
  countAllPages,
  countPagesByAgent,
  createPage,
  deletePage,
  getLatestPageBySlug,
  getLeadAgent,
  getPage,
  getPageBySlug,
  getPagePassword,
  getPageVersion,
  getPageVersions,
  listAllPages,
  listPagesByAgent,
  updatePage,
  withFavoriteFlags,
} from "../be/db";
import { getPageEditCounter } from "../be/db/page-versions";
import { snapshotPage } from "../pages/version";
import { resolveTemplate } from "../prompts/resolver";
import { authorizeHttpAssetKeyWrite, resolveDashboardUser } from "./asset-key-write";
// Side-effect import: registers `task.page.feedback`.
import "../prompts/session-templates";
import { can } from "../rbac";
import { createTaskWithSiblingAwareness } from "../tasks/sibling-awareness";
import { readThemeFields } from "../themes/page-fields";
import { THEME_PRESET_IDS } from "../themes/presets";
import {
  AssetKeySchema,
  type Page,
  PageAuthModeSchema,
  PageContentTypeSchema,
  PageSchema,
  type PageSummary,
  PageThemeTokensInputSchema,
  PageVersionSchema,
} from "../types";
import { getAppUrl, getPublicMcpBaseUrl } from "../utils/constants";
import { isLocalDevPageRequest, pageSessionSetCookies } from "../utils/page-session";
import { authUser, getRequestAuth, isOperatorAuth } from "../utils/request-auth-context";
import { resolveHttpFavoriteOwner } from "./favorite-owner";
import { rejectGuest, resolveRequestPrincipal } from "./request-principal";
import { route } from "./route-def";
import { resolveTaskRequester } from "./tasks";
import {
  BODY_TOO_LARGE,
  enforceContentLengthCap,
  isOriginAllowedForCredentials,
  jsonError,
} from "./utils";

/**
 * Per-page body-size cap. Page bodies are stored as a TEXT column with no
 * per-instance quota, so we bound individual writes here. 5 MiB comfortably
 * holds a JSON-render spec or static HTML report; anything larger is almost
 * certainly an agent runaway. Bumping requires careful thought about the
 * SQLite write-amplification (full body is snapshotted into page_versions on
 * every update).
 */
const MAX_PAGE_BODY_BYTES = 5 * 1024 * 1024;

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Lightweight kebab-case slug generator. Lowercases, replaces any run of
 * non-alphanumeric chars with a single hyphen, trims hyphens, falls back to
 * "page" if the result is empty (e.g. a title of "!!!").
 */
function slugify(input: string): string {
  const slug = input
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "page";
}

// ─── Response Schemas ───────────────────────────────────────────────────────

/**
 * Shape of a single page row as returned by the get-by-id / resolve-by-slug
 * routes: the `Page` row (with its already-optional `favorite`, populated by
 * `withFavoriteFlags` on the normal path but structurally optional to match
 * the `decorated ?? page` defensive fallback in the handler) plus the two
 * share-URL pointers added by `withShareUrls`.
 */
const PageWithShareUrlsSchema = PageSchema.extend({
  api_url: z.string(),
  app_url: z.string(),
});

/**
 * `/api/pages` list item. `body` / `passwordHash` are only present when the
 * caller passes `?fields=full` (otherwise the slim `PageSummary` shape is
 * used, which omits them entirely) — modeled as optional rather than a union
 * since both shapes share every other field verbatim.
 */
const PageListItemSchema = PageSchema.partial({
  body: true,
  passwordHash: true,
  hasViewablePassword: true,
  theme: true,
  themeTokens: true,
  designVersion: true,
}).extend({
  favorite: z.boolean(),
  api_url: z.string(),
  app_url: z.string(),
});

/** Design fields shared by the create and update bodies. */
const pageDesignBodyFields = {
  theme: z
    .string()
    .nullable()
    .optional()
    .describe(
      `Theme preset id that restyles the whole page. One of: ${THEME_PRESET_IDS.join(", ")}. Omit to follow the viewer's theme. Pass null on update to clear it.`,
    ),
  themeTokens: PageThemeTokensInputSchema.nullable()
    .optional()
    .describe(
      'Per-page token overrides, applied on top of the preset. Send { light, dark } maps of token name to CSS value, or { format: "css", css } with a CSS variable block (:root, .dark, @theme). Stored normalized. Names outside the token contract, and values that reference a variable outside it, are ignored and listed in ignoredTokens. Replaces the stored overrides. Pass null on update to clear them.',
    ),
  designVersion: z
    .number()
    .int()
    .min(1)
    .max(2)
    .optional()
    .describe(
      "Design system version. 2 is the swarm design system and the default for new pages. 1 is the original look that older pages keep. Omit on update to keep the stored value.",
    ),
};

// ─── Route Definitions ──────────────────────────────────────────────────────

const createPageRoute = route({
  method: "post",
  path: "/api/pages",
  pattern: ["api", "pages"],
  summary: "Create a new page",
  tags: ["Pages"],
  body: z.object({
    key: AssetKeySchema.optional(),
    slug: z.string().min(1).optional(),
    title: z.string().min(1),
    description: z.string().optional(),
    contentType: PageContentTypeSchema,
    authMode: PageAuthModeSchema.default("authed"),
    password: z.string().min(1).optional(),
    body: z.string(),
    needsCredentials: z.array(z.string()).optional(),
    ...pageDesignBodyFields,
  }),
  responses: {
    201: {
      description: "Page created",
      schema: z.object({
        id: z.string(),
        key: AssetKeySchema,
        version: z.literal(1),
        api_url: z.string(),
        app_url: z.string(),
        ignoredTokens: z
          .array(z.string())
          .optional()
          .describe(
            "Theme tokens the importer ignored. A bare name is outside the token contract. Other entries give the reason, for example --font-sans (references --font-geist-sans) or --ring (in .card). Absent when none were ignored.",
          ),
        designVersion: z
          .number()
          .int()
          .min(1)
          .describe("The design version of the new page: 2 unless the body set designVersion: 1."),
      }),
    },
    400: { description: "Invalid body, unknown theme, or invalid themeTokens" },
    409: { description: "Slug already exists for this agent" },
  },
  rbac: {
    ungated:
      "agents publish pages like the create-page tool; no verb covers page writes, so user roles need admin",
  },
});

const getPageRoute = route({
  method: "get",
  path: "/api/pages/{id}",
  pattern: ["api", "pages", null],
  summary: "Get a page by ID",
  tags: ["Pages"],
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Page row", schema: PageWithShareUrlsSchema },
    404: { description: "Page not found" },
  },
});

const getPageMetaRoute = route({
  method: "get",
  path: "/api/pages/{id}/meta",
  pattern: ["api", "pages", null, "meta"],
  summary: "Get a page's metadata by ID",
  description:
    "The `/api/pages` list row of one page: title, slug, key, timestamps and share URLs, WITHOUT the `body`, `passwordHash` and design fields. For views that show a page's name, not the page.",
  tags: ["Pages"],
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Page list row", schema: PageListItemSchema },
    404: { description: "Page not found" },
  },
});

const getPagePasswordRoute = route({
  method: "get",
  path: "/api/pages/{id}/password",
  pattern: ["api", "pages", null, "password"],
  summary: "Reveal a password-protected page's password (admin only)",
  description:
    "Decrypts and returns the stored page password for authorized dashboard admins. Returns `{ password: null, viewable: false }` for legacy bcrypt-only pages until an admin resets the password.",
  tags: ["Pages"],
  params: z.object({ id: z.string() }),
  rbac: { permission: "page.read.secrets" },
  responses: {
    200: {
      description: "Page password visibility and plaintext password when viewable",
      schema: z.object({
        password: z.string().nullable(),
        viewable: z.boolean(),
      }),
    },
    400: { description: "Page is not password-protected" },
    403: { description: "Admin permission required" },
    404: { description: "Page not found" },
  },
});

const resolvePageRoute = route({
  method: "get",
  path: "/api/pages/resolve",
  pattern: ["api", "pages", "resolve"],
  summary: "Resolve a page by slug",
  tags: ["Pages"],
  query: z.object({
    slug: z.string().min(1),
    agentId: z.string().min(1).optional(),
  }),
  responses: {
    200: { description: "Resolved page row", schema: PageWithShareUrlsSchema },
    404: { description: "Page not found" },
  },
});

/**
 * Issue a page-session cookie for a given page id. Bearer-authed.
 *
 * Per auth_mode:
 *   - `public`: cookie issued (uniform path — even public pages can be loaded
 *     with cookie context if desired).
 *   - `authed`: cookie issued (normal flow).
 *   - `password`: rejected with 400 — password pages must be unlocked via
 *     `?key=` query / HTTP Basic on `/p/:id` directly (step-5). Bearer-side
 *     issuance would bypass the password check entirely.
 *
 * Response: 204 No Content + `Set-Cookie: page_session_<id>=<signed>; HttpOnly; ...`.
 */
const launchPageRoute = route({
  method: "post",
  path: "/api/pages/{id}/launch",
  pattern: ["api", "pages", null, "launch"],
  summary: "Launch a page session (issues HttpOnly cookie)",
  description:
    "The session acts as the caller's user for a user token, or as the active user named in `X-Swarm-User-Id` for the operator key (the dashboard's user picker). Any other operator-key launch gets an operator session with a guest name.",
  tags: ["Pages"],
  params: z.object({ id: z.string() }),
  rbac: { permission: "page.launch" },
  responses: {
    204: { description: "Cookie issued" },
    400: { description: "Launch not supported for this page (e.g. password mode)" },
    403: { description: "Caller may not open pages" },
    404: { description: "Page not found" },
  },
});

/**
 * PUT /api/pages/:id — update an existing page. Body is the same shape as
 * POST minus `slug` (slug is immutable post-create to keep the URL stable);
 * any subset of the other fields may be sent. Snapshot of the pre-update
 * state is captured BEFORE applying the patch (mirrors snapshotWorkflow at
 * src/http/workflows.ts:483).
 */
const updatePageRoute = route({
  method: "put",
  path: "/api/pages/{id}",
  pattern: ["api", "pages", null],
  summary: "Update an existing page",
  tags: ["Pages"],
  params: z.object({ id: z.string() }),
  body: z.object({
    key: AssetKeySchema.optional(),
    title: z.string().min(1).optional(),
    description: z.string().nullable().optional(),
    contentType: PageContentTypeSchema.optional(),
    authMode: PageAuthModeSchema.optional(),
    password: z.string().min(1).nullable().optional(),
    body: z.string().optional(),
    needsCredentials: z.array(z.string()).nullable().optional(),
    ...pageDesignBodyFields,
  }),
  responses: {
    200: {
      description: "Page updated",
      schema: z.object({
        id: z.string(),
        key: AssetKeySchema,
        version: z.number().int().min(1),
        ignoredTokens: z
          .array(z.string())
          .optional()
          .describe(
            "Theme tokens the importer ignored. A bare name is outside the token contract. Other entries give the reason, for example --font-sans (references --font-geist-sans) or --ring (in .card). Absent when none were ignored.",
          ),
        designVersion: z
          .number()
          .int()
          .min(1)
          .describe(
            "The design version the page has after the update. An omitted designVersion keeps the stored one, so an older page stays on 1.",
          ),
      }),
    },
    400: { description: "Unknown theme or invalid themeTokens" },
    404: { description: "Page not found" },
    413: { description: "Payload too large" },
  },
  rbac: {
    ungated:
      "agents publish pages like the create-page tool; no verb covers page writes, so user roles need admin",
  },
});

/**
 * POST /api/pages/:id/feedback — turn the element comments collected by the
 * in-page feedback overlay (`?__swarm-feedback`, see
 * `src/pages/feedback-overlay.ts`) into one task for the lead. In the
 * dashboard the SPA calls it with its bearer for the page it shows. A page
 * opened directly reaches it through the `/@swarm/api/*` page proxy, which
 * pins `X-Page-Id` to the cookie's page, so a page can only file feedback on
 * itself. Guest (password) sessions are refused by the proxy allowlist.
 */
const PageFeedbackCommentSchema = z.object({
  selector: z.string().min(1).max(1000),
  comment: z.string().trim().min(1).max(4000),
  tagName: z.string().max(64).optional(),
  text: z.string().max(500).optional(),
  html: z.string().max(1000).optional(),
});

const pageFeedbackRoute = route({
  method: "post",
  path: "/api/pages/{id}/feedback",
  pattern: ["api", "pages", null, "feedback"],
  summary: "Send element comments on a page to the lead as a feedback task",
  tags: ["Pages"],
  params: z.object({ id: z.string() }),
  body: z.object({
    pageUrl: z.string().max(2000).optional(),
    note: z.string().trim().max(4000).optional(),
    comments: z.array(PageFeedbackCommentSchema).min(1).max(50),
    /**
     * Session context key from the dashboard's contextual session panel,
     * `task:ui:page:<page id or slug>:<uuid>`. Lets the task show up as a
     * session for this page. Defaults to a fresh key under the page id.
     */
    contextKey: z.string().max(300).optional(),
    /** Requester hint, same rules as `POST /api/tasks` (TRUST_BODY_REQUESTED_BY_USER_ID). */
    requestedByUserId: z.string().optional(),
  }),
  responses: {
    201: {
      description: "Feedback task created",
      schema: z.object({
        taskId: z.string(),
        status: z.string(),
        agentId: z.string().nullable(),
        task_url: z.string(),
      }),
    },
    400: { description: "Invalid body, or a context key for another page" },
    403: { description: "Page session is scoped to a different page" },
    404: { description: "Page not found" },
    413: { description: "Payload too large" },
  },
  rbac: {
    ungated:
      "creates a lead task, same posture as POST /api/tasks; guest page sessions are refused by the page proxy",
  },
});

const MAX_PAGE_FEEDBACK_BYTES = 256 * 1024;

const deletePageRoute = route({
  method: "delete",
  path: "/api/pages/{id}",
  pattern: ["api", "pages", null],
  summary: "Delete a page (and all version history)",
  tags: ["Pages"],
  params: z.object({ id: z.string() }),
  responses: {
    204: { description: "Page deleted" },
    404: { description: "Page not found" },
  },
  rbac: { permission: "page.delete.any" },
});

const listPagesRoute = route({
  method: "get",
  path: "/api/pages",
  pattern: ["api", "pages"],
  summary: "List pages",
  description:
    "Returns pages WITHOUT the heavy `body` (the full HTML/JSON document) and `passwordHash` by default — list views never render the body. Pass `fields=full` to restore `body`. Fetch a full page via `GET /api/pages/{id}`.",
  tags: ["Pages"],
  query: z.object({
    agentId: z.string().min(1).optional(),
    key: AssetKeySchema.optional(),
    keyPrefix: AssetKeySchema.optional(),
    /** Matches the title, slug or description anywhere, case-insensitive. */
    q: z.string().trim().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
    offset: z.coerce.number().int().min(0).optional(),
    /** `full` restores the legacy shape (includes `body`); default is slim. */
    fields: z.enum(["full", "slim"]).optional(),
  }),
  responses: {
    200: {
      description: "Page list with totals + share-URL pointers",
      schema: z.object({
        pages: z.array(PageListItemSchema),
        total: z.number().int(),
        limit: z.number().int(),
        offset: z.number().int(),
      }),
    },
  },
});

/**
 * GET /api/pages/actions — discovery endpoint for the JSON-page action
 * allowlist (step-7 of the db-backed-pages plan). Returns the full set of
 * action types that a JSON page can declare, plus a JSON-Schema rendering of
 * each action's params (derived from the same Zod schemas the SPA uses, so
 * the contract is single-source-of-truth).
 *
 * Used by tools that generate pages programmatically (agents, fixtures,
 * future MCP tooling) to introspect what's supported without scraping the
 * skill markdown.
 */
const listPageActionsRoute = route({
  method: "get",
  path: "/api/pages/actions",
  pattern: ["api", "pages", "actions"],
  summary: "List JSON-page action allowlist (with param JSON Schemas)",
  tags: ["Pages"],
  responses: {
    200: {
      description: "Action allowlist",
      schema: z.object({
        actions: z.array(
          z.object({
            name: z.string(),
            description: z.string(),
            // Rendered via `z.toJSONSchema()` — a draft-7 JSON Schema document,
            // not otherwise modeled as a zod entity.
            params: z.record(z.string(), z.unknown()),
            sdkMethods: z.array(z.string()).optional(),
          }),
        ),
      }),
    },
  },
});

/**
 * Action-param schemas duplicated from `apps/ui/src/pages/pages/[id]/json-page-renderer.tsx`.
 * Kept here (not imported from `apps/ui/`) because the API server must not depend on
 * the SPA build. If you change one side, update the other — there's an
 * end-to-end test in step-7's qa-use scenario that exercises both action paths,
 * so drift surfaces fast in practice.
 */
const SDK_METHODS = [
  "createTask",
  "getTasks",
  "getTaskDetails",
  "storeProgress",
  "postMessage",
  "readMessages",
  "getSwarm",
  "listServices",
  "slackReply",
] as const;

const swarmSdkActionParamsSchema = z.object({
  sdk: z.enum(SDK_METHODS),
  args: z.record(z.string(), z.unknown()).optional(),
});

const swarmCallActionParamsSchema = z.object({
  method: z.enum(["GET", "POST", "PUT", "DELETE", "PATCH"]),
  endpoint: z.string(),
  body: z.record(z.string(), z.unknown()).optional(),
});

const listPageVersionsRoute = route({
  method: "get",
  path: "/api/pages/{id}/versions",
  pattern: ["api", "pages", null, "versions"],
  summary: "List version snapshots for a page",
  tags: ["Pages"],
  params: z.object({ id: z.string() }),
  responses: {
    200: {
      description: "Version list (newest first)",
      schema: z.object({ versions: z.array(PageVersionSchema) }),
    },
    404: { description: "Page not found" },
  },
});

const getPageVersionRoute = route({
  method: "get",
  path: "/api/pages/{id}/versions/{version}",
  pattern: ["api", "pages", null, "versions", null],
  summary: "Get a single page-version snapshot",
  tags: ["Pages"],
  params: z.object({ id: z.string(), version: z.coerce.number().int().min(1) }),
  responses: {
    200: { description: "Version snapshot", schema: PageVersionSchema },
    404: { description: "Page or version not found" },
  },
});

/**
 * Cookie issuance moved to `src/utils/page-session.ts::issuePageSessionCookie`
 * so the password-flow on `/p/:id` (step-5) can mint cookies via the same
 * helper. `dev=true` softens the cookie for `http://localhost` (no Secure
 * required; SameSite=Lax). Detected by `isLocalDevPageRequest()` in `src/utils/page-session.ts`.
 */

/**
 * Apply CORS headers needed for the cross-origin launch call. The SPA on
 * `localhost:5274` calls `localhost:3013` with `credentials: 'include'`,
 * which requires:
 *   - `Access-Control-Allow-Origin: <exact origin>` (NOT `*`)
 *   - `Access-Control-Allow-Credentials: true`
 *
 * Production paths typically use a shared parent domain (cookie scoped via
 * `Domain=`), but for local dev we have to be explicit.
 */
function applyLaunchCors(req: IncomingMessage, res: ServerResponse): void {
  const origin = (req.headers.origin as string | undefined) ?? "";
  if (origin) {
    res.setHeader("Vary", "Origin");
    // Cookie issuance always requires the hosted/dev or configured allowlist.
    if (isOriginAllowedForCredentials(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
}

/**
 * Resolve the public API base URL used to build a page's `api_url` share
 * pointer (handed to a browser). Delegates to the shared
 * {@link getPublicMcpBaseUrl} helper (trailing slashes already stripped) so
 * callers can concatenate `/p/:id` directly.
 */
function getApiBaseUrl(): string {
  return getPublicMcpBaseUrl();
}

/**
 * Resolve the SPA / dashboard base URL used to build a page's `app_url` share
 * pointer (→ `/pages/:id`). Delegates to the shared {@link getAppUrl} helper.
 */
function getAppBaseUrl(): string {
  return getAppUrl();
}

/** Decorate a page row with share-URL pointers. */
function withShareUrls<T extends { id: string; slug: string }>(
  page: T,
): T & { app_url: string; api_url: string } {
  return {
    ...page,
    api_url: `${getApiBaseUrl()}/p/${page.id}`,
    app_url: `${getAppBaseUrl()}/pages/${page.slug}`,
  };
}

/**
 * Viewer and page-supplied text sits inside a `<page_feedback>` block in the
 * task prompt. Defuse any tag of that name so the text cannot close the block
 * early and pose as instructions.
 */
function defuseFeedbackTags(value: string): string {
  return value.replace(/<(\/?page_feedback)/gi, "‹$1");
}

/**
 * Session context key for a feedback task, matching the dashboard's
 * contextual session panel (`apps/ui/src/lib/page-context.ts`): page key
 * `task:ui:page:<ref>` plus a per-session uuid. `ref` is whatever the SPA
 * route used, so it may be the page id or its slug. Returns null for a key
 * that names anything else.
 */
function feedbackContextKey(page: Page, requested: string | undefined): string | null {
  if (requested === undefined) return `task:ui:page:${page.id}:${randomUUID()}`;
  const match = /^task:ui:page:([^:]+):[0-9a-f-]{36}$/i.exec(requested);
  if (!match) return null;
  let ref: string;
  try {
    ref = decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
  return ref === page.id || ref === page.slug ? requested : null;
}

/** Render the overlay's element comments as a numbered markdown list for the task prompt. */
function formatFeedbackComments(comments: z.infer<typeof PageFeedbackCommentSchema>[]): string {
  const indent = (value: string) => value.replace(/\n/g, "\n   ");
  return comments
    .map((c, i) => {
      const lines = [`${i + 1}. Element: \`${c.selector}\`${c.tagName ? ` (<${c.tagName}>)` : ""}`];
      if (c.text) lines.push(`   Excerpt: "${indent(c.text)}"`);
      if (c.html) lines.push(`   HTML: ${indent(c.html)}`);
      lines.push(`   Comment: ${indent(c.comment)}`);
      return lines.join("\n");
    })
    .join("\n\n");
}

// ─── Handler ────────────────────────────────────────────────────────────────

export async function handlePages(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  myAgentId: string | undefined,
): Promise<boolean> {
  if (createPageRoute.match(req.method, pathSegments)) {
    // Body-size cap. Page bodies land in SQLite TEXT — cap large writes.
    if (enforceContentLengthCap(req, res, MAX_PAGE_BODY_BYTES) === BODY_TOO_LARGE) return true;
    const parsed = await createPageRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    if (!myAgentId) {
      jsonError(res, "X-Agent-ID header required", 400);
      return true;
    }

    const themeFields = readThemeFields(parsed.body);
    if ("error" in themeFields) {
      jsonError(res, themeFields.error, 400);
      return true;
    }

    const slug = parsed.body.slug ?? slugify(parsed.body.title);

    // Hash password if provided, and store an AES-256-GCM encrypted copy when
    // authMode is "password" so dashboard admins can view or copy it.
    let passwordHash: string | undefined;
    let passwordEncrypted: string | null | undefined;
    if (parsed.body.password) {
      passwordHash = await Bun.password.hash(parsed.body.password, "bcrypt");
      if (parsed.body.authMode === "password") {
        passwordEncrypted = encryptSecret(parsed.body.password, getEncryptionKey());
      }
    }

    try {
      const key = parsed.body.key
        ? await authorizeHttpAssetKeyWrite(req, myAgentId, parsed.body.key)
        : undefined;
      const page = await createPage({
        key,
        agentId: myAgentId,
        slug,
        title: parsed.body.title,
        description: parsed.body.description,
        contentType: parsed.body.contentType,
        authMode: parsed.body.authMode,
        passwordHash,
        passwordEncrypted,
        body: parsed.body.body,
        needsCredentials: parsed.body.needsCredentials,
        theme: themeFields.theme,
        themeTokens: themeFields.themeTokens,
        designVersion: parsed.body.designVersion,
      });
      // First write has no prior snapshot — version 1 is implicit (the parent
      // IS v1). Subsequent edits land via PUT and bump the counter.
      createPageRoute.respond(res, 201, {
        id: page.id,
        key: page.key,
        version: 1,
        api_url: `${getApiBaseUrl()}/p/${page.id}`,
        app_url: `${getAppBaseUrl()}/pages/${page.slug}`,
        ...(themeFields.ignored.length > 0 ? { ignoredTokens: themeFields.ignored } : {}),
        designVersion: page.designVersion,
      });
    } catch (err) {
      if (err instanceof AssetKeyAuthorizationError) {
        jsonError(res, err.message, err.statusCode);
        return true;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("UNIQUE")) {
        jsonError(res, `Page with slug "${slug}" already exists for this agent`, 409);
        return true;
      }
      throw err;
    }
    return true;
  }

  // GET /api/pages/actions — JSON-page action allowlist. MUST come BEFORE
  // getPageRoute (which matches `["api", "pages", null]`) because otherwise
  // the `null`-wildcard slot would capture "actions" as a page id.
  if (listPageActionsRoute.match(req.method, pathSegments)) {
    const sdkSchema = z.toJSONSchema(swarmSdkActionParamsSchema, { target: "draft-7" });
    const callSchema = z.toJSONSchema(swarmCallActionParamsSchema, { target: "draft-7" });
    listPageActionsRoute.respond(res, 200, {
      actions: [
        {
          name: "swarm.sdk",
          description: "Invoke a method on the in-SPA Swarm SDK with the viewer's bearer.",
          params: sdkSchema,
          sdkMethods: [...SDK_METHODS],
        },
        {
          name: "swarm.call",
          description: "Raw HTTP call to a swarm /api/* endpoint with the viewer's bearer.",
          params: callSchema,
        },
      ],
    });
    return true;
  }

  // GET /api/pages/resolve?slug=... — used by the SPA `/pages/:idOrSlug`
  // route. Slugs are unique per agent, not globally, so the no-agent form
  // intentionally resolves the newest-updated matching page.
  if (resolvePageRoute.match(req.method, pathSegments)) {
    const parsed = await resolvePageRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const page = parsed.query.agentId
      ? await getPageBySlug(parsed.query.agentId, parsed.query.slug)
      : await getLatestPageBySlug(parsed.query.slug);
    if (!page) {
      res.writeHead(404);
      res.end();
      return true;
    }
    const favoriteScope = (await resolveHttpFavoriteOwner(req, myAgentId))?.scope;
    const [decorated] = await withFavoriteFlags([page], { favoriteScope, itemType: "page" });
    resolvePageRoute.respond(res, 200, withShareUrls(decorated ?? page));
    return true;
  }

  // GET /api/pages — listing. MUST come BEFORE getPageRoute because both
  // patterns start with `["api", "pages"]` and the list pattern is shorter.
  // Optional `agentId` query filter narrows to a single owner — used by the
  // SPA's "My pages only" toggle. Omitting it returns all pages visible to
  // the caller (no per-row ACL in v1).
  if (listPagesRoute.match(req.method, pathSegments)) {
    const parsed = await listPagesRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const limit = parsed.query.limit ?? 50;
    const offset = parsed.query.offset ?? 0;
    // List responses default to slim (no `body`); `?fields=full` restores it.
    const full = parsed.query.fields === "full";
    const keyFilters = {
      key: parsed.query.key,
      keyPrefix: parsed.query.keyPrefix,
      q: parsed.query.q,
    };
    let pages: Array<Page | PageSummary>;
    let total: number;
    if (parsed.query.agentId) {
      pages = await (full
        ? listPagesByAgent(parsed.query.agentId, limit, offset, keyFilters)
        : listPagesByAgent(parsed.query.agentId, limit, offset, {
            ...keyFilters,
            slim: true,
          }));
      total = await countPagesByAgent(parsed.query.agentId, keyFilters);
    } else {
      pages = await (full
        ? listAllPages(limit, offset, keyFilters)
        : listAllPages(limit, offset, { ...keyFilters, slim: true }));
      total = await countAllPages(keyFilters);
    }
    const favoriteScope = (await resolveHttpFavoriteOwner(req, myAgentId))?.scope;
    const decoratedPages = await withFavoriteFlags(pages, { favoriteScope, itemType: "page" });
    listPagesRoute.respond(res, 200, {
      pages: decoratedPages.map(withShareUrls),
      // Filter-aware total (real row count, not the current page's length) so
      // the UI pager reflects all pages, not just what this request returned.
      total,
      limit,
      offset,
    });
    return true;
  }

  // GET /api/pages/:id/versions/:version — single-version snapshot. Match
  // BEFORE the listVersions / getPage routes because it has the deepest path.
  if (getPageVersionRoute.match(req.method, pathSegments)) {
    const parsed = await getPageVersionRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const page = await getPage(parsed.params.id);
    if (!page) {
      res.writeHead(404);
      res.end();
      return true;
    }
    if (myAgentId && page.agentId !== myAgentId) {
      jsonError(res, "Page belongs to another agent", 403);
      return true;
    }
    const version = await getPageVersion(parsed.params.id, parsed.params.version);
    if (!version) {
      res.writeHead(404);
      res.end();
      return true;
    }
    getPageVersionRoute.respond(res, 200, version);
    return true;
  }

  // GET /api/pages/:id/versions — full version history (newest first).
  if (listPageVersionsRoute.match(req.method, pathSegments)) {
    const parsed = await listPageVersionsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const page = await getPage(parsed.params.id);
    if (!page) {
      res.writeHead(404);
      res.end();
      return true;
    }
    if (myAgentId && page.agentId !== myAgentId) {
      jsonError(res, "Page belongs to another agent", 403);
      return true;
    }
    const versions = await getPageVersions(parsed.params.id);
    listPageVersionsRoute.respond(res, 200, { versions });
    return true;
  }

  if (getPageMetaRoute.match(req.method, pathSegments)) {
    const parsed = await getPageMetaRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const full = await getPage(parsed.params.id);
    if (!full) {
      res.writeHead(404);
      res.end();
      return true;
    }
    // The list row: no body, password hash or design fields.
    const {
      body: _body,
      passwordHash: _passwordHash,
      hasViewablePassword: _hasViewablePassword,
      theme: _theme,
      themeTokens: _themeTokens,
      designVersion: _designVersion,
      ...page
    } = full;
    // Same object-level rule as GET /api/pages/:id.
    if (myAgentId && page.agentId !== myAgentId) {
      jsonError(res, "Page belongs to another agent", 403);
      return true;
    }
    const favoriteScope = (await resolveHttpFavoriteOwner(req, myAgentId))?.scope;
    const [decorated] = await withFavoriteFlags([page], { favoriteScope, itemType: "page" });
    getPageMetaRoute.respond(
      res,
      200,
      withShareUrls({ ...page, favorite: decorated?.favorite ?? false }),
    );
    return true;
  }

  // GET /api/pages/:id/password: decrypt and return the stored page password
  // ONLY for authorized human admins (grantsAll / page.read.secrets) or the
  // operator key without an agent identity.
  if (getPagePasswordRoute.match(req.method, pathSegments)) {
    const parsed = await getPagePasswordRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    // Reject any request originating from a page session (/@swarm/api proxy),
    // even when the viewer is an admin or operator: untrusted page code must
    // never inherit its viewer's access to plaintext page passwords.
    if (
      getRequestAuth(req)?.page !== undefined ||
      req.headers["x-page-session"] !== undefined ||
      req.headers["x-page-id"] !== undefined
    ) {
      jsonError(res, "Forbidden: page sessions cannot read page passwords", 403);
      return true;
    }

    const principal = await resolveRequestPrincipal(req, myAgentId, {
      precedence: "agent-first",
      unauthenticatedFallback: "operator",
    });
    const decision = principal
      ? can({
          principal,
          verb: "page.read.secrets",
          resource: { kind: "none" },
          source: "http",
        })
      : { allow: false as const, reason: "no authenticated principal" };
    if (!decision.allow) {
      jsonError(res, `Forbidden: ${decision.reason}`, 403);
      return true;
    }

    const info = await getPagePassword(parsed.params.id);
    if (!info) {
      jsonError(res, "Page not found", 404);
      return true;
    }
    if (info.authMode !== "password") {
      jsonError(res, "Page is not password-protected", 400);
      return true;
    }
    res.setHeader("Cache-Control", "no-store");
    getPagePasswordRoute.respond(res, 200, {
      password: info.password,
      viewable: info.viewable,
    });
    return true;
  }

  if (getPageRoute.match(req.method, pathSegments)) {
    const parsed = await getPageRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const page = await getPage(parsed.params.id);
    if (!page) {
      res.writeHead(404);
      res.end();
      return true;
    }
    // Object-level authorization: an agent-authenticated caller may only read
    // its own pages. Operator/dashboard callers (no X-Agent-ID) keep full
    // access, matching the convention in src/http/tasks.ts.
    if (myAgentId && page.agentId !== myAgentId) {
      jsonError(res, "Page belongs to another agent", 403);
      return true;
    }
    const favoriteScope = (await resolveHttpFavoriteOwner(req, myAgentId))?.scope;
    const [decorated] = await withFavoriteFlags([page], { favoriteScope, itemType: "page" });
    const body = withShareUrls(decorated ?? page);
    if (getRequestAuth(req)?.kind === "guest") {
      delete body.passwordHash;
      delete body.hasViewablePassword;
    }
    getPageRoute.respond(res, 200, body);
    return true;
  }

  // PUT /api/pages/:id — update an existing page. Snapshot BEFORE update.
  if (updatePageRoute.match(req.method, pathSegments)) {
    if (rejectGuest(req, res)) return true;
    if (enforceContentLengthCap(req, res, MAX_PAGE_BODY_BYTES) === BODY_TOO_LARGE) return true;
    const parsed = await updatePageRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const existing = await getPage(parsed.params.id);
    if (!existing) {
      res.writeHead(404);
      res.end();
      return true;
    }

    if (myAgentId && existing.agentId !== myAgentId) {
      jsonError(res, "Page belongs to another agent", 403);
      return true;
    }

    // Before the snapshot: a rejected theme must not leave a version row behind.
    const themeFields = readThemeFields(parsed.body);
    if ("error" in themeFields) {
      jsonError(res, themeFields.error, 400);
      return true;
    }

    // Hash and encrypt password when a new one is set. Clear passwordEncrypted
    // when password is cleared or authMode changes away from "password".
    const nextAuthMode = parsed.body.authMode ?? existing.authMode;
    let passwordHashUpdate: string | null | undefined;
    let passwordEncryptedUpdate: string | null | undefined;
    if (parsed.body.password === null) {
      passwordHashUpdate = null;
      passwordEncryptedUpdate = null;
    } else if (parsed.body.password !== undefined) {
      passwordHashUpdate = await Bun.password.hash(parsed.body.password, "bcrypt");
      passwordEncryptedUpdate =
        nextAuthMode === "password"
          ? encryptSecret(parsed.body.password, getEncryptionKey())
          : null;
    } else if (parsed.body.authMode !== undefined && parsed.body.authMode !== "password") {
      passwordEncryptedUpdate = null;
    }

    // Snapshot first — failure must NOT block the update (mirrors workflows.ts).
    try {
      await snapshotPage(parsed.params.id, myAgentId);
    } catch {
      // intentional empty
    }

    let key: string | undefined;
    if (parsed.body.key !== undefined) {
      try {
        key = await authorizeHttpAssetKeyWrite(req, myAgentId, parsed.body.key);
      } catch (error) {
        if (error instanceof AssetKeyAuthorizationError) {
          jsonError(res, error.message, error.statusCode);
          return true;
        }
        throw error;
      }
    }

    const updated = await updatePage(parsed.params.id, {
      key,
      title: parsed.body.title,
      description: parsed.body.description ?? undefined,
      contentType: parsed.body.contentType,
      authMode: parsed.body.authMode,
      passwordHash: passwordHashUpdate,
      passwordEncrypted: passwordEncryptedUpdate,
      body: parsed.body.body,
      needsCredentials: parsed.body.needsCredentials ?? undefined,
      theme: themeFields.theme,
      themeTokens: themeFields.themeTokens,
      designVersion: parsed.body.designVersion,
    });
    if (!updated) {
      res.writeHead(404);
      res.end();
      return true;
    }
    updatePageRoute.respond(res, 200, {
      id: updated.id,
      key: updated.key,
      version: await getPageEditCounter(updated.id),
      ...(themeFields.ignored.length > 0 ? { ignoredTokens: themeFields.ignored } : {}),
      designVersion: updated.designVersion,
    });
    return true;
  }

  // DELETE /api/pages/:id — page_versions cascade via FK ON DELETE CASCADE.
  if (deletePageRoute.match(req.method, pathSegments)) {
    const parsed = await deletePageRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const existing = await getPage(parsed.params.id);
    if (!existing) {
      res.writeHead(404);
      res.end();
      return true;
    }
    if (myAgentId && existing.agentId !== myAgentId) {
      jsonError(res, "Page belongs to another agent", 403);
      return true;
    }
    const ok = await deletePage(parsed.params.id);
    if (!ok) {
      res.writeHead(404);
      res.end();
      return true;
    }
    res.writeHead(204);
    res.end();
    return true;
  }

  // POST /api/pages/:id/feedback — overlay comments → one task for the lead.
  if (pageFeedbackRoute.match(req.method, pathSegments)) {
    if (enforceContentLengthCap(req, res, MAX_PAGE_FEEDBACK_BYTES) === BODY_TOO_LARGE) return true;
    const parsed = await pageFeedbackRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const page = await getPage(parsed.params.id);
    if (!page) {
      jsonError(res, "Page not found", 404);
      return true;
    }
    // Only the page proxy sets X-Page-Id. A session for page A must not file
    // feedback as page B.
    const proxiedPageId = req.headers["x-page-id"];
    if (typeof proxiedPageId === "string" && proxiedPageId !== page.id) {
      jsonError(res, "Page session is scoped to a different page", 403);
      return true;
    }

    const contextKey = feedbackContextKey(page, parsed.body.contextKey);
    if (!contextKey) {
      jsonError(res, "contextKey must be task:ui:page:<this page's id or slug>:<uuid>", 400);
      return true;
    }

    const note = parsed.body.note;
    const taskPrompt = await resolveTemplate("task.page.feedback", {
      page_id: page.id,
      page_title: page.title,
      page_slug: page.slug,
      page_agent_id: page.agentId,
      page_url: defuseFeedbackTags(parsed.body.pageUrl || `${getApiBaseUrl()}/p/${page.id}`),
      note_section: note ? `\nOverall note from the viewer:\n${defuseFeedbackTags(note)}\n` : "",
      comments: defuseFeedbackTags(formatFeedbackComments(parsed.body.comments)),
    });
    const lead = await getLeadAgent();
    const requestedByUserId = await resolveTaskRequester(
      req,
      myAgentId,
      parsed.body.requestedByUserId,
    );
    const task = await createTaskWithSiblingAwareness(
      taskPrompt.text,
      {
        // A `ui` root task with a page context key is what the dashboard's
        // contextual session panel lists, so the feedback shows up there as
        // a session about this page.
        source: "ui",
        contextKey,
        agentId: lead?.id,
        routingReason: lead ? "skill" : undefined,
        routingSource: lead ? "engine_default" : undefined,
        taskType: "page-feedback",
        tags: ["page-feedback"],
        // Group the task with the page's asset namespace.
        key: page.key,
        requestedByUserId,
      },
      { origin: "rest" },
    );
    pageFeedbackRoute.respond(res, 201, {
      taskId: task.id,
      status: task.status,
      agentId: task.agentId ?? null,
      task_url: `${getAppBaseUrl()}/tasks/${task.id}`,
    });
    return true;
  }

  // CORS preflight for the launch endpoint. The SPA on localhost:5274 sends
  // an OPTIONS preflight before the credentialed POST. Match the same path
  // pattern (`api/pages/<id>/launch`) so we only respond for this one route.
  if (
    req.method === "OPTIONS" &&
    pathSegments.length === 4 &&
    pathSegments[0] === "api" &&
    pathSegments[1] === "pages" &&
    pathSegments[3] === "launch"
  ) {
    applyLaunchCors(req, res);
    res.writeHead(204);
    res.end();
    return true;
  }

  if (launchPageRoute.match(req.method, pathSegments)) {
    const parsed = await launchPageRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    // Role grants were checked at admission; this refuses guest and controller sessions.
    const principal = await resolveRequestPrincipal(req, myAgentId, {
      unauthenticatedFallback: "operator",
    });
    const decision = principal
      ? can({ principal, verb: "page.launch", resource: { kind: "none" }, source: "http" })
      : { allow: false as const, reason: "no authenticated principal" };
    if (!decision.allow) {
      applyLaunchCors(req, res);
      jsonError(res, decision.reason, 403);
      return true;
    }

    const page = await getPage(parsed.params.id);
    if (!page) {
      applyLaunchCors(req, res);
      res.writeHead(404);
      res.end();
      return true;
    }

    // Password mode bypasses the bearer-launch path entirely. Otherwise a
    // caller with API_KEY could mint a cookie for a password-protected page
    // without ever knowing the password. step-5 issues the password-mode
    // cookie from the public `/p/:id?key=...` route, where the password is
    // actually verified.
    if (page.authMode === "password") {
      applyLaunchCors(req, res);
      jsonError(res, "use POST /p/:id/unlock, ?key=, or Basic auth on /p/:id directly", 400);
      return true;
    }

    // public + authed both mint a cookie here. The signed cookie carries the
    // user identity when a user-bound bearer launched it, or when the operator
    // key names an active user in `X-Swarm-User-Id` (the dashboard's user
    // picker, trusted as favorites trust it). Other operator sessions receive
    // a guest handle, while password sessions remain anonymous.
    const auth = getRequestAuth(req);
    const user = authUser(auth) ?? (await resolveDashboardUser(req, myAgentId));
    const identity = user
      ? { uid: user.id, name: user.name }
      : isOperatorAuth(auth)
        ? { name: `guest-${randomUUID().slice(0, 8)}`, op: true as const }
        : undefined;
    const cookies = await pageSessionSetCookies(req, page.id, {
      dev: isLocalDevPageRequest(req),
      ...identity,
    });

    applyLaunchCors(req, res);
    res.setHeader("Set-Cookie", cookies);
    res.writeHead(204);
    res.end();
    return true;
  }

  return false;
}

// `snapshotPage` is re-exported so step-3's PUT route handler can call it
// before invoking `updatePage`. Mirrors how src/http/workflows.ts re-uses
// `snapshotWorkflow` from `src/workflows/version.ts`.
export { snapshotPage };

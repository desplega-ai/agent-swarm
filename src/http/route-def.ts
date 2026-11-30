import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { PermissionVerb } from "../rbac";
import { getNodeEnv } from "../utils/node-env";
import { scrubSecrets } from "../utils/secret-scrubber";
import {
  jsonError,
  matchRoute,
  parseBody,
  RequestBodyParseError,
  RequestBodyTooLargeError,
} from "./utils";

// ─── Types ───────────────────────────────────────────────────────────────────

type HttpMethod = "get" | "post" | "put" | "delete" | "patch";

interface RouteResponseDef {
  description: string;
  schema?: z.ZodType;
  headers?: z.ZodObject;
  /**
   * Reason this response intentionally carries no JSON schema — SSE stream,
   * binary download, HTML, redirect, proxied upstream body, intentionally
   * dynamic shape, etc. Mutually exclusive with `schema`. Every 2xx response
   * (except bodiless 204/205/304) must declare one of the two — enforced by
   * `bun run check:openapi-response-coverage` (CI).
   */
  unstructured?: string;
}

type ResponsesDef = Record<number, RouteResponseDef>;

/** Extracts the payload type respond() accepts for one response def. */
type ResponseData<R> = R extends { schema: infer S extends z.ZodType } ? z.input<S> : never;

/**
 * Optional `X-Runtime-Instance-ID` header shared by the lifecycle and poll
 * routes. Optional in the schema because the requirement is conditional:
 * only multi-runtime mode needs it, and legacy deployments must keep working
 * without it.
 */
export const runtimeInstanceHeader = (operation: string) =>
  z.object({
    "X-Runtime-Instance-ID": z
      .string()
      .optional()
      .describe(
        "Identifies the concrete runtime instance (worker process) making the call, " +
          `as generated at its boot. Required to ${operation} when multi-runtime mode ` +
          "(MULTI_RUNTIME_ENABLED) is on; ignored otherwise.",
      ),
  });

export interface RouteDef<
  TParams extends z.ZodType = z.ZodType,
  TQuery extends z.ZodType = z.ZodType,
  TBody extends z.ZodType = z.ZodType,
  TResponses extends ResponsesDef = ResponsesDef,
> {
  method: HttpMethod;
  path: string; // OpenAPI-style: "/api/tasks/{id}"
  pattern: readonly (string | null)[]; // matchRoute-style: ["api", "tasks", null]
  exact?: boolean; // default true
  operationId?: string;
  summary: string;
  description?: string;
  tags: string[];
  params?: TParams;
  query?: TQuery;
  /**
   * Request headers to publish as OpenAPI parameters, beyond the global
   * `Authorization`/`X-Agent-ID` security schemes. Declaration-only: handlers
   * still read headers off `req`, so adding this to a route changes the
   * generated spec and nothing else. Mark each property `.optional()` unless
   * the header is unconditionally required.
   */
  headers?: z.ZodObject;
  body?: TBody;
  /** Maximum JSON request body size in bytes. */
  maxBodyBytes?: number;
  responses: TResponses;
  auth?: {
    apiKey?: boolean; // default true
    agentId?: boolean; // requires X-Agent-ID
    /**
     * Why a user token may name an agent in X-Agent-ID here. Everywhere else
     * `handleCore` refuses that pair. The user still needs `agent.act.any`.
     */
    userNamesAgent?: string;
  };
  /**
   * Session posture: how a user caller's session access gates this route.
   * Required on every route keyed by a task, steering message or attachment,
   * on every write whose body names a task, and on every active-session write
   * (`session-route-posture.test.ts`).
   * `handleCore` enforces the path forms; `parse()` enforces `bodyTaskIds`.
   */
  session?: SessionPosture;
  /**
   * RBAC posture (DES-445). Required on every non-GET route — enforced by
   * `bun run check:rbac-coverage` (CI). Either name the `PermissionVerb` the
   * handler gates via `can()`, or document why no principal gate applies.
   * Declarative in slice 1: the handler still calls `can()` itself; the role
   * engine (increment 3) may enforce the declared verb centrally.
   */
  rbac?:
    | { permission: PermissionVerb; alsoAdmits?: readonly PermissionVerb[] }
    | { ungated: string; userTokenSelf?: true };
  /**
   * The route returns a credential that can outlive the caller: a token, a
   * connect code or an invite. A user token that expires (an app session, a
   * script run) is refused before the handler, also when RBAC is off, so a
   * time-limited session cannot give itself a longer one.
   */
  issuesCredential?: true;
}

/**
 * - `taskParam` / `steeringParam`: the path param naming a task, or a steering
 *   message whose task counts. A GET needs read access, any other method write.
 * - `activeSessionParam`: the path param naming an active-session row; its task
 *   counts the same way. A row with no task admits no user.
 * - `bodyTaskIds`: the task ids a write's body names; each needs write access.
 * - `agentWide`: why the route changes sessions across a whole agent. It
 *   refuses every user actor; agents and the operator key keep access.
 * - `none`: why the session does not gate this route.
 */
export type SessionPosture =
  | { taskParam: string }
  | { steeringParam: string }
  | { activeSessionParam: string }
  | { agentWide: string }
  | { bodyTaskIds: (body: unknown) => readonly unknown[] }
  | { none: string };

/** A `bodyTaskIds` posture reading one top-level body key. */
export function bodyTask(key: string): SessionPosture {
  return { bodyTaskIds: (body) => [(body as Record<string, unknown> | null | undefined)?.[key]] };
}

/** A `bodyTaskIds` posture reading `key` off every item of the body's `listKey` array. */
export function bodyListTask(listKey: string, key: string): SessionPosture {
  return {
    bodyTaskIds: (body) => {
      const items = (body as Record<string, unknown> | null | undefined)?.[listKey];
      return Array.isArray(items)
        ? items.map((item) => (item as Record<string, unknown> | null)?.[key])
        : [];
    },
  };
}

/** The raw `{name}` path params of `def` read off the request's segments. */
export function routePathParams(def: RouteDef, pathSegments: string[]): Record<string, string> {
  const params: Record<string, string> = {};
  const paramNames = def.path.match(/\{(\w+)\}/g)?.map((p) => p.slice(1, -1)) ?? [];
  for (let i = 0; i < def.pattern.length; i++) {
    if (def.pattern[i] === null && paramNames.length > 0) {
      params[paramNames.shift()!] = pathSegments[i] ?? "";
    }
  }
  return params;
}

interface ParsedRequest<TParams, TQuery, TBody> {
  params: TParams;
  query: TQuery;
  body: TBody;
}

interface RouteHandle<TParams, TQuery, TBody, TResponses extends ResponsesDef = ResponsesDef> {
  /** Check if this route matches the request */
  match(method: string | undefined, pathSegments: string[]): boolean;

  /** Parse + validate params, query, body. Returns null and sends 400 on validation failure. */
  parse(
    req: IncomingMessage,
    res: ServerResponse,
    pathSegments: string[],
    queryParams: URLSearchParams,
  ): Promise<ParsedRequest<TParams, TQuery, TBody> | null>;

  /**
   * Typed JSON egress: send `data` as the response body for `code`, with `data`
   * compile-time checked against the `schema` declared for that code — the
   * declared OpenAPI shape and the wire shape cannot drift silently. Only
   * callable for codes that declare a `schema`; keep `jsonError` for error
   * paths and raw `res` for bodiless/unstructured responses.
   *
   * Outside production the payload is additionally runtime-validated against
   * the schema (throws → 500 + test failure), catching mismatches the type
   * system can't see through `any`-typed DB rows. Always sends the raw `data`
   * object, never the parsed output — validation must not change the wire.
   */
  respond<C extends keyof TResponses & number>(
    res: ServerResponse,
    code: C,
    data: ResponseData<TResponses[C]>,
  ): void;

  /** The raw definition (for OpenAPI generation) */
  def: RouteDef;
}

// ─── Registry ────────────────────────────────────────────────────────────────

/** Global registry — populated at import time, read by OpenAPI generator */
export const routeRegistry: RouteDef[] = [];

/**
 * Check whether a request targets a route declared (via the `route()` factory)
 * with `auth: { apiKey: false }` — i.e. one that opts out of the API-key
 * bearer check. Handler files must use the `route()` factory for this to take
 * effect; unknown paths fail closed (auth required).
 */
export function isPublicRoute(method: string | undefined, pathSegments: string[]): boolean {
  for (const def of routeRegistry) {
    if (def.auth?.apiKey === false) {
      if (
        matchRoute(method, pathSegments, def.method.toUpperCase(), def.pattern, def.exact ?? true)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Look up the registered route definition matching this request, or `undefined`
 * if no `route()`-defined handler matches. First match wins (registry order).
 *
 * Used by the API HTTP span name to map a request to a bounded-cardinality
 * route template (e.g. `/api/tasks/{id}` instead of `/api/tasks/<uuid>`) so
 * SigNoz can group traces by endpoint. Core routes (/health, /ping, /me, etc.)
 * and the MCP transport don't go through the `route()` factory and will return
 * `undefined` here — callers should fall back to a low-cardinality default.
 */
export function findRoute(
  method: string | undefined,
  pathSegments: string[],
): RouteDef | undefined {
  for (const def of routeRegistry) {
    if (
      matchRoute(method, pathSegments, def.method.toUpperCase(), def.pattern, def.exact ?? true)
    ) {
      return def;
    }
  }
  return undefined;
}

/** OTel descriptors derived from a matched (or unmatched) inbound request. */
export interface RequestRouteDescriptor {
  /**
   * Low-cardinality OTel span name following the HTTP semantic conventions:
   * `{METHOD} {route-template}`.
   *
   * - Matched `route()` handler: `GET /api/tasks/{id}`
   * - Static core path (see `CORE_ROUTE_TEMPLATES`): `GET /health`, `POST /mcp`
   * - Otherwise unmatched (deeper MCP paths, 404s): `GET /<first-segment>`
   * - Root or empty path: bare `GET`
   */
  spanName: string;
  /**
   * Value for the `http.route` span attribute — the bounded-cardinality route
   * template (e.g. `/api/tasks/{id}`). Set when a `route()` handler matched,
   * or when the request matches a static core path in `CORE_ROUTE_TEMPLATES`
   * on a method and query-string form that handler actually accepts. Left
   * `undefined` for genuinely unmatched paths so callers omit the attribute
   * rather than fabricating a value.
   */
  httpRoute?: string;
}

/**
 * Static literal paths handled outside the `route()` factory (core.ts, mcp.ts)
 * that would otherwise fall through to the low-cardinality `{METHOD}
 * /{first-segment}` fallback below. Each of these is a single, fixed path —
 * not a template with params — so mapping it to `http.route` is not
 * fabricating a value, just naming a route that doesn't happen to go through
 * `route()`. `/health` in particular is high-volume liveness-probe traffic;
 * leaving it in the anonymous `GET` bucket makes that bucket useless to
 * aggregate on.
 *
 * `methods` mirrors the method gate `handleCore` actually applies to that
 * path — `undefined` means `handleCore` has no method check there (the
 * handler runs for any verb). A method NOT in this list is a path
 * `handleCore` 404s, so it must not carry `http.route` either — otherwise the
 * attribute lies about a request that never matched a real handler.
 *
 * `toleratesQueryString` mirrors whether `handleCore` matches the path when
 * the raw URL carries a `?`. Most of these entries compare the raw URL with
 * strict equality (`req.url === "/health"` and similarly for
 * `openapi.json`/`docs`/`internal/reload-config`/`mcp`/`mcp-user`), so
 * `GET /health?t=123` 404s in `handleCore` even though `pathSegments` still
 * resolves to `health`. `/me` and `/cancelled-tasks` explicitly accept the
 * `?`-suffixed form (`req.url === "/me" || req.url?.startsWith("/me?")`), so
 * those two tolerate a query string. Default is `false` (no tolerance) —
 * verified against every comparison in `src/http/core.ts`, `src/http/mcp.ts`,
 * and `src/http/mcp-user.ts`.
 *
 * `toleratesTrailingSlash` mirrors the same strict-equality problem for a
 * trailing `/`: `getPathSegments("/health/")` returns `["health"]` (trailing
 * empty segment is filtered), so without this gate a `GET /health/` request —
 * which `handleCore` 404s on `req.url === "/health"` strict equality — would
 * still get `http.route: "/health"` fabricated onto its span. `docs` is the
 * one intentional exception: `handleCore` explicitly accepts
 * `req.url === "/docs" || req.url === "/docs/"`. Default is `false`.
 *
 * Keyed by the joined path segments (no leading slash, no query string) so a
 * deeper unmatched path under the same first segment — e.g.
 * `/mcp/<session>/messages` — does NOT match and correctly falls through to
 * the bounded first-segment fallback instead of fabricating a template.
 */
const CORE_ROUTE_TEMPLATES: Record<
  string,
  {
    path: string;
    methods?: string[];
    toleratesQueryString?: boolean;
    toleratesTrailingSlash?: boolean;
  }
> = {
  health: { path: "/health" },
  "openapi.json": { path: "/openapi.json" },
  docs: { path: "/docs", toleratesTrailingSlash: true },
  me: { path: "/me", methods: ["GET"], toleratesQueryString: true },
  "cancelled-tasks": {
    path: "/cancelled-tasks",
    methods: ["GET"],
    toleratesQueryString: true,
  },
  "internal/reload-config": { path: "/internal/reload-config", methods: ["POST"] },
  mcp: { path: "/mcp", methods: ["GET", "POST", "DELETE"] },
  "mcp-user": { path: "/mcp-user", methods: ["GET", "POST", "DELETE"] },
};

/**
 * Describe an inbound HTTP request for OTel: a low-cardinality span name plus
 * the `http.route` attribute value (per the HTTP server semantic conventions).
 *
 * Never embeds raw path params or query strings — the goal is one span name and
 * one `http.route` value per endpoint so SigNoz can group/filter/aggregate by
 * them. The raw path is still preserved on the `url.path` attribute.
 *
 * `hasQueryString` reflects whether the raw request URL carried a `?`. A
 * core-route entry without `toleratesQueryString` is a path `handleCore`
 * 404s once a query string is present (see `CORE_ROUTE_TEMPLATES`), so that
 * combination must not carry `http.route` either — same "omitted, never
 * fabricated" contract as the method-mismatch case above it.
 *
 * `hasTrailingSlash` reflects whether the raw request path (query string
 * excluded) ended in `/` for a path with more than one character — i.e. `/`
 * itself is not "trailing slash". A core-route entry without
 * `toleratesTrailingSlash` is a path `handleCore` 404s once a trailing slash
 * is present, so that combination must not carry `http.route` either.
 */
export function describeRequestRoute(
  method: string | undefined,
  pathSegments: string[],
  hasQueryString = false,
  hasTrailingSlash = false,
): RequestRouteDescriptor {
  const m = (method ?? "").toUpperCase() || "UNKNOWN";
  const matched = findRoute(method, pathSegments);
  if (matched) return { spanName: `${m} ${matched.path}`, httpRoute: matched.path };
  const coreTemplate = CORE_ROUTE_TEMPLATES[pathSegments.join("/")];
  if (
    coreTemplate &&
    (!coreTemplate.methods || coreTemplate.methods.includes(m)) &&
    (!hasQueryString || coreTemplate.toleratesQueryString) &&
    (!hasTrailingSlash || coreTemplate.toleratesTrailingSlash)
  ) {
    return { spanName: `${m} ${coreTemplate.path}`, httpRoute: coreTemplate.path };
  }
  const first = pathSegments[0];
  return { spanName: first ? `${m} /${first}` : m };
}

// ─── Factory ─────────────────────────────────────────────────────────────────

/**
 * Runtime response validation gate for `respond()`. Only `bun test`
 * (NODE_ENV=test) fails hard on a violation: one bad row must never take an
 * endpoint down outside tests (2026-08-18 incident — a single priority='high'
 * row 500'd every task listing). When the gate is on outside tests
 * (NODE_ENV=development, or VALIDATE_HTTP_RESPONSES=true), `respond()` logs
 * the violation and sends the response anyway. NODE_ENV is read at runtime
 * (`getNodeEnv`), so the compiled binary with NODE_ENV unset leaves the gate
 * off unless VALIDATE_HTTP_RESPONSES=true.
 */
const VALIDATE_RESPONSES =
  getNodeEnv() === "test" ||
  getNodeEnv() === "development" ||
  process.env.VALIDATE_HTTP_RESPONSES === "true";

export function route<
  TParams extends z.ZodType = z.ZodUndefined,
  TQuery extends z.ZodType = z.ZodUndefined,
  TBody extends z.ZodType = z.ZodUndefined,
  TResponses extends ResponsesDef = ResponsesDef,
>(
  def: RouteDef<TParams, TQuery, TBody, TResponses>,
): RouteHandle<z.infer<TParams>, z.infer<TQuery>, z.infer<TBody>, TResponses> {
  routeRegistry.push(def as RouteDef);

  return {
    def: def as RouteDef,

    respond(res, code, data) {
      if (VALIDATE_RESPONSES) {
        const schema = (def.responses as ResponsesDef)[code]?.schema;
        if (schema) {
          const result = schema.safeParse(data);
          if (!result.success) {
            const detail =
              `Response schema violation: ${def.method.toUpperCase()} ${def.path} ${code} — ` +
              result.error.issues
                .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
                .join("; ");
            if (getNodeEnv() === "test") {
              throw new Error(detail);
            }
            console.error(`[route-def] ${scrubSecrets(detail)}`);
          }
        }
      }
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    },

    match(method, pathSegments) {
      return matchRoute(
        method,
        pathSegments,
        def.method.toUpperCase(),
        def.pattern,
        def.exact ?? true,
      );
    },

    async parse(req, res, pathSegments, queryParams) {
      try {
        const rawBody = def.body ? await parseBody(req, def.maxBodyBytes) : undefined;
        // Session access first, so a malformed body cannot tell a reader
        // anything about a session they cannot write in.
        if (def.session && "bodyTaskIds" in def.session) {
          // Lazy: session-access reaches the DB layer, which imports route files.
          const { bodySessionDenial } = await import("./session-access");
          const denial = await bodySessionDenial(req, def.session.bodyTaskIds(rawBody));
          if (denial) {
            jsonError(res, denial, 403);
            return null;
          }
        }

        // Parse + validate each part
        const params = def.params
          ? def.params.parse(routePathParams(def, pathSegments))
          : undefined;
        const query = def.query ? def.query.parse(Object.fromEntries(queryParams)) : undefined;
        const body = def.body ? def.body.parse(rawBody) : undefined;

        return { params, query, body } as ParsedRequest<
          z.infer<TParams>,
          z.infer<TQuery>,
          z.infer<TBody>
        >;
      } catch (err) {
        if (err instanceof z.ZodError) {
          jsonError(
            res,
            `Validation error: ${err.issues.map((e) => `${e.path.join(".")}: ${e.message}`).join(", ")}`,
            400,
          );
          return null;
        }
        if (err instanceof RequestBodyTooLargeError) {
          jsonError(res, err.message, 413);
          return null;
        }
        if (err instanceof RequestBodyParseError) {
          jsonError(res, err.message, 400);
          return null;
        }
        throw err;
      }
    },
  };
}

import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { acquireOAuthRefreshLock, releaseOAuthRefreshLock } from "../be/db-queries/oauth";
import { MAX_CODEX_OAUTH_SLOT } from "../providers/codex-oauth/storage";
import { MAX_GROK_OAUTH_SLOT } from "../providers/grok-oauth/storage";
import { route } from "./route-def";
import { jsonError } from "./utils";

/**
 * HTTP surface for the cross-process OAuth refresh-token lock
 * (`oauth_refresh_locks`, migration 077). The tracker-OAuth path
 * (`src/oauth/ensure-token.ts`) reaches this table directly since it already
 * runs on the API/DB-owner side. Worker-side code (e.g. the Codex pool
 * refresh in `src/providers/codex-oauth/storage.ts`) can't import `be/db`,
 * so it serializes its refreshes through these endpoints instead.
 *
 * Worker-side callers are the Codex pool (`codex_oauth_<slot>`) and the Grok
 * pool (`grok:<slot>`), so these routes accept only those keys. Every other
 * key in the table (the server's `authz:<authorizationId>` refresh locks)
 * stays server-owned: a worker must not be able to hold it.
 */

const MAX_LOCK_TTL_MS = 5 * 60 * 1000;
// The regex spells out 0..100 so the OpenAPI pattern matches the runtime check.
// The refine below keeps the slot maxima the authority if they ever shrink;
// if one grows past 100, widen this regex too.
const LOCK_KEY_PATTERN = /^(codex_oauth_|grok:)(0|[1-9]\d?|100)$/;

const LockKeySchema = z.object({
  key: z
    .string()
    .regex(LOCK_KEY_PATTERN)
    .refine(
      (key) =>
        Number(key.replace(/^(codex_oauth_|grok:)/, "")) <=
        (key.startsWith("grok:") ? MAX_GROK_OAUTH_SLOT : MAX_CODEX_OAUTH_SLOT),
      "slot out of range",
    ),
});

const acquireBodySchema = z.object({
  ttlMs: z.number().int().positive().max(MAX_LOCK_TTL_MS),
});

const releaseBodySchema = z.object({
  owner: z.string().min(1),
});

const acquireLockRoute = route({
  method: "post",
  path: "/api/oauth/refresh-locks/{key}",
  pattern: ["api", "oauth", "refresh-locks", null],
  summary: "Acquire a cross-process OAuth refresh lock",
  tags: ["OAuth"],
  params: LockKeySchema,
  body: acquireBodySchema,
  responses: {
    200: {
      description: "Lock acquired; returns the owner token",
      schema: z.object({ owner: z.string() }),
    },
    409: { description: "Lock is currently held by another caller" },
    400: { description: "Validation error" },
  },
  rbac: {
    ungated:
      "internal OAuth refresh coordination between API processes and workers; no user flow calls it",
  },
});

const releaseLockRoute = route({
  method: "delete",
  path: "/api/oauth/refresh-locks/{key}",
  pattern: ["api", "oauth", "refresh-locks", null],
  summary: "Release a cross-process OAuth refresh lock if still held by the given owner",
  tags: ["OAuth"],
  params: LockKeySchema,
  body: releaseBodySchema,
  responses: {
    204: { description: "Released (a mismatched/expired owner is a no-op, also 204)" },
    400: { description: "Validation error" },
  },
  rbac: {
    ungated:
      "internal OAuth refresh coordination between API processes and workers; no user flow calls it",
  },
});

export async function handleOAuthLocks(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
): Promise<boolean> {
  if (acquireLockRoute.match(req.method, pathSegments)) {
    const parsed = await acquireLockRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const owner = await acquireOAuthRefreshLock(parsed.params.key, parsed.body.ttlMs);
    if (!owner) {
      jsonError(res, "lock is held by another caller", 409);
      return true;
    }
    acquireLockRoute.respond(res, 200, { owner });
    return true;
  }

  if (releaseLockRoute.match(req.method, pathSegments)) {
    const parsed = await releaseLockRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    await releaseOAuthRefreshLock(parsed.params.key, parsed.body.owner);
    res.writeHead(204);
    res.end();
    return true;
  }

  return false;
}

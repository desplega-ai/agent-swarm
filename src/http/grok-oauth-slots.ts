/**
 * Worker write path for a Grok OAuth pool slot's refreshed `auth.json`.
 *
 * The Grok CLI may rewrite (and rotate tokens in) `auth.json` during a
 * session. The adapter persists the changed payload back to the slot it came
 * from, under the slot's `grok:<slot>` refresh lock. Workers call this with
 * their own agent key, and `PUT /api/config` gates agent principals to the
 * lead, so this route lets a registered agent write exactly one key,
 * `grok_oauth_<slot>`, and only while it holds that slot's refresh lock.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { upsertSwarmConfig } from "../be/db";
import { isOAuthRefreshLockHeld } from "../be/db-queries/oauth";
import { getStorage } from "../be/storage";
import {
  grokOAuthKeyForSlot,
  grokRefreshLockKey,
  MAX_GROK_OAUTH_SLOT,
} from "../providers/grok-oauth/storage";
import { getRequestAuth } from "../utils/request-auth-context";
import { registerVolatileSecret } from "../utils/secret-scrubber";
import { runConfigWriteSideEffects } from "./config";
import { requestPrincipal } from "./request-principal";
import { route } from "./route-def";
import { jsonError } from "./utils";

const SLOT_WRITE_POSTURE =
  "registered agents and the operator key may write only grok_oauth_<slot>, and only while holding that slot's refresh lock; the handler enforces both";

const slotParams = z.object({
  slot: z.coerce.number().int().min(0).max(MAX_GROK_OAUTH_SLOT),
});

const lockOwner = z
  .string()
  .min(1)
  .describe("Owner token returned by POST /api/oauth/refresh-locks/grok:<slot>");

const slotResultSchema = z.object({ slot: z.number(), key: z.string() });

const storeSlotRoute = route({
  method: "put",
  path: "/api/grok-oauth/slots/{slot}/credentials",
  pattern: ["api", "grok-oauth", "slots", null, "credentials"],
  summary: "Persist refreshed Grok OAuth credentials for a pool slot",
  description:
    "Writes the global secret grok_oauth_<slot>. The caller must hold the slot's refresh lock (lockOwner). Open to registered agents so a worker can persist the auth.json it just refreshed; no other config key is writable here.",
  tags: ["Grok OAuth"],
  params: slotParams,
  body: z.object({
    lockOwner,
    auth: z.record(z.string(), z.unknown()),
  }),
  responses: {
    200: { description: "Credentials stored", schema: slotResultSchema },
    403: { description: "Caller is not the operator or a registered agent" },
    409: { description: "Caller does not hold the slot's refresh lock" },
  },
  rbac: { ungated: SLOT_WRITE_POSTURE },
});

/** The operator key, or a registered agent on its own runtime or agent token. */
async function ensureSlotWriter(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const auth = getRequestAuth(req);
  const refuse = () => {
    jsonError(res, "Storing Grok OAuth credentials requires a registered agent", 403);
    return false;
  };
  if (auth?.page) return refuse();
  if (auth?.kind === "agent" && auth.tokenKind === "task") return refuse();
  const rawAgentId = req.headers["x-agent-id"];
  const principal = await requestPrincipal(
    req,
    Array.isArray(rawAgentId) ? rawAgentId[0] : rawAgentId,
    { requireRegisteredAgent: true },
  );
  if (principal?.kind === "operator") return true;
  if (principal?.kind === "agent" && principal.agentId) return true;
  return refuse();
}

const LOCK_NOT_HELD =
  "The refresh lock for this slot is not held by lockOwner (expired or taken by another caller)";

export async function handleGrokOAuthSlots(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
): Promise<boolean> {
  if (!storeSlotRoute.match(req.method, pathSegments)) return false;
  const parsed = await storeSlotRoute.parse(req, res, pathSegments, queryParams);
  if (!parsed) return true;
  if (!(await ensureSlotWriter(req, res))) return true;
  const { slot } = parsed.params;
  const key = grokOAuthKeyForSlot(slot);
  const { auth } = parsed.body;
  for (const value of Object.values(auth)) {
    if (typeof value === "string" && value.length >= 8) {
      registerVolatileSecret(value, `config:${key}`);
    }
  }
  const value = JSON.stringify(auth);
  // Check the lock and write in one transaction, so the lock cannot change
  // hands between the check and the write.
  const stored = await getStorage().transaction(async () => {
    if (!(await isOAuthRefreshLockHeld(grokRefreshLockKey(slot), parsed.body.lockOwner))) {
      return false;
    }
    await upsertSwarmConfig({
      scope: "global",
      key,
      value,
      isSecret: true,
      description: `Grok SuperGrok OAuth credentials slot ${slot} (refreshed by a worker)`,
    });
    return true;
  });
  if (!stored) {
    jsonError(res, LOCK_NOT_HELD, 409);
    return true;
  }
  await runConfigWriteSideEffects("global", key, value);
  storeSlotRoute.respond(res, 200, { slot, key });
  return true;
}

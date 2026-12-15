/**
 * Worker write path and operator atomic slot allocation for Grok OAuth pool slots.
 *
 * - `PUT /api/grok-oauth/slots/{slot}/credentials`: lets a registered agent persist
 *   a refreshed `auth.json` for `grok_oauth_<slot>` while holding its `grok:<slot>`
 *   refresh lock, verifying the original row version/payload atomically inside the
 *   transaction so a stale refresh never overwrites a concurrent replacement or
 *   resurrects a deleted slot.
 * - `POST /api/grok-oauth/slots`: lets the operator atomically allocate the next
 *   free slot (`0..MAX_GROK_OAUTH_SLOT`) and store a fresh login in one transaction.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { getSwarmConfigs, upsertSwarmConfig } from "../be/db";
import { isOAuthRefreshLockHeld } from "../be/db-queries/oauth";
import { getStorage } from "../be/storage";
import {
  grokAuthJsonChanged,
  grokAuthTokenMaterial,
  parseGrokAuthJson,
} from "../providers/grok-oauth/auth-json";
import {
  GROK_OAUTH_KEY_LEGACY,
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

const SLOT_ALLOCATE_POSTURE =
  "only the operator key may atomically allocate and store a new global grok_oauth_<slot> credential";

const slotParams = z.object({
  slot: z.coerce.number().int().min(0).max(MAX_GROK_OAUTH_SLOT),
});

const lockOwner = z
  .string()
  .min(1)
  .describe("Owner token returned by POST /api/oauth/refresh-locks/grok:<slot>");

const slotResultSchema = z.object({
  slot: z.number(),
  key: z.string(),
  lastUpdatedAt: z.string().optional(),
});

const storeSlotRoute = route({
  method: "put",
  path: "/api/grok-oauth/slots/{slot}/credentials",
  pattern: ["api", "grok-oauth", "slots", null, "credentials"],
  summary: "Persist refreshed Grok OAuth credentials for a pool slot",
  description:
    "Writes the global secret grok_oauth_<slot>. The caller must hold the slot's refresh lock (lockOwner) and match the stored slot version when expectedUpdatedAt or expectedAuth is supplied. Open to registered agents so a worker can persist the auth.json it just refreshed; no other config key is writable here.",
  tags: ["Grok OAuth"],
  params: slotParams,
  body: z.object({
    lockOwner,
    auth: z.record(z.string(), z.unknown()),
    expectedUpdatedAt: z
      .string()
      .min(1)
      .optional()
      .describe("Expected lastUpdatedAt of the global slot row read before refresh"),
    expectedAuth: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Expected initial auth.json payload read before refresh"),
  }),
  responses: {
    200: { description: "Credentials stored", schema: slotResultSchema },
    403: { description: "Caller is not the operator or a registered agent" },
    409: {
      description:
        "Caller does not hold the slot's refresh lock, or the slot was replaced or deleted concurrently",
    },
  },
  rbac: { ungated: SLOT_WRITE_POSTURE },
});

const allocateSlotRoute = route({
  method: "post",
  path: "/api/grok-oauth/slots",
  pattern: ["api", "grok-oauth", "slots"],
  summary: "Atomically allocate the next free Grok OAuth slot and store credentials",
  description:
    "Selects the lowest free global grok_oauth_<slot> (0..100) and stores the provided auth.json inside a single storage transaction so concurrent grok-login invocations never overwrite each other.",
  tags: ["Grok OAuth"],
  body: z.object({
    auth: z.record(z.string(), z.unknown()),
  }),
  responses: {
    200: { description: "Slot allocated and credentials stored", schema: slotResultSchema },
    403: { description: "Caller is not authorized to allocate global Grok OAuth slots" },
    409: { description: "All Grok OAuth credential slots (0-100) are already in use" },
  },
  rbac: { ungated: SLOT_ALLOCATE_POSTURE },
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

async function ensureSlotAllocator(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const auth = getRequestAuth(req);
  const refuse = () => {
    jsonError(res, "Allocating Grok OAuth slots requires the operator key", 403);
    return false;
  };
  if (auth?.page) return refuse();
  const rawAgentId = req.headers["x-agent-id"];
  const principal = await requestPrincipal(
    req,
    Array.isArray(rawAgentId) ? rawAgentId[0] : rawAgentId,
    { requireRegisteredAgent: true },
  );
  if (principal?.kind === "operator") return true;
  return refuse();
}

function registerAuthTokens(auth: Record<string, unknown>, key: string): void {
  for (const token of grokAuthTokenMaterial(auth)) {
    registerVolatileSecret(token, `config:${key}`);
  }
  for (const value of Object.values(auth)) {
    if (typeof value === "string" && value.length >= 8) {
      registerVolatileSecret(value, `config:${key}`);
    }
  }
}

const LOCK_NOT_HELD =
  "The refresh lock for this slot is not held by lockOwner (expired or taken by another caller)";
const SLOT_DELETED = "The slot was deleted before the refreshed credentials could be stored";
const SLOT_VERSION_MISMATCH =
  "The slot credentials changed concurrently before this refresh could be stored";

export async function handleGrokOAuthSlots(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
): Promise<boolean> {
  if (allocateSlotRoute.match(req.method, pathSegments)) {
    const parsed = await allocateSlotRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureSlotAllocator(req, res))) return true;
    const { auth } = parsed.body;
    const value = JSON.stringify(auth);

    const allocated = await getStorage().transaction(async () => {
      const globals = await getSwarmConfigs({ scope: "global" });
      const occupied = new Set<number>();
      for (const row of globals) {
        if (row.key === GROK_OAUTH_KEY_LEGACY) {
          occupied.add(0);
          continue;
        }
        const match = /^grok_oauth_(\d+)$/.exec(row.key);
        if (match) occupied.add(Number(match[1]));
      }
      let next = 0;
      while (occupied.has(next) && next <= MAX_GROK_OAUTH_SLOT) next++;
      if (next > MAX_GROK_OAUTH_SLOT) return null;
      const key = grokOAuthKeyForSlot(next);
      registerAuthTokens(auth, key);
      const saved = await upsertSwarmConfig({
        scope: "global",
        key,
        value,
        isSecret: true,
        description: `Grok SuperGrok OAuth credentials slot ${next} (stored by grok-login)`,
      });
      return { slot: next, key, lastUpdatedAt: saved.lastUpdatedAt };
    });

    if (!allocated) {
      jsonError(res, `All credential slots (0-${MAX_GROK_OAUTH_SLOT}) are already in use`, 409);
      return true;
    }
    await runConfigWriteSideEffects("global", allocated.key, value);
    allocateSlotRoute.respond(res, 200, allocated);
    return true;
  }

  if (!storeSlotRoute.match(req.method, pathSegments)) return false;
  const parsed = await storeSlotRoute.parse(req, res, pathSegments, queryParams);
  if (!parsed) return true;
  if (!(await ensureSlotWriter(req, res))) return true;
  const { slot } = parsed.params;
  const key = grokOAuthKeyForSlot(slot);
  const { auth, expectedUpdatedAt, expectedAuth } = parsed.body;
  registerAuthTokens(auth, key);
  const value = JSON.stringify(auth);

  // Check the lock, verify the stored row version/payload (preventing stale
  // refresh overwrites or resurrection of deleted slots), and write in one
  // atomic transaction.
  const outcome = await getStorage().transaction(async () => {
    if (!(await isOAuthRefreshLockHeld(grokRefreshLockKey(slot), parsed.body.lockOwner))) {
      return { ok: false as const, error: LOCK_NOT_HELD };
    }
    const existingRows = await getSwarmConfigs({ scope: "global", key });
    let existing = existingRows[0];
    if (!existing && slot === 0) {
      const legacyRows = await getSwarmConfigs({ scope: "global", key: GROK_OAUTH_KEY_LEGACY });
      existing = legacyRows[0];
    }
    if (expectedUpdatedAt !== undefined || expectedAuth !== undefined) {
      if (!existing) {
        return { ok: false as const, error: SLOT_DELETED };
      }
      if (expectedUpdatedAt !== undefined && existing.lastUpdatedAt !== expectedUpdatedAt) {
        return { ok: false as const, error: SLOT_VERSION_MISMATCH };
      }
      if (expectedAuth !== undefined) {
        const currentParsed = parseGrokAuthJson(existing.value);
        if (!currentParsed || grokAuthJsonChanged(currentParsed, expectedAuth)) {
          return { ok: false as const, error: SLOT_VERSION_MISMATCH };
        }
      }
    }
    const saved = await upsertSwarmConfig({
      scope: "global",
      key,
      value,
      isSecret: true,
      description: `Grok SuperGrok OAuth credentials slot ${slot} (refreshed by a worker)`,
    });
    return { ok: true as const, lastUpdatedAt: saved.lastUpdatedAt };
  });

  if (!outcome.ok) {
    jsonError(res, outcome.error, 409);
    return true;
  }
  await runConfigWriteSideEffects("global", key, value);
  storeSlotRoute.respond(res, 200, { slot, key, lastUpdatedAt: outcome.lastUpdatedAt });
  return true;
}

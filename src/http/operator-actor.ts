/**
 * Operator-auth middleware producing the `op:<sha256(rawKey)[:16]>` fingerprint
 * (Q16) that is embedded as `actor` in `user_identity_events` rows.
 *
 * The bearer-key check already gates every `route({ auth: { apiKey: true } })`
 * route via `src/http/core.ts::handleCore` — so by the time we reach the route
 * handler we know the caller's `Authorization: Bearer <key>` matches the
 * configured swarm key. This helper just re-reads that key, hashes it with
 * `fingerprintApiKey`, and packages it as an `IdentityActor` for the identity
 * mutation helpers in `src/be/users.ts`.
 *
 * MUST read the swarm key via `getApiKey()` from `src/utils/api-key.ts` —
 * direct `process.env.{API_KEY,AGENT_SWARM_API_KEY}` reads are rejected by
 * `scripts/check-api-key-boundary.sh` (CI).
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { fingerprintApiKey, type IdentityActor } from "../be/users";
import { getApiKey } from "../utils/api-key";
import { getRequestAuth } from "../utils/request-auth-context";
import { verifyTokenEquality } from "../workflows/triggers";
import { authUserId, isOperatorAuth, rejectGuest } from "./request-principal";
import { jsonError } from "./utils";

/**
 * Extract the raw bearer key from the request. Returns null if the header is
 * missing or malformed.
 */
function extractBearer(req: IncomingMessage): string | null {
  const raw = req.headers.authorization;
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (!header || !header.startsWith("Bearer ")) return null;
  return header.slice(7);
}

/**
 * Resolve the calling operator's `IdentityActor`. An authenticated agent token
 * gets a 403: its credential is valid but may not act as the operator. Assumes
 * `handleCore` already 401'd unauthenticated requests; on the off chance the
 * header is missing here (e.g. a route mistakenly opted out of api-key gating),
 * we respond with 401 and return null so the caller can short-circuit.
 *
 * Returns null after writing a 401 or 403 response. The caller MUST stop processing
 * the request when this returns null.
 */
export function getOperatorActor(req: IncomingMessage, res: ServerResponse): IdentityActor | null {
  if (rejectGuest(req, res)) return null;
  const auth = getRequestAuth(req);
  const userId = authUserId(auth);
  if (userId) {
    const tokenId = auth?.kind === "user" ? auth.tokenId : undefined;
    return tokenId ? { kind: "user", id: userId, tokenId } : { kind: "user", id: userId };
  }
  if (isOperatorAuth(auth)) {
    return { kind: "operator", id: auth.fingerprint };
  }
  if (auth?.kind === "agent") {
    jsonError(res, "Forbidden: agent tokens cannot do this; use the operator key or a user", 403);
    return null;
  }

  const rawKey = extractBearer(req);
  const swarmKey = getApiKey();

  // With no swarm key configured there is no operator credential to match.
  if (!swarmKey || !rawKey || !verifyTokenEquality(swarmKey, rawKey)) {
    jsonError(res, "Unauthorized", 401);
    return null;
  }

  return { kind: "operator", id: fingerprintApiKey(rawKey) };
}

/**
 * SPIKE (auth-server): accept access tokens from the swarm's own auth server.
 *
 * The auth server (apps/auth, a separate container) authenticates people. This
 * API stays the owner of People, roles and status. A token maps to a `users`
 * row by a linked `oidc` identity, or on first sight by its verified email:
 *
 *   - an `invited` row with that email is activated and linked (the invite);
 *   - an `active` row with that email is linked (existing install migration);
 *   - no row: refused. Nobody joins a swarm by having an account elsewhere.
 *     Only SWARM_OPERATOR_EMAIL may create its own row, as admin, on first boot.
 *
 * API keys, `aswt_` and `aseph_` tokens are untouched: agents keep working.
 *
 *   SWARM_OIDC_ISSUER      issuer URL (enables the feature)
 *   SWARM_OIDC_AUDIENCE    this API's resource identifier (the `aud` claim)
 *   SWARM_OIDC_CLIENT_ID   client id of the dashboard (default swarm-ui)
 *   SWARM_OIDC_JWKS_URL    optional, issuer key set by its in-compose hostname
 *   SWARM_AUTH_INTERNAL_URL / SWARM_AUTH_SERVICE_SECRET   invite service call
 *   SWARM_OPERATOR_EMAIL   the operator's email (first admin)
 */
import { createRemoteJWKSet, jwtVerify } from "jose";
import { ensureUserAgentFsAccount } from "../be/agent-fs-user-keys";
import { createUser } from "../be/db";
import { setUserRoles } from "../be/rbac-roles";
import { getStorage } from "../be/storage";
import {
  findUserByEmail,
  findUserByExternalId,
  findUserById,
  type IdentityActor,
  linkIdentity,
  recordIdentityEvent,
} from "../be/users";
import type { User } from "../types";

const OIDC_IDENTITY_KIND = "oidc";
const SYSTEM_ACTOR: IdentityActor = { kind: "system", id: "oidc-login" };

export interface SwarmOidcConfig {
  issuer: string;
  audience: string;
  clientId: string;
  jwksUrl: string;
  internalUrl: string;
  serviceSecret: string | null;
  operatorEmail: string | null;
}

const trimUrl = (value: string | undefined) => value?.trim().replace(/\/$/, "") || null;

export function getSwarmOidcConfig(
  env: Record<string, string | undefined> = process.env,
): SwarmOidcConfig | null {
  const issuer = trimUrl(env.SWARM_OIDC_ISSUER);
  const audience = trimUrl(env.SWARM_OIDC_AUDIENCE);
  if (!issuer || !audience) return null;
  const internalUrl = trimUrl(env.SWARM_AUTH_INTERNAL_URL) ?? issuer;
  return {
    issuer,
    audience,
    clientId: env.SWARM_OIDC_CLIENT_ID?.trim() || "swarm-ui",
    // shortcut: fixed better-auth path, upgrade to reading jwks_uri from discovery.
    jwksUrl: trimUrl(env.SWARM_OIDC_JWKS_URL) ?? `${internalUrl}/api/auth/jwks`,
    internalUrl,
    serviceSecret: env.SWARM_AUTH_SERVICE_SECRET?.trim() || null,
    operatorEmail: env.SWARM_OPERATOR_EMAIL?.trim().toLowerCase() || null,
  };
}

/** Swarm tokens carry a prefix (`aswt_`, `aseph_`); a JWS has exactly two dots. */
export function looksLikeJwt(bearer: string): boolean {
  return !bearer.startsWith("as") && bearer.split(".").length === 3;
}

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

type VerifiedIdentity = { externalId: string; email: string; name: string | null };

async function verify(config: SwarmOidcConfig, bearer: string): Promise<VerifiedIdentity | null> {
  let jwks = keySets.get(config.jwksUrl);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(config.jwksUrl));
    keySets.set(config.jwksUrl, jwks);
  }
  try {
    const { payload } = await jwtVerify(bearer, jwks, {
      issuer: config.issuer,
      audience: config.audience,
      typ: "at+jwt", // access tokens only (RFC 9068): an ID token is refused
    });
    const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
    if (!payload.sub || !email || payload.email_verified !== true) return null;
    return {
      externalId: `${payload.iss}#${payload.sub}`,
      email,
      name: typeof payload.name === "string" ? payload.name : null,
    };
  } catch {
    return null;
  }
}

async function linkFirstLogin(
  identity: VerifiedIdentity,
  config: SwarmOidcConfig,
): Promise<User | null> {
  const byEmail = await findUserByEmail(identity.email);
  let userId: string;
  if (byEmail) {
    if (byEmail.status === "suspended" || byEmail.mergedIntoUserId) return null;
    userId = byEmail.id;
    if (byEmail.status === "invited") {
      const activated = await getStorage().repos.users.activateInvitedUser(
        userId,
        new Date().toISOString(),
      );
      if (activated === 0) return null;
      await recordIdentityEvent(
        userId,
        "status_changed",
        SYSTEM_ACTOR,
        { status: "invited" },
        { status: "active", source: "oidc_login" },
      );
    }
  } else if (config.operatorEmail && identity.email === config.operatorEmail) {
    const created = await createUser({
      name: identity.name ?? identity.email.split("@")[0] ?? identity.email,
      email: identity.email,
      status: "active",
    });
    userId = created.id;
    await setUserRoles(userId, ["admin"], null);
  } else {
    return null; // an account on the auth server is not an invite to this swarm
  }
  await linkIdentity(userId, OIDC_IDENTITY_KIND, identity.externalId, SYSTEM_ACTOR);
  // Same follow-up the invite exchange does: give the person their agent-fs seat.
  void ensureUserAgentFsAccount(userId).catch((err) =>
    console.warn("[oidc] agent-fs account sync failed:", err instanceof Error ? err.message : err),
  );
  return findUserById(userId);
}

/** Resolve a bearer that is an auth-server access token to its swarm user. */
export async function resolveOidcBearer(bearer: string): Promise<User | null> {
  const config = getSwarmOidcConfig();
  if (!config || !looksLikeJwt(bearer)) return null;
  const identity = await verify(config, bearer);
  if (!identity) return null;
  return (
    (await findUserByExternalId(OIDC_IDENTITY_KIND, identity.externalId)) ??
    (await linkFirstLogin(identity, config))
  );
}

/**
 * Ask the auth server for an invite link bound to one email. The auth server
 * creates the account only for that email; this API maps it to the invited row.
 */
export async function createAuthServerInvite(input: {
  email: string;
  name?: string;
  returnTo: string;
}): Promise<{ url: string; expiresAt: string } | null> {
  const config = getSwarmOidcConfig();
  if (!config?.serviceSecret) return null;
  const res = await fetch(`${config.internalUrl}/internal/invites`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${config.serviceSecret}`,
    },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(`auth server refused the invite (${res.status})`);
  const body = (await res.json()) as { url: string; expiresAt: string };
  // The browser needs the public issuer URL, not the in-compose hostname.
  return { ...body, url: body.url.replace(config.internalUrl, config.issuer) };
}

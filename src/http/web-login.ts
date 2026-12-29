import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { assertMayActOnOperatorGrantedTarget, getUserGrant } from "../be/rbac-roles";
import { getStorage } from "../be/storage";
import { isLiveUserToken, recordIdentityEvent, revokeToken } from "../be/users";
import {
  bootstrapWebAdmin,
  hashWebPassword,
  mintWebSession,
  revokeWebSessions,
  verifyBootstrapToken,
  verifyWebPassword,
  webBootstrapConfigured,
  webLoginOrigin,
} from "../be/web-login";
import { getRequestAuth } from "../utils/request-auth-context";
import { clientIp, createIpRateLimiter } from "./ip-rate-limit";
import { route } from "./route-def";
import { jsonError } from "./utils";
import { resolveWebSession, sameWebOrigin, setWebSessionCookie } from "./web-session";

const email = z
  .string()
  .trim()
  .email()
  .max(254)
  .transform((value) => value.toLowerCase());
const password = z.string().min(12).max(128);
const loginPassword = z.string().min(1).max(128);
const ok = { description: "Success", schema: z.object({ ok: z.literal(true) }) };
const status = route({
  method: "get",
  path: "/api/auth/status",
  pattern: ["api", "auth", "status"],
  summary: "Local dashboard login status",
  tags: ["Users"],
  auth: { apiKey: false },
  rbac: { ungated: "Public login capability and own session only" },
  responses: {
    200: {
      description: "Login status",
      schema: z.object({
        enabled: z.boolean(),
        authenticated: z.boolean(),
        userId: z.string().nullable(),
        bootstrapAvailable: z.boolean(),
      }),
    },
  },
});
const login = route({
  method: "post",
  path: "/api/auth/login",
  pattern: ["api", "auth", "login"],
  summary: "Authenticate a dashboard user",
  tags: ["Users"],
  auth: { apiKey: false },
  rbac: { ungated: "Verifies the user's password and origin before creating a personal session" },
  body: z.object({ email, password: loginPassword }),
  maxBodyBytes: 4096,
  responses: {
    200: ok,
    401: { description: "Invalid credentials" },
    429: { description: "Rate limited" },
  },
});
const bootstrap = route({
  method: "post",
  path: "/api/auth/bootstrap",
  pattern: ["api", "auth", "bootstrap"],
  summary: "Configure first dashboard administrator",
  tags: ["Users"],
  auth: { apiKey: false },
  rbac: { ungated: "One-time secret from the operator's deployment environment and atomic claim" },
  body: z.object({
    name: z.string().trim().min(1).max(120),
    email,
    password,
    bootstrapToken: z.string().min(1).max(512),
  }),
  maxBodyBytes: 4096,
  responses: {
    200: ok,
    401: { description: "Invalid setup token" },
    409: { description: "Setup already used or existing administrator required" },
  },
});
const logout = route({
  method: "post",
  path: "/api/auth/logout",
  pattern: ["api", "auth", "logout"],
  summary: "Revoke the current dashboard session",
  tags: ["Users"],
  auth: { apiKey: false },
  rbac: { ungated: "Cookie and same origin; revokes only own dashboard session" },
  responses: { 200: ok },
});
const reset = route({
  method: "put",
  path: "/api/auth/users/{id}/password",
  pattern: ["api", "auth", "users", null, "password"],
  summary: "Set a user's local login password",
  tags: ["Users"],
  rbac: { permission: "user.role.manage" },
  params: z.object({ id: z.string().min(1) }),
  body: z.object({ password }),
  maxBodyBytes: 4096,
  responses: {
    200: ok,
    403: { description: "Administrator required" },
    404: { description: "User unavailable" },
  },
});

const ipLimit = createIpRateLimiter({ capacity: 8, refillPerMs: 1 / 30_000 });
const accountLimit = createIpRateLimiter({ capacity: 6, refillPerMs: 1 / 60_000 });
const globalLimit = createIpRateLimiter({ capacity: 30, refillPerMs: 1 / 2_000 });

function rateAllowed(req: IncomingMessage, res: ServerResponse, account?: string): boolean {
  if (
    !globalLimit.take("all") ||
    !ipLimit.take(clientIp(req)) ||
    (account && !accountLimit.take(account))
  ) {
    res.setHeader("Retry-After", "60");
    jsonError(res, "Too many attempts. Try again later.", 429);
    return false;
  }
  return true;
}
function requireOrigin(req: IncomingMessage, res: ServerResponse): boolean {
  if (!webLoginOrigin()) {
    jsonError(res, "Local login disabled", 404);
    return false;
  }
  if (!sameWebOrigin(req, true)) {
    jsonError(res, "Forbidden origin", 403);
    return false;
  }
  res.setHeader("Cache-Control", "no-store");
  return true;
}

export async function handleWebLogin(
  req: IncomingMessage,
  res: ServerResponse,
  segments: string[],
  query: URLSearchParams,
): Promise<boolean> {
  const storage = getStorage();
  const repo = storage.repos.users;
  if (status.match(req.method, segments)) {
    res.setHeader("Cache-Control", "no-store");
    const enabled = webLoginOrigin() !== null && sameWebOrigin(req, false);
    const session = enabled ? await resolveWebSession(req) : null;
    status.respond(res, 200, {
      enabled,
      authenticated: !!session,
      userId: session?.userId ?? null,
      bootstrapAvailable:
        enabled && webBootstrapConfigured() && !(await repo.webBootstrapClaimed()),
    });
    return true;
  }
  if (login.match(req.method, segments)) {
    if (!requireOrigin(req, res)) return true;
    const data = await login.parse(req, res, segments, query);
    if (!data || !rateAllowed(req, res, data.body.email)) return true;
    const user = await repo.findUserByPrimaryEmail(data.body.email);
    const credential = user ? await repo.getWebPassword(user.id) : null;
    if (
      !(await verifyWebPassword(data.body.password, credential?.passwordHash)) ||
      !user ||
      !credential ||
      user.status !== "active" ||
      user.mergedIntoUserId
    ) {
      jsonError(res, "Invalid email or password", 401);
      return true;
    }
    const session = await storage.transaction(async () => {
      if (!(await repo.lockWebPassword(user.id, credential.passwordHash))) return null;
      const current = await repo.findUserById(user.id);
      if (
        !current ||
        current.status !== "active" ||
        current.mergedIntoUserId ||
        current.email?.toLowerCase() !== data.body.email
      )
        return null;
      return mintWebSession(user.id);
    });
    if (!session) {
      jsonError(res, "Invalid email or password", 401);
      return true;
    }
    // Rotate on every login; revoke a prior browser session if presented.
    const old = await resolveWebSession(req);
    if (old?.tokenId) await revokeToken(old.tokenId, { kind: "user", id: old.userId });
    setWebSessionCookie(res, session.plaintext);
    login.respond(res, 200, { ok: true });
    return true;
  }
  if (bootstrap.match(req.method, segments)) {
    if (!requireOrigin(req, res)) return true;
    const data = await bootstrap.parse(req, res, segments, query);
    if (!data || !rateAllowed(req, res)) return true;
    if (!verifyBootstrapToken(data.body.bootstrapToken)) {
      jsonError(res, "Invalid setup token", 401);
      return true;
    }
    try {
      const session = await bootstrapWebAdmin(
        data.body.name,
        data.body.email,
        await hashWebPassword(data.body.password),
      );
      setWebSessionCookie(res, session.plaintext);
      bootstrap.respond(res, 200, { ok: true });
    } catch {
      jsonError(res, "Setup already used or an existing active administrator is required", 409);
    }
    return true;
  }
  if (logout.match(req.method, segments)) {
    if (!requireOrigin(req, res)) return true;
    const session = await resolveWebSession(req);
    if (session?.tokenId) await revokeToken(session.tokenId, { kind: "user", id: session.userId });
    setWebSessionCookie(res, null);
    logout.respond(res, 200, { ok: true });
    return true;
  }
  if (reset.match(req.method, segments)) {
    if (!webLoginOrigin()) {
      jsonError(res, "Local login disabled", 404);
      return true;
    }
    const auth = getRequestAuth(req);
    if (
      !auth ||
      auth.page ||
      (auth.kind !== "operator" && auth.kind !== "user") ||
      (auth.kind === "user" && (!auth.tokenId || !(await getUserGrant(auth.userId)).grantsAll))
    ) {
      jsonError(res, "Administrator required", 403);
      return true;
    }
    const data = await reset.parse(req, res, segments, query);
    if (!data) return true;
    const passwordHash = await hashWebPassword(data.body.password);
    const actor =
      auth.kind === "operator"
        ? { kind: "operator" as const, id: auth.fingerprint }
        : { kind: "user" as const, id: auth.userId, tokenId: auth.tokenId };
    const result = await storage.transaction(async () => {
      if (
        auth.kind === "user" &&
        (!auth.tokenId ||
          !(await isLiveUserToken(auth.tokenId, auth.userId)) ||
          !(await getUserGrant(auth.userId)).grantsAll)
      )
        return 403;
      const target = await repo.findUserById(data.params.id);
      if (!target || target.mergedIntoUserId || target.status === "suspended" || !target.email)
        return 404;
      // The existing user registry permits case-only duplicates. A password
      // must never be provisioned for a record the login lookup cannot select.
      if ((await repo.findUserByPrimaryEmail(target.email))?.id !== target.id) return 404;
      try {
        await assertMayActOnOperatorGrantedTarget(actor, target.id);
      } catch {
        return 403;
      }
      await repo.setWebPassword(target.id, passwordHash);
      if (target.status === "invited") {
        await repo.activateInvitedUser(target.id, new Date().toISOString());
        await repo.deleteUnusedInviteCodes(target.id);
      }
      await revokeWebSessions(target.id, actor);
      await recordIdentityEvent(target.id, "profile_changed", actor, null, {
        webPasswordChanged: true,
      });
      return 200;
    });
    if (result !== 200) {
      jsonError(res, result === 403 ? "Administrator required" : "User unavailable", result);
      return true;
    }
    reset.respond(res, 200, { ok: true });
    return true;
  }
  return false;
}

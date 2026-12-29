import type { IncomingMessage, ServerResponse } from "node:http";
import { getStorage } from "../be/storage";
import { resolveUserToken } from "../be/users";
import { WEB_SESSION_LABEL, WEB_SESSION_SECONDS, webLoginOrigin } from "../be/web-login";
import type { HttpRequestAuth } from "../utils/request-auth-context";

// A public marker, not a credential. The real credential never enters browser JS.
export const WEB_SESSION_MARKER = "aswt_web_session";
export const WEB_COOKIE = "__Host-swarm_web_session";

export function sameWebOrigin(req: IncomingMessage, write: boolean): boolean {
  const origin = webLoginOrigin();
  if (!origin) return false;
  const candidate = req.headers.origin;
  if (candidate !== undefined && candidate !== origin) return false;
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") return false;
  return !write || candidate === origin;
}

export function webSessionCookie(req: IncomingMessage): string | null {
  const cookies = req.headers.cookie?.split(";") ?? [];
  const values = cookies
    .map((part) => part.trim())
    .filter((part) => part.startsWith(WEB_COOKIE + "="));
  if (values.length !== 1) return null;
  const token = values[0]!.slice(WEB_COOKIE.length + 1);
  return /^aswt_[A-Za-z0-9]{24}$/.test(token) ? token : null;
}

export function setWebSessionCookie(res: ServerResponse, token: string | null): void {
  res.setHeader(
    "Set-Cookie",
    `${WEB_COOKIE}=${token ?? ""}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${token ? WEB_SESSION_SECONDS : 0}`,
  );
  res.setHeader("Cache-Control", "no-store");
}

export async function resolveWebSession(
  req: IncomingMessage,
): Promise<Extract<HttpRequestAuth, { kind: "user" }> | null> {
  const write = req.method !== "GET" && req.method !== "HEAD";
  if (!sameWebOrigin(req, write)) return null;
  const cookie = webSessionCookie(req);
  if (!cookie) return null;
  const resolved = await resolveUserToken(cookie);
  if (!resolved?.user || resolved.user.status !== "active" || resolved.user.mergedIntoUserId)
    return null;
  const summary = await getStorage().repos.users.findUserTokenSummary(resolved.tokenId);
  if (summary?.label !== WEB_SESSION_LABEL || !summary.expiresAt) return null;
  return { kind: "user", userId: resolved.user.id, user: resolved.user, tokenId: resolved.tokenId };
}

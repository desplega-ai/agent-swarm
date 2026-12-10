/**
 * SPIKE (auth-server): dashboard sign-in through the swarm's auth server.
 *
 * OIDC authorization code + PKCE as a public client. The dashboard build knows
 * only the API URL (`VITE_SWARM_API_URL`); the API says which issuer it trusts
 * (`GET /api/auth/config`). No API key is typed, baked or stored: the browser
 * holds a 15-minute access token for this API and a rotating refresh token.
 */
import {
  addConnection,
  connectionName,
  getActiveConnection,
  getConnections,
  setActiveConnection,
  updateConnection,
} from "@/lib/config";
import { uiDeploymentConfig } from "@/lib/deployment-config";

export interface OidcServerConfig {
  issuer: string;
  clientId: string;
  audience: string;
}

interface OidcSession extends OidcServerConfig {
  tokenEndpoint: string;
  refreshToken?: string;
  expiresAt: number;
}

interface PendingLogin {
  apiUrl: string;
  next: string;
  verifier: string;
  config: OidcServerConfig;
  tokenEndpoint: string;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
}

export const OIDC_CALLBACK_PATH = "/auth/callback";
const PENDING_PREFIX = "agent-swarm-oidc-pending:";
const SESSIONS_KEY = "agent-swarm-oidc-sessions";

const trim = (url: string) => url.replace(/\/+$/, "");
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** The API this dashboard signs in to, when the build names one. */
export function signInApiUrl(): string | null {
  return uiDeploymentConfig.signInApiUrl;
}

function loadSessions(): Record<string, OidcSession> {
  try {
    return JSON.parse(localStorage.getItem(SESSIONS_KEY) ?? "{}") as Record<string, OidcSession>;
  } catch {
    return {};
  }
}

function saveSession(connectionId: string, session: OidcSession): void {
  localStorage.setItem(
    SESSIONS_KEY,
    JSON.stringify({ ...loadSessions(), [connectionId]: session }),
  );
}

/** The OIDC session behind the active connection, if it was signed in that way. */
export function activeOidcSession(): {
  connectionId: string;
  apiUrl: string;
  session: OidcSession;
} | null {
  const active = getActiveConnection();
  const session = active ? loadSessions()[active.id] : undefined;
  return active && session ? { connectionId: active.id, apiUrl: active.apiUrl, session } : null;
}

export async function fetchOidcConfig(apiUrl: string): Promise<OidcServerConfig | null> {
  try {
    const res = await fetch(`${trim(apiUrl)}/api/auth/config`);
    if (!res.ok) return null;
    return ((await res.json()) as { oidc: OidcServerConfig | null }).oidc ?? null;
  } catch {
    return null;
  }
}

/** Redirects the browser to the auth server. Resolves only if it could not. */
export async function startOidcLogin(
  apiUrl: string,
  config: OidcServerConfig,
  next: string,
): Promise<void> {
  const res = await fetch(`${trim(config.issuer)}/.well-known/openid-configuration`);
  if (!res.ok) throw new Error("The sign-in server did not answer");
  const meta = (await res.json()) as { authorization_endpoint: string; token_endpoint: string };
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const pending: PendingLogin = {
    apiUrl: trim(apiUrl),
    next,
    verifier,
    config,
    tokenEndpoint: meta.token_endpoint,
  };
  sessionStorage.setItem(PENDING_PREFIX + state, JSON.stringify(pending));
  const url = new URL(meta.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: window.location.origin + OIDC_CALLBACK_PATH,
    scope: "openid profile email offline_access",
    state,
    code_challenge: b64url(new Uint8Array(digest)),
    code_challenge_method: "S256",
    resource: config.audience,
  }).toString();
  window.location.assign(url.toString());
}

function store(
  apiUrl: string,
  config: OidcServerConfig,
  tokenEndpoint: string,
  tokens: TokenResponse,
): string {
  const sessions = loadSessions();
  const existing = getConnections().find((c) => c.apiUrl === apiUrl && sessions[c.id]);
  const connection = existing
    ? (updateConnection(existing.id, { apiKey: tokens.access_token }) ?? existing)
    : addConnection({ name: connectionName(apiUrl), apiUrl, apiKey: tokens.access_token });
  saveSession(connection.id, {
    ...config,
    tokenEndpoint,
    refreshToken: tokens.refresh_token ?? sessions[connection.id]?.refreshToken,
    expiresAt: Date.now() + tokens.expires_in * 1000,
  });
  return connection.id;
}

/** Finishes the redirect on `/auth/callback`. Returns the in-app path to open. */
export async function finishOidcLogin(search: string): Promise<string> {
  const params = new URLSearchParams(search);
  const key = PENDING_PREFIX + (params.get("state") ?? "");
  const raw = sessionStorage.getItem(key);
  sessionStorage.removeItem(key);
  if (!raw) throw new Error("This sign-in did not start in this browser tab.");
  const pending = JSON.parse(raw) as PendingLogin;
  const error = params.get("error");
  if (error) throw new Error(params.get("error_description") ?? error);
  // RFC 9207: the response must come from the issuer the browser was sent to.
  const iss = params.get("iss");
  if (iss && iss !== pending.config.issuer) throw new Error("Unexpected sign-in server.");
  const code = params.get("code");
  if (!code) throw new Error("The sign-in server returned no code.");
  const res = await fetch(pending.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: pending.config.clientId,
      code,
      redirect_uri: window.location.origin + OIDC_CALLBACK_PATH,
      code_verifier: pending.verifier,
      resource: pending.config.audience,
    }),
  });
  if (!res.ok) throw new Error("The sign-in server refused the code.");
  const tokens = (await res.json()) as TokenResponse;
  // Signed in at the auth server is not the same as invited to this swarm: the
  // API decides. Without this check a stranger would loop between the two.
  const whoami = await fetch(`${pending.apiUrl}/api/whoami`, {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  if (whoami.status === 401 || whoami.status === 403) {
    throw new Error("You are signed in, but this account has not been invited to this swarm.");
  }
  const id = store(pending.apiUrl, pending.config, pending.tokenEndpoint, tokens);
  setActiveConnection(id);
  return pending.next || "/";
}

/** Trades the refresh token for a new access token. False when sign-in is needed again. */
export async function refreshActiveOidcSession(): Promise<boolean> {
  const active = activeOidcSession();
  if (!active?.session.refreshToken) return false;
  const { session } = active;
  const res = await fetch(session.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: session.clientId,
      refresh_token: session.refreshToken as string,
      resource: session.audience,
    }),
  }).catch(() => null);
  if (!res?.ok) return false;
  store(active.apiUrl, session, session.tokenEndpoint, (await res.json()) as TokenResponse);
  return true;
}

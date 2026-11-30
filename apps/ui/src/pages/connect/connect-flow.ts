/**
 * Pure decision logic for the `/connect` route: the inbound handoff from the
 * agent-swarm.dev connector. The connector opens
 * `/connect?return_to=<connect page>&client=<client>` in a new tab; this tab
 * mints a single-use code and navigates back to `return_to` with
 * `swarm`, `code` and `client` appended. Kept free of React and `@/` imports
 * so the rules are unit-testable on their own.
 */

export const CONNECT_CLIENTS = ["chatgpt", "claude", "codex", "cursor", "hexy"] as const;
export type ConnectClient = (typeof CONNECT_CLIENTS)[number];

/**
 * First-party apps that a user authorizes for their own account. They return to the
 * callback URL that the swarm reports in discovery, with a state value from the app.
 * Mirrors APP_CLIENTS on the server.
 */
export const APP_CLIENTS = ["hexy"] as const satisfies readonly ConnectClient[];
export type AppClient = (typeof APP_CLIENTS)[number];
export function isAppClient(client: ConnectClient): client is AppClient {
  return APP_CLIENTS.some((app) => app === client);
}

export const CONNECT_CLIENT_NAMES: Record<ConnectClient, string> = {
  chatgpt: "ChatGPT",
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  hexy: "Hexy Studio",
};

/** Matches the server's DEFAULT_CONNECTOR_CONNECT_URL. */
export const DEFAULT_CONNECTOR_CONNECT_URL = "https://mcp.agent-swarm.dev/connections";

/** Connector origins every build accepts as `return_to`. */
export const STATIC_RETURN_TO_ORIGINS = [
  "https://mcp.agent-swarm.dev",
  "https://mcp-preview.agent-swarm.dev",
] as const;

export function parseClient(value: string | null): ConnectClient {
  return CONNECT_CLIENTS.find((client) => client === value) ?? "chatgpt";
}

export function defaultConnectorLabel(client: ConnectClient): string {
  return `${CONNECT_CLIENT_NAMES[client]} connector`;
}

function parseUrl(value: string | null | undefined): URL | null {
  if (!value) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * The validated `return_to` (origin and path only), or null. Only exact
 * connect pages on the allowlist pass: `/connections` on the static connector
 * origins, the exact origin and path of each `extraOrigins` entry (each
 * swarm's `CONNECTOR_CONNECT_URL`, from discovery), and any path on
 * `http://localhost:*` when `allowLocalhost` is set (dev builds). Never
 * redirect to anything else.
 */
export function validateReturnTo(
  raw: string | null,
  options: { extraOrigins?: readonly string[]; allowLocalhost?: boolean } = {},
): URL | null {
  const url = parseUrl(raw);
  if (!url) return null;
  if (url.username || url.password) return null;
  // Only the page itself is kept: the link's own query and fragment are dropped.
  url.search = "";
  url.hash = "";
  if (options.allowLocalhost && url.protocol === "http:" && url.hostname === "localhost") {
    return url;
  }
  if (url.protocol !== "https:") return null;
  const staticPath = new URL(DEFAULT_CONNECTOR_CONNECT_URL).pathname;
  const allowed = new Set<string>(STATIC_RETURN_TO_ORIGINS.map((origin) => origin + staticPath));
  for (const extra of options.extraOrigins ?? []) {
    const extraUrl = parseUrl(extra);
    if (extraUrl?.protocol === "https:") allowed.add(extraUrl.origin + extraUrl.pathname);
  }
  return allowed.has(url.origin + url.pathname) ? url : null;
}

/**
 * Connections that may receive a code for a non-built-in `return_to`: only
 * those whose own discovery reports that origin as their
 * `CONNECTOR_CONNECT_URL`. One swarm's discovery must never authorize a
 * destination for another swarm's code.
 */
export function connectionsForCustomReturnTo<C>(
  raw: string | null,
  discovered: readonly { connection: C; connectUrl: string | null | undefined }[],
): C[] {
  return discovered
    .filter(
      ({ connectUrl }) =>
        !!connectUrl && validateReturnTo(raw, { extraOrigins: [connectUrl] }) !== null,
    )
    .map(({ connection }) => connection);
}

export function appCallback(raw: string | null, configured?: string | null): URL | null {
  const url = parseUrl(raw);
  const trusted = parseUrl(configured);
  if (!url || !trusted || url.username || url.password || trusted.username || trusted.password)
    return null;
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  )
    return null;
  // The swarm reports the exact callback of the app. Anything else is not that app.
  return !url.search &&
    !url.hash &&
    trusted.origin === url.origin &&
    trusted.pathname === url.pathname
    ? url
    : null;
}

/**
 * The connections that can serve an app sign-in: the swarm reports this exact
 * callback, and it is the swarm the app asked for when the link names one
 * (`swarm`, the public API origin). Without the hint, a dashboard with several
 * swarms would offer all of them, and the app would refuse a wrong pick.
 */
export function connectionsForApp<T>(
  rawReturnTo: string | null,
  swarmHint: string | null,
  entries: { connection: T; apiUrl?: string | null; callback?: string | null }[],
): T[] {
  const wanted = parseUrl(swarmHint)?.origin;
  return entries
    .filter(
      ({ apiUrl, callback }) =>
        appCallback(rawReturnTo, callback) &&
        // A hint that is present but not a URL matches no swarm: it must not turn the filter off.
        (swarmHint === null || (wanted !== undefined && parseUrl(apiUrl)?.origin === wanted)),
    )
    .map(({ connection }) => connection);
}

export function validAppState(state: string | null): state is string {
  return state !== null && /^[A-Za-z0-9_-]{43}$/.test(state);
}

/**
 * The connector URL to navigate to. The server's `connectUrl` carries
 * `swarm` and `code` on its own (env-configured) base; the base is replaced
 * by the validated `returnTo` (origin and path only: the link's own query
 * and fragment are dropped), and `client` is appended.
 */
export function buildConnectorRedirect(
  returnTo: URL,
  connectUrl: string,
  client: ConnectClient,
  state: string | null = null,
): string {
  const issued = new URL(connectUrl);
  const swarm = issued.searchParams.get("swarm");
  const code = issued.searchParams.get("code");
  if (!swarm || !code) throw new Error("The swarm returned a connect link without a code.");
  const target = new URL(returnTo.toString());
  target.search = "";
  target.hash = "";
  target.searchParams.set("swarm", swarm);
  target.searchParams.set("code", code);
  target.searchParams.set("client", client);
  if (isAppClient(client)) {
    if (!validAppState(state) || !appCallback(returnTo.href, connectUrl))
      throw new Error("Invalid app sign-in link.");
    target.searchParams.set("state", state);
  }
  return target.toString();
}

export type ConnectionStep<C> =
  | { kind: "none" }
  | { kind: "selected"; connection: C }
  | { kind: "pick"; connections: C[] };

/**
 * Zero connections: send the user to add one. One: use it. Several: let the
 * user pick, unless `preferredId` (the `connection` hint the People page
 * passes) names one of them.
 */
export function selectConnectionStep<C extends { id: string }>(
  connections: readonly C[],
  preferredId?: string | null,
): ConnectionStep<C> {
  if (connections.length === 0) return { kind: "none" };
  if (connections.length === 1) return { kind: "selected", connection: connections[0] };
  const preferred = preferredId ? connections.find((c) => c.id === preferredId) : undefined;
  if (preferred) return { kind: "selected", connection: preferred };
  return { kind: "pick", connections: [...connections] };
}

export type UserStep<U> = { kind: "self"; user: U } | { kind: "pick" };

/**
 * A user-bound bearer (`aswt_` token) resolves to its user through
 * `/api/whoami`, so the picker is skipped. An operator key, or an older
 * server without whoami (null), needs a pick.
 */
export function resolveUserStep<U>(
  whoami: { kind: "operator" | "user"; user: U | null } | null,
): UserStep<U> {
  if (whoami?.kind === "user" && whoami.user) return { kind: "self", user: whoami.user };
  return { kind: "pick" };
}

/**
 * The user to confirm straight away, without the picker: the first candidate
 * id (in priority order) that names a listed user, else the only user when
 * there is exactly one. Null shows the picker.
 */
export function pickPreferredUser<U extends { id: string }>(
  users: readonly U[],
  candidateIds: readonly (string | null | undefined)[],
): U | null {
  for (const id of candidateIds) {
    const match = id ? users.find((user) => user.id === id) : undefined;
    if (match) return match;
  }
  return users.length === 1 ? users[0] : null;
}

const LAST_USER_KEY_PREFIX = "agent-swarm-connect-user:";

export function lastUserStorageKey(connectionId: string): string {
  return `${LAST_USER_KEY_PREFIX}${connectionId}`;
}

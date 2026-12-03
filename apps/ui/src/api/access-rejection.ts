/**
 * The swarm API answers 401 to every route when it no longer accepts the
 * saved key: an admin suspended the user, revoked the `aswt_` token, or the
 * operator key changed. `api/client.ts` reports each 401 from the swarm API
 * here, and the app shell probes once to confirm (`use-access-check.ts`).
 *
 * It answers 403 `Forbidden: admission: ...` when the person's role lacks the
 * route's permission. After a demotion the tab's grants are old, so the
 * client reports those too, and the app shell refetches whoami.
 *
 * Relative imports only: `bun:test` runs this from the repo root.
 */

import { allUsersScopeIdentity, credentialId } from "../lib/all-users-scope";

/** The connection a request used: its API URL and saved key. */
export interface AccessConnection {
  apiUrl: string;
  apiKey: string;
}

/** One saved access: the API URL plus a one-way id of the key, never the key itself. */
export function accessId({ apiUrl, apiKey }: AccessConnection): string {
  return `${apiUrl.replace(/\/+$/, "")}|${credentialId(apiKey)}`;
}

/**
 * The query key of `GET /api/whoami` for a connection. It holds a one-way id
 * of the key, so a persisted answer of one token never answers for another,
 * and the raw key never reaches the persisted query cache.
 */
export function whoamiQueryKey(apiUrl: string, apiKey: string) {
  return ["whoami", apiUrl, credentialId(apiKey)] as const;
}

/**
 * The query key of the whoami behind "All users". On the operator key it
 * answers for the picked user, so the key carries that user too.
 */
export function allUsersWhoamiQueryKey(connection: AccessConnection) {
  return [
    "whoami",
    "session-read-all",
    connection.apiUrl,
    allUsersScopeIdentity(connection),
  ] as const;
}

/**
 * Whether a 401 for `url` means the swarm rejects the saved key. Only a
 * request to the connection's API that carried its bearer counts. Not the
 * agent-fs proxy (`/agentfs/*`: agent-fs answers those), and not another host
 * (the telemetry proxy). A relative URL is the dev proxy to the API.
 */
export function isKeyRejection(
  url: string,
  headers: HeadersInit | undefined,
  connection: AccessConnection,
  origin: string,
): boolean {
  if (!connection.apiKey) return false;
  if (new Headers(headers).get("authorization") !== `Bearer ${connection.apiKey}`) return false;

  let path: string;
  try {
    const target = new URL(url, origin);
    if (url.startsWith("/") && !url.startsWith("//")) {
      path = target.pathname;
    } else {
      const base = new URL(connection.apiUrl);
      const basePath = base.pathname.replace(/\/+$/, "");
      if (target.origin !== base.origin) return false;
      if (target.pathname !== basePath && !target.pathname.startsWith(`${basePath}/`)) {
        return false;
      }
      path = target.pathname.slice(basePath.length);
    }
  } catch {
    return false;
  }
  return path !== "/agentfs" && !path.startsWith("/agentfs/");
}

type RejectionListener = (id: string) => void;

const listeners = new Set<RejectionListener>();

/** Call `listener` with the `accessId` of each rejected request. Returns the unsubscribe. */
export function subscribeKeyRejection(listener: RejectionListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Report a 401 response. Notifies only when it is a key rejection (see `isKeyRejection`). */
export function noteUnauthorized(
  url: string,
  headers: HeadersInit | undefined,
  connection: AccessConnection,
  origin: string,
): void {
  if (!isKeyRejection(url, headers, connection, origin)) return;
  const id = accessId(connection);
  for (const listener of [...listeners]) listener(id);
}

function isWhoamiRequest(url: string, origin: string): boolean {
  try {
    return new URL(url, origin).pathname.replace(/\/+$/, "").endsWith("/api/whoami");
  } catch {
    return false;
  }
}

/** Whether a 403 body is a route admission refusal (the role lacks the permission). */
export function isAdmissionRefusal(body: unknown): boolean {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === "string" && error.startsWith("Forbidden: admission");
}

const forbiddenListeners = new Set<RejectionListener>();

/** Call `listener` with the `accessId` of each admission refusal. Returns the unsubscribe. */
export function subscribeAdmissionRefusal(listener: RejectionListener): () => void {
  forbiddenListeners.add(listener);
  return () => {
    forbiddenListeners.delete(listener);
  };
}

/**
 * Report a 403 response with its parsed body. Notifies only for an admission
 * refusal of a request that carried the connection's key to its API.
 */
export function noteForbidden(
  url: string,
  headers: HeadersInit | undefined,
  connection: AccessConnection,
  origin: string,
  body: unknown,
): void {
  if (!isAdmissionRefusal(body) || !isKeyRejection(url, headers, connection, origin)) return;
  // whoami is what a refusal refetches: a refusal of whoami itself would loop.
  if (isWhoamiRequest(url, origin)) return;
  const id = accessId(connection);
  for (const listener of [...forbiddenListeners]) listener(id);
}

/** The accesses a probe confirmed as rejected, in this tab. */
const ended = new Set<string>();
const endedListeners = new Set<() => void>();

function emitEnded() {
  for (const listener of [...endedListeners]) listener();
}

/** For `useSyncExternalStore`. */
export function subscribeEndedAccess(listener: () => void): () => void {
  endedListeners.add(listener);
  return () => {
    endedListeners.delete(listener);
  };
}

export function isAccessEnded(id: string): boolean {
  return ended.has(id);
}

export function setAccessEnded(id: string, value: boolean): void {
  if (ended.has(id) === value) return;
  if (value) ended.add(id);
  else ended.delete(id);
  emitEnded();
}

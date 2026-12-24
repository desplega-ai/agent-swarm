import type { IncomingMessage } from "node:http";
import { APP_ID_PATTERN, decodeAppDefinition } from "../apps/store";
import { getAgentById, getTaskById } from "../be/db";
import { canAccessUserNamespace, getUserGrant } from "../be/rbac-roles";
import { getSessionRoot, sessionAccessForRoot } from "../be/session-shares";
import { getStorage } from "../be/storage";
import { getCombConfig } from "../comb/config";
import { INBOX_CHANNEL, INBOX_NAMESPACE } from "../inbox/realtime";
import { mcpOverflowAuthError } from "../kv-overflow";
import { reservedNamespaceError } from "../kv-reserved-namespaces";
import { can, isRbacEnabled } from "../rbac";
import { agentContextKey, pageContextKey } from "../tasks/context-key";
import { authUserId, type HttpRequestAuth } from "../utils/request-auth-context";
import { isRuntimePoolsEnabled } from "../utils/runtime-pools-flag";

export type RoomNamespaceInfo = {
  agentId?: string;
  sourceTaskId?: string;
  pageId?: string;
};

export type RoomAuthorizationInfo = RoomNamespaceInfo & {
  callOrigin?: "http" | "mcp" | "ws";
  userId?: string;
  isOperator?: boolean;
  /** The user an operator-key dashboard tab picked (`X-Swarm-User-Id`), captured on its ticket. */
  dashboardUserId?: string;
};

export type ResolvedRoomNamespace = {
  namespace: string;
  source: "page" | "explicit" | "task" | "agent";
};

export type RoomNamespaceOperation =
  | "join"
  | "leave"
  | "update"
  | "change"
  | "reset"
  | "presence"
  | "subscribe"
  | "unsubscribe"
  | "publish";

const COMB_PRESENCE_NAMESPACE = /^presence:comb:[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{1,64}$/;
const COMB_PRESENCE_OPERATIONS = new Set<RoomNamespaceOperation>(["join", "leave", "presence"]);
const SESSION_PRESENCE_NAMESPACE = /^presence:session:([A-Za-z0-9_-]{1,64})$/;
/** `presence:app:<appId>:<page>`: who has this app page open. */
const APP_PRESENCE_NAMESPACE = new RegExp(
  `^presence:app:(${APP_ID_PATTERN}):([A-Za-z0-9_-]{1,64})$`,
);
/** `app:<appId>`: server events for the app's open surfaces (`rows`). */
const APP_CHANNEL_NAMESPACE = new RegExp(`^app:(${APP_ID_PATTERN})$`);
const APP_CHANNEL_OPERATIONS = new Set<RoomNamespaceOperation>(["subscribe", "unsubscribe"]);

function pageNamespace(pageId: string): string | null {
  try {
    return pageContextKey({ pageId });
  } catch {
    return null;
  }
}

export async function resolveRoomNamespace(
  explicit: string | undefined,
  info: RoomNamespaceInfo,
): Promise<ResolvedRoomNamespace | { error: string }> {
  if (info.pageId) {
    const namespace = pageNamespace(info.pageId);
    if (!namespace) return { error: "invalid page id" };
    return { namespace, source: "page" };
  }

  if (explicit) return { namespace: explicit, source: "explicit" };

  if (info.sourceTaskId) {
    const task = await getTaskById(info.sourceTaskId);
    if (task?.contextKey) return { namespace: task.contextKey, source: "task" };
    if (task?.agentId) {
      try {
        return { namespace: agentContextKey({ agentId: task.agentId }), source: "agent" };
      } catch {
        // Fall through to the caller agent.
      }
    }
  }

  if (info.agentId) {
    try {
      return { namespace: agentContextKey({ agentId: info.agentId }), source: "agent" };
    } catch {
      // Report the same useful error as other namespace resolvers.
    }
  }

  return { error: "namespace could not be resolved. Pass `namespace` or set X-Agent-ID." };
}

export function roomRequestInfo(
  req: IncomingMessage,
  auth?: HttpRequestAuth | null,
): RoomNamespaceInfo {
  const header = (name: string): string | undefined => {
    const value = req.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  return {
    agentId: authUserId(auth) ? undefined : header("x-agent-id"),
    sourceTaskId: header("x-source-task-id"),
    pageId: header("x-page-id"),
  };
}

/** Return a denial message, or null when the room namespace is allowed. */
export async function authorizeRoomNamespace(
  namespace: string,
  info: RoomAuthorizationInfo,
  access: boolean | RoomNamespaceOperation,
  name?: string,
): Promise<string | null> {
  const overflowError = mcpOverflowAuthError(namespace, info.agentId);
  if (overflowError) return overflowError;

  if (namespace === "worker" || namespace.startsWith("worker:")) {
    if (!isRuntimePoolsEnabled()) return "Worker push delivery is disabled";
    if (name !== "nudge" || (access !== "subscribe" && access !== "unsubscribe")) {
      return "Worker channels only allow subscribe and unsubscribe to nudge";
    }
    if (!info.agentId || info.pageId || namespace !== `worker:${info.agentId}`) {
      return "Worker channels require the matching agent identity";
    }
    return null;
  }

  if (namespace === INBOX_NAMESPACE) {
    if (name !== INBOX_CHANNEL || (access !== "subscribe" && access !== "unsubscribe")) {
      return `The inbox channel only allows subscribe and unsubscribe to ${INBOX_CHANNEL}`;
    }
    const person = info.isOperator ? info.dashboardUserId : info.userId;
    return person && !info.agentId && !info.pageId
      ? null
      : "The inbox channel requires a signed-in person";
  }

  if (namespace.startsWith("presence:comb:")) {
    if (!COMB_PRESENCE_NAMESPACE.test(namespace)) {
      return "invalid Comb presence namespace";
    }
    // Presence is for the swarm's shared Comb drive only, and only while Comb is on.
    const comb = getCombConfig();
    if (!comb.enabled) return "Comb is off";
    if (
      !comb.orgId ||
      !comb.driveId ||
      namespace !== `presence:comb:${comb.orgId}:${comb.driveId}`
    ) {
      return "Comb presence is only available for the configured Comb drive";
    }
    if (info.pageId || info.agentId || (!info.isOperator && !info.userId)) {
      return "Comb presence requires dashboard authentication";
    }
    if (typeof access !== "string" || !COMB_PRESENCE_OPERATIONS.has(access)) {
      return "Comb presence rooms only allow join, leave, and presence";
    }

    const grant =
      !info.isOperator && info.userId && isRbacEnabled()
        ? await getUserGrant(info.userId)
        : undefined;
    const principal = info.isOperator
      ? ({ kind: "operator" } as const)
      : ({ kind: "user", userId: info.userId!, grant } as const);
    if (
      !can({
        principal,
        verb: "comb.presence",
        resource: { kind: "kv-namespace", namespace },
        source: info.callOrigin === "mcp" ? "mcp" : "http",
      }).allow
    ) {
      return "Comb presence requires the comb.presence permission";
    }
    return null;
  }

  if (namespace.startsWith("presence:session:")) {
    return authorizeSessionPresence(namespace, info, access);
  }

  if (namespace.startsWith("presence:app:") || namespace.startsWith("app:")) {
    return authorizeAppRealtime(namespace, info, access);
  }

  const reservedError = reservedNamespaceError(namespace);
  if (reservedError) return reservedError;

  if (!info.isOperator && !(await canAccessUserNamespace(namespace, info.userId))) {
    return "Accessing another user's room namespace requires full access";
  }

  const write =
    typeof access === "boolean"
      ? access
      : ["update", "change", "reset", "presence", "publish"].includes(access);
  if (!write) return null;

  if (info.userId && !info.isOperator && isRbacEnabled()) {
    const grant = await getUserGrant(info.userId);
    if (!grant.grantsAll && !grant.verbs.has("kv.write.any")) {
      return "room writes require the kv.write.any permission";
    }
  }

  if (namespace.startsWith("task:page:")) {
    if (info.pageId) {
      const ownPage = pageNamespace(info.pageId);
      return ownPage === namespace ? null : "page room namespace does not match the page session";
    }
    // Bearer-authenticated agents may explicitly join a page room.
    return info.agentId ? null : "page room writes require an authenticated agent";
  }

  if (namespace.startsWith("task:agent:")) {
    if (!info.agentId) {
      return info.isOperator ? null : "agent room writes require an authenticated agent";
    }
    const agent = await getAgentById(info.agentId);
    const allowed = can({
      principal: { kind: "agent", agentId: info.agentId, isLead: agent?.isLead ?? false },
      verb: "kv.write.any",
      resource: { kind: "kv-namespace", namespace },
      source: info.callOrigin === "mcp" ? "mcp" : "http",
    }).allow;
    if (!allowed) return "writes to another agent's namespace require lead";
  }

  return null;
}

/**
 * App realtime: `presence:app:<appId>:<page>` rooms (join, leave, presence) and
 * the `app:<appId>` channel (subscribe only; the server publishes). Both are
 * for dashboard viewers who hold `app.use`, and the app must exist. A page
 * session or an agent socket gets neither; nobody publishes into an app
 * channel over the socket.
 */
async function authorizeAppRealtime(
  namespace: string,
  info: RoomAuthorizationInfo,
  access: boolean | RoomNamespaceOperation,
): Promise<string | null> {
  const presence = APP_PRESENCE_NAMESPACE.exec(namespace);
  const channel = APP_CHANNEL_NAMESPACE.exec(namespace);
  const appId = presence?.[1] ?? channel?.[1];
  if (!appId) return "invalid app realtime namespace";
  if (info.pageId || info.agentId || (!info.isOperator && !info.userId)) {
    return "App realtime requires dashboard authentication";
  }
  const allowedOps = presence ? COMB_PRESENCE_OPERATIONS : APP_CHANNEL_OPERATIONS;
  if (typeof access !== "string" || !allowedOps.has(access)) {
    return presence
      ? "App presence rooms only allow join, leave, and presence"
      : "App channels only allow subscribe and unsubscribe";
  }
  const grant =
    !info.isOperator && info.userId && isRbacEnabled()
      ? await getUserGrant(info.userId)
      : undefined;
  const principal = info.isOperator
    ? ({ kind: "operator" } as const)
    : ({ kind: "user", userId: info.userId!, grant } as const);
  const verb =
    principal.kind === "user" &&
    grant &&
    !grant.grantsAll &&
    !grant.verbs.has("app.use") &&
    grant.verbs.has("app.read")
      ? "app.read"
      : "app.use";
  if (
    !can({
      principal,
      verb,
      resource: { kind: "app", appId },
      source: info.callOrigin === "mcp" ? "mcp" : "http",
    }).allow
  ) {
    return "App realtime requires the app.use permission";
  }
  if (!presence) {
    return (await getStorage().repos.pages.appExists(appId)) ? null : "app not found";
  }
  // The page is client-chosen: only a page the app declares gets a room, so a
  // socket cannot mint persisted rooms under made-up page names.
  const stored = await getStorage().repos.pages.getAppDefinition(appId);
  if (stored === null) return "app not found";
  return appDeclaresPage(stored, presence[2]!) ? null : "app page not found";
}

function appDeclaresPage(stored: string, page: string): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(stored);
  } catch {
    return false;
  }
  const pages = (decodeAppDefinition(raw).definition as { pages?: unknown }).pages;
  return typeof pages === "object" && pages !== null && Object.hasOwn(pages, page);
}

/**
 * Bus topic published after a session's shares change. Sockets in that
 * session's presence room re-check access and are evicted when it ended.
 */
export function sessionAccessTopic(rootTaskId: string): string {
  return `session-access:${rootTaskId}`;
}

/** The root task id of a `presence:session:<rootTaskId>` namespace, else undefined. */
export function sessionPresenceRoot(namespace: string): string | undefined {
  return SESSION_PRESENCE_NAMESPACE.exec(namespace)?.[1];
}

/**
 * `presence:session:<rootTaskId>`: who is viewing (and typing in) a session.
 * Presence-only, dashboard-only, and gated on read access so it never reveals
 * who is inside a private session. An operator-key tab with no picked user
 * keeps the access it has everywhere else.
 */
async function authorizeSessionPresence(
  namespace: string,
  info: RoomAuthorizationInfo,
  access: boolean | RoomNamespaceOperation,
): Promise<string | null> {
  const match = SESSION_PRESENCE_NAMESPACE.exec(namespace);
  if (!match) return "invalid session presence namespace";
  if (info.pageId || info.agentId || (!info.isOperator && !info.userId)) {
    return "Session presence requires dashboard authentication";
  }
  if (typeof access !== "string" || !COMB_PRESENCE_OPERATIONS.has(access)) {
    return "Session presence rooms only allow join, leave, and presence";
  }
  const grant =
    !info.isOperator && info.userId && isRbacEnabled()
      ? await getUserGrant(info.userId)
      : undefined;
  const principal = info.isOperator
    ? ({ kind: "operator" } as const)
    : ({ kind: "user", userId: info.userId!, grant } as const);
  if (
    !can({
      principal,
      verb: "session.presence",
      resource: { kind: "kv-namespace", namespace },
      source: info.callOrigin === "mcp" ? "mcp" : "http",
    }).allow
  ) {
    return "Session presence requires the session.presence permission";
  }
  const viewerId = info.isOperator ? info.dashboardUserId : info.userId;
  if (info.isOperator && !viewerId) return null;
  const root = await getSessionRoot(match[1]!);
  if (!root || root.id !== match[1]) return "session not found";
  if ((await sessionAccessForRoot(viewerId ?? null, root)) === "none") {
    return "You don't have access to this session";
  }
  return null;
}

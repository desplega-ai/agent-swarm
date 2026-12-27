import type { IncomingMessage, ServerResponse } from "node:http";
import { getSteeringMessageById } from "../be/db";
import { getActiveSessionById } from "../be/db/active-sessions";
import { getUserGrant, userHoldsExplicitVerb } from "../be/rbac-roles";
import {
  getSessionRoot,
  hasSessionAccess,
  type SessionAccess,
  type SessionRoot,
  sessionAccess,
  sessionAccessForRoot,
} from "../be/session-shares";
import { findUserById } from "../be/users";
import { can, isRbacEnabled, type RbacPrincipal } from "../rbac";
import type { AgentTask } from "../types";
import { authUserId, getRequestAuth, isOperatorAuth } from "../utils/request-auth-context";
import { dashboardUserIdHeader } from "./favorite-owner";
import { agentFirstPrincipal } from "./request-principal";
import { type RouteDef, routePathParams } from "./route-def";
import { jsonError } from "./utils";

/**
 * Who a request acts for when it touches a session.
 *
 * - `bypass`: no session check. Agents (an `aseph_` token, or the operator key
 *   with `X-Agent-ID`) continue chains through `POST /api/tasks` all the time,
 *   and an operator-key call with no picked dashboard user is a script or the
 *   CLI. Both keep the access they had before sharing existed.
 * - `user`: an `aswt_` user token, or an operator-key dashboard tab naming an
 *   active user in `X-Swarm-User-Id`. On the shared key that identity is
 *   honor-system, the same trust the dashboard already gives favorites.
 *   `userId: null` is a guest page session, which has no user at all.
 *   `readAll` is the all-users read scope: the request opted in and the user
 *   may read every session (see `canReadAllSessions`). It lifts reads only;
 *   write and steer checks still need the user's own access.
 */
export type SessionActor =
  | { kind: "bypass" }
  | { kind: "user"; userId: string | null; readAll?: boolean };

const BYPASS: SessionActor = { kind: "bypass" };

/**
 * Request header that opts a dashboard tab into the all-users read scope, so
 * every list and detail read of that tab carries it. `GET /api/tasks` and
 * `GET /api/sessions` also take it as `scope=all`.
 */
export const SESSION_SCOPE_HEADER = "x-swarm-session-scope";

function requestsAllUsersScope(req: IncomingMessage): boolean {
  const raw = req.headers[SESSION_SCOPE_HEADER];
  return (Array.isArray(raw) ? raw[0] : raw)?.trim().toLowerCase() === "all";
}

/**
 * Whether `userId` may opt in to read every user's sessions: one of its roles
 * lists `session.read.all` explicitly. The grant-all `admin` role is not
 * enough, because every new user gets it (`trg_users_default_role`). The
 * stored grant decides with RBAC on or off: RBAC off opens the admission
 * gate, not other users' private sessions.
 */
export async function canReadAllSessions(userId: string): Promise<boolean> {
  return userHoldsExplicitVerb(userId, "session.read.all");
}

/**
 * The session actor of a request. The all-users scope (`allUsers`, or the
 * `X-Swarm-Session-Scope: all` header) sets `readAll` only for a user who may
 * read every session; for anyone else it is ignored and the usual filter
 * applies. A bypass actor already reads everything.
 */
export async function resolveSessionActor(
  req: IncomingMessage,
  myAgentId: string | undefined,
  opts: { allUsers?: boolean } = {},
): Promise<SessionActor> {
  const actor = await resolveBaseSessionActor(req, myAgentId);
  if (actor.kind !== "user" || !actor.userId) return actor;
  if (!opts.allUsers && !requestsAllUsersScope(req)) return actor;
  return (await canReadAllSessions(actor.userId)) ? { ...actor, readAll: true } : actor;
}

async function resolveBaseSessionActor(
  req: IncomingMessage,
  myAgentId: string | undefined,
): Promise<SessionActor> {
  const auth = getRequestAuth(req);
  const userId = authUserId(auth);
  if (userId) return { kind: "user", userId };
  if (auth?.kind === "guest") return { kind: "user", userId: null };
  if (isOperatorAuth(auth) && !myAgentId && !auth.page) {
    const picked = dashboardUserIdHeader(req);
    if (!picked) return BYPASS;
    const user = await findUserById(picked);
    return user?.status === "active" ? { kind: "user", userId: user.id } : BYPASS;
  }
  return BYPASS;
}

/** `access`, raised to at least `read` for an actor with the all-users read scope. */
export function withReadAll(actor: SessionActor, access: SessionAccess): SessionAccess {
  return actor.kind === "user" && actor.readAll && access === "none" ? "read" : access;
}

/** The actor's access to the session holding `taskId`; `owner` for a bypass actor. */
export async function sessionAccessFor(
  actor: SessionActor,
  taskId: string,
): Promise<SessionAccess> {
  if (actor.kind === "bypass") return "owner";
  return withReadAll(actor, await sessionAccess(actor.userId, taskId));
}

export const SESSION_READ_DENIED =
  "You don't have access to this session. Ask the owner to share it.";

/** True unless the request acts for a user who lacks read access to the task's session. */
export async function canReadSession(
  req: IncomingMessage,
  myAgentId: string | undefined,
  taskId: string,
): Promise<boolean> {
  const access = await sessionAccessFor(await resolveSessionActor(req, myAgentId), taskId);
  return hasSessionAccess(access, "read");
}

/**
 * The SQL list filter (`readableSessionCondition`) for an actor; none for a
 * bypass actor or the all-users read scope.
 */
export function readableByFor(actor: SessionActor): { userId: string | null } | undefined {
  return actor.kind === "user" && !actor.readAll ? { userId: actor.userId } : undefined;
}

export const SESSION_WRITE_DENIED =
  "You can't write in this session. Ask the owner to share it with edit access.";

/** True unless the request acts for a user who lacks write access to the task's session. */
export async function hasSessionWrite(
  req: IncomingMessage,
  myAgentId: string | undefined,
  taskId: string,
): Promise<boolean> {
  const access = await sessionAccessFor(await resolveSessionActor(req, myAgentId), taskId);
  return hasSessionAccess(access, "write");
}

/**
 * Whether the request may change a session that has no owner (Slack, schedules,
 * operator key). A user token needs a grant-all role for that when RBAC is on.
 */
export async function mayChangeOwnerless(req: IncomingMessage): Promise<boolean> {
  const auth = getRequestAuth(req);
  if (auth?.kind !== "user" || !isRbacEnabled()) return true;
  return (await getUserGrant(auth.userId)).grantsAll;
}

export const NOT_YOUR_TASK_DENIED =
  "You can only change tasks you requested, or sessions shared with you to edit.";

/**
 * True when a user token without a grant-all role (RBAC on) changes a task it
 * does not own: neither the task nor its session root names the user as
 * requester, and the session is not shared with the user for writing. The
 * session wall reads an ownerless root (Slack, schedules, operator key) as
 * everyone's; for such a user it is not theirs to change. Operator, agent and
 * admin callers are never denied here.
 */
export async function deniesNonOwnerTaskWrite(
  req: IncomingMessage,
  task: { id: string; requestedByUserId?: string | null },
): Promise<boolean> {
  const auth = getRequestAuth(req);
  if (auth?.kind !== "user" || task.requestedByUserId === auth.userId) return false;
  if (await mayChangeOwnerless(req)) return false;
  const root = await getSessionRoot(task.id);
  if (!root?.requestedByUserId) return true;
  return !hasSessionAccess(await sessionAccessForRoot(auth.userId, root), "write");
}

/**
 * The parent gate shared by `POST /api/tasks` and `POST /api/apps/{id}/actions/{name}`.
 * The child inherits the parent's thread context, so an agent caller must own or
 * have created the parent (`task.parent.attach`; operator and user callers keep
 * their access), a follow-up in someone else's session needs a write share, and a
 * non-admin user cannot follow up an ownerless session (`deniesNonOwnerTaskWrite`).
 * Writes the 403 and returns true when denied.
 */
export async function denyParentAttach(
  req: IncomingMessage,
  res: ServerResponse,
  myAgentId: string | undefined,
  parentTask: Pick<AgentTask, "id" | "requestedByUserId" | "creatorAgentId" | "agentId">,
  principal: RbacPrincipal,
): Promise<boolean> {
  // task.parent.attach checks agent ownership; users are gated by route admission plus the
  // session write and task ownership checks below.
  if (principal.kind !== "user") {
    const attach = can({
      principal,
      verb: "task.parent.attach",
      resource: {
        kind: "task",
        taskId: parentTask.id,
        requestedByUserId: parentTask.requestedByUserId,
        creatorAgentId: parentTask.creatorAgentId,
        agentId: parentTask.agentId,
      },
      source: "http",
    });
    if (!attach.allow) {
      jsonError(res, `You don't have context for parent task ${parentTask.id}.`, 403);
      return true;
    }
  }
  if (!(await hasSessionWrite(req, myAgentId, parentTask.id))) {
    jsonError(res, SESSION_WRITE_DENIED, 403);
    return true;
  }
  if (await deniesNonOwnerTaskWrite(req, parentTask)) {
    jsonError(res, NOT_YOUR_TASK_DENIED, 403);
    return true;
  }
  return false;
}

/**
 * Why the request may not share a session with `userIds`, or null. Sharing is
 * a dashboard action of the session's owner, or of the operator key itself:
 * never of an agent. A null `root` is a session this request starts, so its
 * sender owns it. A create and a steer are admitted on other verbs, so this is
 * where a role without `session.share` is refused.
 */
export async function sessionShareDenial(
  req: IncomingMessage,
  myAgentId: string | undefined,
  root: SessionRoot | null,
  userIds: readonly string[],
): Promise<{ status: 400 | 403; error: string } | null> {
  const principal = await agentFirstPrincipal(req, myAgentId);
  const allowed = can({
    principal,
    verb: "session.share",
    resource: { kind: "none" },
    source: "http",
  }).allow;
  if (!allowed) {
    const error =
      principal.kind === "user"
        ? "Your role can't share sessions"
        : "Only the session owner can share it";
    return { status: 403, error };
  }
  const actor = await resolveSessionActor(req, myAgentId);
  if (actor.kind === "user" && root?.requestedByUserId && root.requestedByUserId !== actor.userId) {
    return { status: 403, error: "Only the session owner can share it" };
  }
  for (const userId of new Set(userIds)) {
    if (!(await findUserById(userId))) return { status: 400, error: `Unknown user ${userId}` };
  }
  return null;
}

/**
 * The denial for an actor lacking `needed` access to the session holding
 * `taskId`, or null. An unknown task passes, so the handler still answers 404.
 */
async function denialFor(
  actor: SessionActor,
  taskId: string,
  needed: "read" | "write",
): Promise<string | null> {
  if (actor.kind === "bypass") return null;
  const root = await getSessionRoot(taskId);
  if (!root) return null;
  const access = withReadAll(actor, await sessionAccessForRoot(actor.userId, root));
  if (hasSessionAccess(access, needed)) return null;
  return needed === "read" ? SESSION_READ_DENIED : SESSION_WRITE_DENIED;
}

export const SESSION_AGENT_WIDE_DENIED =
  "This changes sessions across a whole agent. Only the agent or the operator can call it.";

/**
 * Enforces a route's path session posture (`taskParam`, `steeringParam`,
 * `activeSessionParam`, `agentWide`) before any handler runs: a GET needs read
 * access, every other method write access.
 */
export async function pathSessionDenial(
  req: IncomingMessage,
  myAgentId: string | undefined,
  def: RouteDef,
  pathSegments: string[],
): Promise<string | null> {
  const posture = def.session;
  if (!posture || "bodyTaskIds" in posture || "none" in posture) return null;
  const actor = await resolveSessionActor(req, myAgentId);
  if (actor.kind === "bypass") return null;
  if ("agentWide" in posture) return SESSION_AGENT_WIDE_DENIED;
  const needed = def.method === "get" ? "read" : "write";
  const params = routePathParams(def, pathSegments);
  let taskId: string | undefined;
  if ("taskParam" in posture) {
    taskId = params[posture.taskParam];
  } else if ("steeringParam" in posture) {
    const message = await getSteeringMessageById(params[posture.steeringParam] ?? "");
    taskId = message?.taskId;
  } else {
    const row = await getActiveSessionById(params[posture.activeSessionParam] ?? "");
    // An unknown row passes so the handler answers; a row with no task is the agent's own.
    if (!row) return null;
    if (!row.taskId) return needed === "read" ? SESSION_READ_DENIED : SESSION_WRITE_DENIED;
    taskId = row.taskId;
  }
  if (!taskId) return null;
  return denialFor(actor, taskId, needed);
}

/** Enforces a `bodyTaskIds` posture: every task the body names needs write access. */
export async function bodySessionDenial(
  req: IncomingMessage,
  taskIds: readonly unknown[],
): Promise<string | null> {
  const ids = [...new Set(taskIds.filter((id): id is string => typeof id === "string" && !!id))];
  if (ids.length === 0) return null;
  const actor = await resolveSessionActor(req, headerAgentId(req));
  for (const id of ids) {
    const denial = await denialFor(actor, id, "write");
    if (denial) return denial;
  }
  return null;
}

export function headerAgentId(req: IncomingMessage): string | undefined {
  const header = req.headers["x-agent-id"];
  return Array.isArray(header) ? header[0] : header;
}

export const USER_AGENT_HEADER_DENIED =
  "A user token cannot act as an agent. Drop X-Agent-ID, or call with the agent's own credential.";

/**
 * Refuses a user or guest token that claims agent identity: any X-Agent-ID,
 * and the agent MCP transport at all (`/mcp-user` is the user transport).
 * Runs once in `handleCore`, before any handler reads or changes state. A
 * route that sets `auth.userNamesAgent` (the dashboard script playground)
 * admits the pair for a user holding `agent.act.any`, an authorization of the
 * user, never of the named agent.
 */
export async function userAgentIdentityDenial(
  req: IncomingMessage,
  def: RouteDef | undefined,
  pathSegments: string[],
): Promise<string | null> {
  const auth = getRequestAuth(req);
  if (auth?.kind !== "user" && auth?.kind !== "guest") return null;
  if (pathSegments.length === 1 && pathSegments[0] === "mcp") return USER_AGENT_HEADER_DENIED;
  if (req.headers["x-agent-id"] === undefined) return null;
  const userId = authUserId(auth);
  if (userId && def?.auth?.userNamesAgent) {
    if (!isRbacEnabled()) return null;
    const grant = await getUserGrant(userId);
    if (grant.grantsAll || grant.verbs.has("agent.act.any")) return null;
  }
  return USER_AGENT_HEADER_DENIED;
}

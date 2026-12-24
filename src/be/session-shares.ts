import type { SessionShareRow, TaskAncestorRow } from "@desplega/storage";
import type { TaskSlackParticipants } from "../types";
import { userHoldsExplicitVerb } from "./rbac-roles";
import { getStorage } from "./storage";

const sessionsRepo = () => getStorage().repos.sessions;

/**
 * Session sharing store. A session is a root task (`parentTaskId IS NULL`) and
 * its descendants; its owner is the root's `requestedByUserId`.
 *
 * Rows in `session_shares` are never deleted. Revoking sets `revokedAt`, and an
 * access change revokes the active row and inserts a new one in the same
 * transaction, so the rows for a root are its full share history.
 */

export type SessionShareAccess = "read" | "write";
export type SessionAccess = "owner" | SessionShareAccess | "none";
export type SessionEveryoneAccess = SessionShareAccess | "none";

export type { SessionShareRow };

/**
 * `scheduleId` is set when a schedule fired the root task. Such a session is
 * readable by every user, the same as the schedule itself.
 */
export type SessionRoot = {
  id: string;
  requestedByUserId: string | null;
  scheduleId?: string | null;
};

export type SessionSharesState = {
  everyone: SessionEveryoneAccess;
  users: { userId: string; access: SessionShareAccess; createdAt: string }[];
};

export type DesiredSessionShares = {
  everyone: SessionEveryoneAccess;
  users: { userId: string; access: SessionShareAccess }[];
};

const RANK: Record<SessionAccess, number> = { none: 0, read: 1, write: 2, owner: 3 };

/** True when `access` grants at least `needed`. */
export function hasSessionAccess(access: SessionAccess, needed: SessionAccess): boolean {
  return RANK[access] >= RANK[needed];
}

/**
 * The session root of any task: walk `parentTaskId` up to the topmost task
 * that still exists. No depth cap, so a chain of any length resolves to its
 * actual root; a corrupt parent cycle has no top and resolves to null.
 */
export async function getSessionRoot(taskId: string): Promise<SessionRoot | null> {
  return (await getSessionRoots([taskId])).get(taskId) ?? null;
}

const ROOT_LOOKUP_CHUNK = 500;

/** `getSessionRoot` for many tasks; unknown tasks and tasks in a cycle are absent. */
export async function getSessionRoots(taskIds: string[]): Promise<Map<string, SessionRoot>> {
  const ids = [...new Set(taskIds)];
  // Every ancestor once (`UNION` drops revisits, which also ends a cycle),
  // then resolve each chain in memory: linear in the tasks involved.
  const tasks = new Map<string, TaskAncestorRow>();
  for (let start = 0; start < ids.length; start += ROOT_LOOKUP_CHUNK) {
    const chunk = ids.slice(start, start + ROOT_LOOKUP_CHUNK).filter((id) => !tasks.has(id));
    if (chunk.length === 0) continue;
    const rows = await sessionsRepo().listTaskAncestors(chunk);
    for (const row of rows) tasks.set(row.id, row);
  }

  const resolved = new Map<string, SessionRoot | null>();
  const rootOf = (taskId: string): SessionRoot | null => {
    const path: string[] = [];
    const onPath = new Set<string>();
    let current = tasks.get(taskId);
    let root: SessionRoot | null = null;
    while (current) {
      const known = resolved.get(current.id);
      if (known !== undefined) {
        root = known;
        break;
      }
      if (onPath.has(current.id)) break;
      path.push(current.id);
      onPath.add(current.id);
      const parent = current.parentTaskId ? tasks.get(current.parentTaskId) : undefined;
      if (!parent) {
        root = {
          id: current.id,
          requestedByUserId: current.requestedByUserId,
          scheduleId: current.scheduleId,
        };
        break;
      }
      current = parent;
    }
    for (const id of path) resolved.set(id, root);
    return root;
  };

  const roots = new Map<string, SessionRoot>();
  for (const id of ids) {
    const root = rootOf(id);
    if (root) roots.set(id, root);
  }
  return roots;
}

/**
 * What `actingUserId` may do in the session rooted at `root`.
 *
 * - `owner` for the root's requester, and for every user when the root has no
 *   owner (Slack sessions stay open, as before sharing existed).
 * - Otherwise the best active share naming the user or everyone. A schedule
 *   session (the root has a `scheduleId`) is at least `read` for every user:
 *   the scheduler names the schedule's creator as the requester, but the
 *   schedule and its tasks are visible to all. Any other root with no rows is
 *   private to its owner (`none`).
 *
 * A null `actingUserId` is a viewer with no user (a guest page session): it
 * gets ownerless roots and everyone shares only. Callers that act for no user
 * (agents, operator-key calls with no picked dashboard user) skip this check
 * entirely; see `resolveSessionActor`.
 */
export async function sessionAccessForRoot(
  actingUserId: string | null,
  root: SessionRoot,
): Promise<SessionAccess> {
  if (!root.requestedByUserId) return "owner";
  if (actingUserId && root.requestedByUserId === actingUserId) return "owner";
  const rows = await sessionsRepo().listShareAccess(root.id, actingUserId);
  if (rows.some((row) => row.access === "write")) return "write";
  return rows.length > 0 || root.scheduleId ? "read" : "none";
}

/** `sessionAccessForRoot` for any task in the session; `none` for an unknown task. */
export async function sessionAccess(
  actingUserId: string | null,
  taskId: string,
): Promise<SessionAccess> {
  const root = await getSessionRoot(taskId);
  return root ? sessionAccessForRoot(actingUserId, root) : "none";
}

export async function listActiveSessionShares(rootTaskId: string): Promise<SessionShareRow[]> {
  return sessionsRepo().listActiveShares(rootTaskId);
}

/** Every row for a root, revoked ones included, oldest first. */
export async function listSessionShareHistory(rootTaskId: string): Promise<SessionShareRow[]> {
  return sessionsRepo().listShareHistory(rootTaskId);
}

export function toSessionSharesState(rows: SessionShareRow[]): SessionSharesState {
  const everyone = rows.find((row) => row.userId === null);
  return {
    everyone: everyone?.access ?? "none",
    users: rows
      .filter((row) => row.userId !== null)
      .map((row) => ({ userId: row.userId!, access: row.access, createdAt: row.createdAt })),
  };
}

/** Named people listed for one session; the rest are counted in `more`. */
export const SESSION_PEOPLE_CAP = 10;

export type SessionPeople = {
  /**
   * The sender of this task first, then the owner, then write, then read.
   * `none` is a sender with no access to the session now (a share revoked
   * after they asked): listed for attribution, not part of the audience.
   */
  people: { userId: string; access: "owner" | SessionShareAccess | "none"; newest?: boolean }[];
  more: number;
  /** Access every user has, when the session is open past the named people. */
  everyone?: SessionShareAccess;
};

/**
 * The people of the session a task belongs to: its owner, the users it is
 * shared with, and the task's requester. Each person carries the strongest
 * access that applies to them, the same as `sessionAccessForRoot`. Null when
 * the session names one person and is open to nobody else.
 */
export async function listSessionPeople(task: {
  id: string;
  requestedByUserId?: string | null;
}): Promise<SessionPeople | null> {
  const root = await getSessionRoot(task.id);
  if (!root) return null;
  const newest = task.requestedByUserId ?? undefined;
  if (!root.requestedByUserId) {
    // No owner: every user is an owner of the session, so it is open to all of them.
    return newest
      ? { people: [{ userId: newest, access: "owner", newest: true }], more: 0, everyone: "write" }
      : null;
  }
  const shares = toSessionSharesState(await listActiveSessionShares(root.id));
  const everyone =
    shares.everyone !== "none" ? shares.everyone : root.scheduleId ? "read" : undefined;
  const access = new Map<string, "owner" | SessionShareAccess | "none">();
  for (const share of shares.users) {
    const best = share.access === "write" || everyone === "write" ? "write" : "read";
    if (access.get(share.userId) !== "write") access.set(share.userId, best);
  }
  access.set(root.requestedByUserId, "owner");
  // A share can end before the claim. The sender then holds what every user holds, or
  // read through a role that reads every session (the auditor), else nothing.
  if (newest && !access.has(newest)) {
    const readsAll = !everyone && (await userHoldsExplicitVerb(newest, "session.read.all"));
    access.set(newest, everyone ?? (readsAll ? "read" : "none"));
  }
  const rank = { owner: 0, write: 1, read: 2, none: 3 } as const;
  const ids = [...access.keys()]
    .filter((userId) => userId !== newest)
    .sort((a, b) => rank[access.get(a) ?? "none"] - rank[access.get(b) ?? "none"]);
  if (newest) ids.unshift(newest);
  if (ids.length < 2 && !everyone) return null;
  return {
    people: ids.slice(0, SESSION_PEOPLE_CAP).map((userId) => ({
      userId,
      access: access.get(userId) ?? "none",
      ...(userId === newest && { newest: true }),
    })),
    more: Math.max(0, ids.length - SESSION_PEOPLE_CAP),
    ...(everyone && { everyone }),
  };
}

/**
 * Make the active shares of `root` equal `desired`, in one write transaction.
 * A target whose access changes has its active row revoked and a new row
 * inserted; a target no longer listed is revoked; nothing is deleted or
 * updated in place apart from revocation. The owner is never stored.
 */
export async function setSessionShares(
  root: SessionRoot,
  desired: DesiredSessionShares,
  actorUserId: string | null,
): Promise<SessionSharesState> {
  const want = new Map<string, SessionShareAccess>();
  if (desired.everyone !== "none") want.set("*", desired.everyone);
  for (const user of desired.users) {
    if (user.userId !== root.requestedByUserId) want.set(user.userId, user.access);
  }

  return getStorage().transaction(async () => {
    const now = new Date().toISOString();
    const active = await sessionsRepo().listActiveShares(root.id);
    const kept = new Set<string>();
    for (const row of active) {
      const target = row.userId ?? "*";
      if (want.get(target) === row.access) {
        kept.add(target);
        continue;
      }
      await sessionsRepo().revokeShare(row.id, now, actorUserId);
    }
    for (const [target, access] of want) {
      if (kept.has(target)) continue;
      await sessionsRepo().insertShare({
        id: crypto.randomUUID(),
        rootTaskId: root.id,
        userId: target === "*" ? null : target,
        access,
        createdAt: now,
        actor: actorUserId,
      });
    }
    const rows = await sessionsRepo().listActiveShares(root.id);
    return toSessionSharesState(rows);
  });
}

/**
 * Share a session that came from a Slack thread with the people who posted in
 * that thread: internal, registered users only (never external, unknown or
 * unlinked senders). Write access, so they can view and follow up, the same
 * as a manual share. A user with any share row for the root is skipped: a
 * revoked row means someone took the access away by hand, an active one
 * already grants what the owner chose. Writes no read state and sends no
 * notification. An ownerless root is already open to everyone.
 *
 * shortcut: covers the listed participants only (`SLACK_PARTICIPANT_CAP`), not
 * the `more` count past the cap; resolve those ids too if big threads need it.
 */
export async function autoShareSlackSession(
  taskId: string,
  participants: TaskSlackParticipants,
): Promise<void> {
  const userIds = new Set(
    participants.people.flatMap((person) =>
      person.userId && person.trust === "internal" ? [person.userId] : [],
    ),
  );
  if (userIds.size === 0) return;
  const root = await getSessionRoot(taskId);
  if (!root?.requestedByUserId) return;
  userIds.delete(root.requestedByUserId);
  if (userIds.size === 0) return;
  await getStorage().transaction(async () => {
    const known = new Set(
      (await sessionsRepo().listShareHistory(root.id)).map((row) => row.userId),
    );
    const now = new Date().toISOString();
    for (const userId of userIds) {
      if (known.has(userId)) continue;
      await sessionsRepo().insertShare({
        id: crypto.randomUUID(),
        rootTaskId: root.id,
        userId,
        access: "write",
        createdAt: now,
        actor: null,
      });
    }
  });
}

/**
 * Give `userIds` edit access to the session holding `taskId`: the people its
 * owner names in a message. Additive: access only goes up, and a share that
 * was revoked comes back, because naming the person is explicit. Call it in
 * the transaction that writes the message, so neither exists without the
 * other. Sends no notification.
 *
 * `actorUserId` is the sender, null for the operator key. A root they do not
 * own stays as it is: `sessionShareDenial` refuses that send, except when task
 * dedup answers a create with someone else's task.
 */
export async function shareSessionWithUsers(
  taskId: string,
  userIds: readonly string[],
  actorUserId: string | null,
): Promise<void> {
  if (userIds.length === 0) return;
  const root = await getSessionRoot(taskId);
  // An ownerless root is already open to everyone.
  if (!root?.requestedByUserId) return;
  if (actorUserId && root.requestedByUserId !== actorUserId) return;
  const now = new Date().toISOString();
  const active = await sessionsRepo().listActiveShares(root.id);
  for (const userId of new Set(userIds)) {
    if (hasSessionAccess(await sessionAccessForRoot(userId, root), "write")) continue;
    const readShare = active.find((row) => row.userId === userId);
    if (readShare) await sessionsRepo().revokeShare(readShare.id, now, actorUserId);
    await sessionsRepo().insertShare({
      id: crypto.randomUUID(),
      rootTaskId: root.id,
      userId,
      access: "write",
      createdAt: now,
      actor: actorUserId,
    });
  }
}

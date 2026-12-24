// Session sharing: version gates and the pure share-state helpers behind the
// Share dialog and the read-only composer.
//
// Relative imports only: `bun:test` runs this from the repo root.

import type {
  SessionAccess,
  SessionEveryoneAccess,
  SessionShareAccess,
  SessionShares,
  SessionSharesInput,
} from "../api/types";

/**
 * `GET`/`PUT /api/sessions/:id/shares`, `access`/`owner` on session detail,
 * and `scope` on the list ship after 2.3.0. Older servers 404 the shares
 * route, so the UI also treats that 404 as "unsupported".
 */
export const SESSION_SHARING_MIN_VERSION = "2.3.1";

/** `presence:session:<rootTaskId>` rooms and the Comb-independent ticket route. */
export const SESSION_PRESENCE_MIN_VERSION = "2.3.1";

/** `shareWithUserIds` on a create and a steer. Older servers drop it without an error. */
export const SESSION_MENTION_SHARE_MIN_VERSION = "2.24.1";

/**
 * Whether the composer is read-only. Only an explicit `read` locks it: a
 * missing `access` (older servers) keeps today's composer.
 */
export function isReadOnlyAccess(access: SessionAccess | undefined): boolean {
  return access === "read";
}

/** The person-row choices in the Share dialog. */
export type PersonShareChoice = SessionShareAccess | "remove";

/** Body for the `PUT` that applies one change to the current shares. */
export function sharesInput(shares: SessionShares): SessionSharesInput {
  return {
    everyone: shares.everyone,
    users: shares.users.map(({ userId, access }) => ({ userId, access })),
  };
}

/** Add a person at "Can view". Adding the owner or someone already added changes nothing. */
export function addPerson(
  shares: SessionShares,
  userId: string,
  ownerId: string | null | undefined,
): SessionShares {
  if (userId === ownerId || shares.users.some((u) => u.userId === userId)) return shares;
  return { ...shares, users: [...shares.users, { userId, access: "read" }] };
}

/** Change a person's access, or remove them (the server revokes their share). */
export function setPerson(
  shares: SessionShares,
  userId: string,
  choice: PersonShareChoice,
): SessionShares {
  if (choice === "remove") {
    return { ...shares, users: shares.users.filter((u) => u.userId !== userId) };
  }
  return {
    ...shares,
    users: shares.users.map((u) => (u.userId === userId ? { ...u, access: choice } : u)),
  };
}

export function setEveryone(shares: SessionShares, everyone: SessionEveryoneAccess): SessionShares {
  return { ...shares, everyone };
}

/** The session a message goes to. A new one is its sender's, with no shares. */
export interface MentionSession {
  /** Null: ownerless, already open to everyone. */
  ownerId: string | null;
  shares: Pick<SessionShares, "everyone" | "users">;
}

const names = (people: { name: string }[]) =>
  new Intl.ListFormat("en").format(people.map((person) => person.name));

/**
 * What sending does for the people a message names: who gets edit access, and
 * the line the composer shows about it before the send. The server applies the
 * same rules to `shareWith` (`sessionShareDenial`, `shareSessionWithUsers`).
 */
export function mentionAccess({
  people,
  picked,
  session: { ownerId, shares },
  viewerId,
  mayShare,
}: {
  people: { id: string; name: string }[];
  /** The people chosen from the "@" list. A link that was pasted is not a choice to share. */
  picked: readonly string[];
  session: MentionSession;
  viewerId: string | null;
  /** The viewer's role holds `session.share`. */
  mayShare: boolean;
}): { shareWith: string[]; notice: string | null } {
  if (!ownerId) return { shareWith: [], notice: null };
  const access = (id: string) =>
    id === ownerId
      ? "write"
      : shares.everyone === "write"
        ? "write"
        : (shares.users.find((user) => user.userId === id)?.access ?? shares.everyone);
  const isOwner = viewerId === ownerId;
  const gains = people.filter(
    ({ id }) => isOwner && mayShare && picked.includes(id) && access(id) !== "write",
  );
  const lockedOut = people.filter(
    (person) => access(person.id) === "none" && !gains.includes(person),
  );
  const notice = [
    gains.length > 0 && `${names(gains)} will get edit access when you send.`,
    lockedOut.length > 0 &&
      `${names(lockedOut)} won't get access. ${
        !isOwner
          ? "Only the session owner can share it."
          : mayShare
            ? "Pick a name from the @ list to share."
            : "Your role can't share sessions."
      }`,
  ]
    .filter(Boolean)
    .join(" ");
  return { shareWith: gains.map((person) => person.id), notice: notice || null };
}

export const EVERYONE_OPTIONS: {
  value: SessionEveryoneAccess;
  label: string;
  description: string;
}[] = [
  { value: "none", label: "Private", description: "Only people added can open it." },
  { value: "read", label: "Everyone can view", description: "Anyone on this swarm can open it." },
  {
    value: "write",
    label: "Everyone can edit",
    description: "Anyone on this swarm can open it and send messages.",
  },
];

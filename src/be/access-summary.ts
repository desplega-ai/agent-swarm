import { AREAS, type AreaId, deriveLevels, type Level } from "../rbac/permission-areas";
import type { PermissionVerb } from "../rbac/permissions";
import type { User } from "../types";
import { getUserById } from "./db";
import type { IdentityResolution } from "./identity";
import { getUserAccess, OPERATOR_GRANTED_VERBS, type UserAccess } from "./rbac-roles";

/**
 * What a group of people may all do, for the task prompt and the `user-roles`
 * tool. Role names alone mislead: an admin and a viewer share no role name,
 * but they share the viewer's access.
 */
export type AccessPerson = {
  name: string;
  /** External or unknown sender: holds no access, whatever roles a linked user has. */
  untrusted?: boolean;
  /** Suspended, invited or merged: the roles stay assigned, but the person cannot sign in. */
  inactive?: boolean;
  /** Absent for a person with no user. */
  access?: UserAccess;
};

export type CommonAccess =
  | { kind: "none"; reason: "untrusted" }
  | { kind: "none"; reason: "inactive" | "no_roles"; name: string }
  /** People past the list (a capped thread, a session open to every user). */
  | { kind: "unknown" }
  | { kind: "shared"; roles: string[] }
  | { kind: "lowest"; name: string; roles: string[] }
  | { kind: "mixed" };

/**
 * A name or title as one bounded line. People set these (a Slack display name,
 * an email sender name), so a line break in one must not start a prompt line.
 */
export function oneLine(text: string, max = 60): string {
  return text
    .replace(/[\s\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .trim()
    .slice(0, max);
}

/**
 * The operator marked this person as outside the company
 * (`users.metadata.audience`), the same override that Slack trust reads.
 */
export function isExternalAudience(user: Pick<User, "metadata"> | null | undefined): boolean {
  return (user?.metadata as { audience?: unknown } | undefined)?.audience === "external";
}

/** Whether the person can sign in. Roles of a person who cannot are not usable. */
export function isActiveUser(user: Pick<User, "status" | "mergedIntoUserId">): boolean {
  return user.status === "active" && !user.mergedIntoUserId;
}

/**
 * The user a displayed identity name comes from: the identity's current link.
 * A task stores the user at ingestion, and a relink before the claim would
 * otherwise pair one person's name with another person's roles.
 */
export async function identityUser(
  identity: IdentityResolution,
  stored: User | null | undefined,
): Promise<User | undefined> {
  if (identity.status !== "resolved") return undefined;
  if (stored?.id === identity.userId) return stored;
  return (await getUserById(identity.userId)) ?? undefined;
}

/**
 * The user a Slack or chat person's row describes, and the name to show for them.
 * `requester` is set for the trusted newest sender whose stored user is the
 * task's requester: that person is the requester of record, the user the
 * Requester Profile describes, so the row, the profile and the tool agree also
 * after a relink. Every other person is the identity's current user. A child
 * task inherits its parent's rows and can have another requester (a dashboard
 * follow-up on a Slack task): the newest row then stays the Slack sender.
 */
export async function identityRowUser(args: {
  identity: IdentityResolution;
  stored: User | null | undefined;
  requester?: User | null;
}): Promise<{ user?: User; name?: string }> {
  const { identity, stored, requester } = args;
  if (identity.status !== "resolved") return {};
  if (requester) {
    return {
      user: requester,
      name: identity.userId === requester.id ? identity.name : requester.name,
    };
  }
  const user = await identityUser(identity, stored);
  return { ...(user && { user }), name: identity.name };
}

/** A person's access for the summaries. No user or an untrusted person: no access. */
export async function describeAccess(
  user: User | null | undefined,
  untrusted = false,
): Promise<{ access?: UserAccess; inactive: boolean }> {
  if (!user || untrusted) return { inactive: false };
  return { access: await getUserAccess(user.id), inactive: !isActiveUser(user) };
}

function holdsVerb(access: UserAccess, verb: PermissionVerb): boolean {
  // A grant-all role does not carry the operator-granted verbs (admission rule).
  return access.verbs.has(verb) || (access.grantsAll && !OPERATOR_GRANTED_VERBS.includes(verb));
}

/** Whether `outer` may do everything `inner` may do. */
export function accessWithin(inner: UserAccess, outer: UserAccess): boolean {
  if (inner.grantsAll && !outer.grantsAll) return false;
  for (const verb of inner.verbs) {
    if (!holdsVerb(outer, verb)) return false;
  }
  const pages = new Set(outer.sections);
  return inner.sections.every((page) => pages.has(page));
}

export function commonAccess(people: AccessPerson[], opts: { open?: boolean } = {}): CommonAccess {
  if (people.some((person) => person.untrusted)) return { kind: "none", reason: "untrusted" };
  const inactive = people.find((person) => person.inactive);
  if (inactive) return { kind: "none", reason: "inactive", name: inactive.name };
  const empty = people.find((person) => !person.access || person.access.roles.length === 0);
  if (empty) return { kind: "none", reason: "no_roles", name: empty.name };
  if (opts.open) return { kind: "unknown" };
  const held = people as { name: string; access: UserAccess }[];
  const [first] = held;
  if (!first) return { kind: "unknown" };
  const key = (access: UserAccess) => access.roles.join("\n");
  if (held.every((person) => key(person.access) === key(first.access))) {
    return { kind: "shared", roles: first.access.roles };
  }
  const lowest = held.find((person) =>
    held.every((other) => accessWithin(person.access, other.access)),
  );
  return lowest
    ? { kind: "lowest", name: lowest.name, roles: lowest.access.roles }
    : { kind: "mixed" };
}

/** The text after `Common access: ` in the task prompt. One line, no final period. */
export function commonAccessText(common: CommonAccess): string {
  switch (common.kind) {
    case "none":
      return common.reason === "untrusted"
        ? "none, an untrusted person is present"
        : common.reason === "inactive"
          ? `none, ${oneLine(common.name)} cannot sign in`
          : `none, ${oneLine(common.name)} holds no role`;
    case "unknown":
      return "unknown, not every person is listed here";
    case "shared":
      return `${common.roles.join(", ")} (all)`;
    case "lowest":
      return `same as ${oneLine(common.name)} (${common.roles.join(", ")})`;
    case "mixed":
      return "mixed, no person's access is inside all the others";
  }
}

export type AreaAccess = {
  id: AreaId;
  label: string;
  level: Level;
  levelLabel: string;
  /**
   * View verbs of the area that the level does not carry. The level follows
   * the dashboard pages, so the built-in viewer is at View for Apps with
   * `app.use` missing: they read apps and cannot use them.
   */
  missing?: PermissionVerb[];
};

type Area = (typeof AREAS)[number];

const LEVEL_RANK: Record<Level, number> = { none: 0, view: 1, manage: 2 };

function areaAccess(area: Area, level: Level, missing: PermissionVerb[] = []): AreaAccess {
  // The area's own View label (Apps: "Use") holds only with every view verb.
  const viewLabel =
    missing.length === 0 && "viewLabel" in area && area.viewLabel ? area.viewLabel : "View";
  const levelLabel = level === "none" ? "None" : level === "view" ? viewLabel : "Manage";
  return {
    id: area.id,
    label: area.label,
    level,
    levelLabel,
    ...(level !== "none" && missing.length > 0 && { missing }),
  };
}

/** A person's level in each permission area. */
export function accessAreas(access: UserAccess): AreaAccess[] {
  if (access.grantsAll) return AREAS.map((area) => areaAccess(area, area.levels.at(-1) ?? "none"));
  const levels = deriveLevels(access.verbs, access.sections);
  return AREAS.map((area) =>
    areaAccess(
      area,
      levels[area.id],
      area.viewVerbs.filter((verb) => !access.verbs.has(verb)),
    ),
  );
}

/** The lowest level in each area across `people`; every area is `none` for an empty list. */
export function lowestAreas(people: AreaAccess[][]): AreaAccess[] {
  return AREAS.map((area) => {
    const entries = people.map((areas) => areas.find((entry) => entry.id === area.id));
    const lowest = entries.reduce<Level>(
      (min, entry) => {
        const level = entry?.level ?? "none";
        return LEVEL_RANK[level] < LEVEL_RANK[min] ? level : min;
      },
      people.length > 0 ? "manage" : "none",
    );
    const missing = [...new Set(entries.flatMap((entry) => entry?.missing ?? []))];
    return areaAccess(area, lowest, missing);
  });
}

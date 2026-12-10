import { AREAS, type AreaId, deriveLevels, type Level } from "../rbac/permission-areas";
import type { PermissionVerb } from "../rbac/permissions";
import { OPERATOR_GRANTED_VERBS, type UserAccess } from "./rbac-roles";

/**
 * What a group of people may all do, for the task prompt and the `user-roles`
 * tool. Role names alone mislead: an admin and a viewer share no role name,
 * but they share the viewer's access.
 */
export type AccessPerson = {
  name: string;
  /** External or unknown sender: holds no access, whatever roles a linked user has. */
  untrusted?: boolean;
  /** Absent for a person with no user. */
  access?: UserAccess;
};

export type CommonAccess =
  | { kind: "none"; reason: "untrusted" }
  | { kind: "none"; reason: "no_roles"; name: string }
  /** People past the list (a capped thread, a session open to every user). */
  | { kind: "unknown" }
  | { kind: "shared"; roles: string[] }
  | { kind: "lowest"; name: string; roles: string[] }
  | { kind: "mixed" };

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
  const listed = people.map((person) => ({ name: person.name, access: person.access }));
  const empty = listed.find((person) => !person.access || person.access.roles.length === 0);
  if (empty) return { kind: "none", reason: "no_roles", name: empty.name };
  if (opts.open) return { kind: "unknown" };
  const held = listed as { name: string; access: UserAccess }[];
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

/** The text after `Common access: ` in the task prompt. No final period. */
export function commonAccessText(common: CommonAccess): string {
  switch (common.kind) {
    case "none":
      return common.reason === "untrusted"
        ? "none, an untrusted person is present"
        : `none, ${common.name} holds no role`;
    case "unknown":
      return "unknown, not every person is listed here";
    case "shared":
      return `${common.roles.join(", ")} (all)`;
    case "lowest":
      return `same as ${common.name} (${common.roles.join(", ")})`;
    case "mixed":
      return "mixed, no person's access is inside all the others";
  }
}

export type AreaAccess = { id: AreaId; label: string; level: Level; levelLabel: string };

const LEVEL_RANK: Record<Level, number> = { none: 0, view: 1, manage: 2 };

function areaAccess(area: (typeof AREAS)[number], level: Level): AreaAccess {
  const viewLabel = "viewLabel" in area && area.viewLabel ? area.viewLabel : "View";
  const levelLabel = level === "none" ? "None" : level === "view" ? viewLabel : "Manage";
  return { id: area.id, label: area.label, level, levelLabel };
}

/** A person's level in each permission area. */
export function accessAreas(access: UserAccess): AreaAccess[] {
  const levels = deriveLevels(access.verbs, access.sections);
  return AREAS.map((area) =>
    areaAccess(area, access.grantsAll ? (area.levels.at(-1) ?? "none") : levels[area.id]),
  );
}

/** The lowest level in each area across `people`; every area is `none` for an empty list. */
export function lowestAreas(people: AreaAccess[][]): AreaAccess[] {
  return AREAS.map((area) => {
    const levels = people.map((areas) => areas.find((entry) => entry.id === area.id)?.level);
    const lowest = levels.reduce<Level>(
      (min, level) => (LEVEL_RANK[level ?? "none"] < LEVEL_RANK[min] ? (level ?? "none") : min),
      people.length > 0 ? "manage" : "none",
    );
    return areaAccess(area, lowest);
  });
}

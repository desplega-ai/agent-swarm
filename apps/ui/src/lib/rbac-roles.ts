// Relative imports only: root-run tests load this file through `app/routes.tsx`
// and cannot resolve the `@/` alias.
import type { RbacArea, RbacLevel, RbacRole, RbacRolesResponse } from "../api/types";

/** First API release with role writes, the area catalog, and page lists on roles. */
export const RBAC_ROLES_MIN_VERSION = "2.16.4";

export const ROLES_PATH = "/settings/roles";

/** The config key of the main role for people created outside invites. Unset means admin. */
export const DEFAULT_ROLE_KEY = "RBAC_DEFAULT_ROLE";

/** A cached or development API response without the area catalog. */
export const MISSING_CATALOG = "The API sent no permission areas.";

/** What the role editor edits: a level per area, and the pages the role shows. */
export interface RoleAccess {
  levels: Record<string, RbacLevel>;
  sections: string[];
}

/**
 * Builds access from the catalog, in catalog order. An area without a level it
 * offers is "none", and only an enabled area keeps pages, so the API accepts
 * the result as long as every enabled area has a page (`hasNoPage`).
 */
function buildAccess(
  areas: RbacArea[],
  levels: Record<string, RbacLevel | undefined>,
  shows: (page: string, area: RbacArea) => boolean,
): RoleAccess {
  const access: RoleAccess = { levels: {}, sections: [] };
  for (const area of areas) {
    const wanted = levels[area.id];
    const level = wanted && area.levels.includes(wanted) ? wanted : "none";
    access.levels[area.id] = level;
    if (level === "none") continue;
    access.sections.push(...area.pages.filter((page) => shows(page, area)));
  }
  return access;
}

export function accessFromRole(role: RbacRole, areas: RbacArea[]): RoleAccess {
  return buildAccess(areas, role.areas ?? {}, (page) => role.sections.includes(page));
}

/** Enabling an area shows all its pages. A change between levels keeps the page choice. */
export function setAreaLevel(
  access: RoleAccess,
  areas: RbacArea[],
  areaId: string,
  level: RbacLevel,
): RoleAccess {
  const enabled = access.levels[areaId] === "none";
  return buildAccess(
    areas,
    { ...access.levels, [areaId]: level },
    (page, area) => (enabled && area.id === areaId) || access.sections.includes(page),
  );
}

export function setPageShown(
  access: RoleAccess,
  areas: RbacArea[],
  page: string,
  shown: boolean,
): RoleAccess {
  return buildAccess(areas, access.levels, (candidate) =>
    candidate === page ? shown : access.sections.includes(candidate),
  );
}

/** The API refuses an enabled area without a page. */
export function hasNoPage(access: RoleAccess, area: RbacArea): boolean {
  return (
    access.levels[area.id] !== "none" && !area.pages.some((page) => access.sections.includes(page))
  );
}

export interface RolePreset {
  id: string;
  label: string;
  levels: Record<string, RbacLevel>;
  /** Pages per area, for an area that does not show all of its pages. */
  pages?: Record<string, string[]>;
}

// The built-in requester and viewer show these three areas' pages without a
// level. A custom role cannot: a page needs its area at View or higher.
const EVERYDAY_VIEW = { apps: "view", approvals: "view", "agents-runtime": "view" } as const;
const AGENTS_ONLY = { "agents-runtime": ["agents"] };

const REQUESTER_LEVELS = {
  "sessions-tasks": "manage",
  files: "manage",
  pages: "view",
  ...EVERYDAY_VIEW,
} as const;

const BUILDER_LEVELS = {
  ...REQUESTER_LEVELS,
  apps: "manage",
  automations: "manage",
  skills: "manage",
  scripts: "manage",
  memory: "manage",
} as const;

export const BLANK_PRESET: RolePreset = { id: "blank", label: "Blank", levels: {} };

/** Starting points for a new role. They only fill in the grid. */
export const ROLE_PRESETS: readonly RolePreset[] = [
  {
    id: "sessions-only",
    label: "Sessions only",
    levels: { "sessions-tasks": "manage" },
    pages: { "sessions-tasks": ["sessions"] },
  },
  { id: "requester", label: "Requester", levels: REQUESTER_LEVELS, pages: AGENTS_ONLY },
  {
    id: "viewer",
    label: "Viewer",
    levels: { "sessions-tasks": "view", files: "view", pages: "view", ...EVERYDAY_VIEW },
    pages: AGENTS_ONLY,
  },
  { id: "builder", label: "Builder", levels: BUILDER_LEVELS, pages: AGENTS_ONLY },
  {
    id: "operator",
    label: "Operator",
    levels: {
      ...BUILDER_LEVELS,
      integrations: "manage",
      "agents-runtime": "manage",
      configuration: "manage",
      "usage-budgets": "manage",
    },
  },
  BLANK_PRESET,
];

/** The preset against the API's catalog: an area the API does not return is skipped. */
export function accessFromPreset(preset: RolePreset, areas: RbacArea[]): RoleAccess {
  return buildAccess(
    areas,
    preset.levels,
    (page, area) => preset.pages?.[area.id]?.includes(page) ?? true,
  );
}

/** "runtime-pools" reads "Runtime pools". */
export function pageLabel(page: string): string {
  if (page === "ai-providers") return "AI providers";
  const words = page.replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function pagesText(role: RbacRole): string {
  if (role.grantsAll) return "All pages";
  return `${role.sections.length} page${role.sections.length === 1 ? "" : "s"}`;
}

export function peopleText(count: number): string {
  return count === 1 ? "1 person" : `${count} people`;
}

const BUILTIN_MAIN_ROLES = ["admin", "requester", "viewer"];

/** The main roles to pick from: built-in ones from the most access to the least, then custom ones. */
export function mainRoles(roles: RbacRole[]): RbacRole[] {
  const rank = (role: RbacRole) =>
    role.isBuiltin ? BUILTIN_MAIN_ROLES.indexOf(role.name) : BUILTIN_MAIN_ROLES.length;
  return roles
    .filter((role) => role.primary)
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** Only the operator key may add this role (`OPERATOR_GRANTED_VERBS` on the API). */
export function isOperatorGranted(role: RbacRole): boolean {
  return role.verbs.includes("session.read.all");
}

/** One change to a person's roles: another main role, or one extra role on or off. */
export type RoleChange = { main: string } | { extra: string; on: boolean };

/** The role names after the change. Every other role the person holds stays. */
export function applyRoleChange(held: RbacRole[], change: RoleChange): string[] {
  const replaced = (role: RbacRole) =>
    "main" in change ? role.primary : role.name === change.extra;
  const names = held.filter((role) => !replaced(role)).map((role) => role.name);
  if ("main" in change) return [change.main, ...names];
  return change.on ? [...names, change.extra] : names;
}

interface InviteRoleSources {
  /** The version check: `useRolesGate`. */
  gate: { supported: boolean; pending: boolean; isError: boolean };
  /** The role list query, read when the form opens. */
  roles: { isFetchedAfterMount: boolean; isError: boolean; data: RbacRolesResponse | undefined };
}

/**
 * The role the invite form opens with. `null` while that is unknown: the form
 * waits, or with `pick` the admin chooses, because nothing confirms a default.
 * `listed` is empty when only the built-in roles are certain.
 */
export function inviteRoleChoice({ gate, roles }: InviteRoleSources): {
  preselected: string | null;
  pick: boolean;
  listed: RbacRole[];
} {
  const older = !gate.supported && !gate.isError && !gate.pending;
  // An API before 2.16.4 takes the built-in roles, and its dialog opened with Admin.
  if (older) return { preselected: "admin", pick: false, listed: [] };
  const data = roles.isFetchedAfterMount && !roles.isError ? roles.data : undefined;
  // While the version check fails, a role list that names the default tells the same.
  const supported = gate.supported || (gate.isError && !!data?.defaultRole);
  if (!supported || !data) {
    return { preselected: null, pick: roles.isFetchedAfterMount && !gate.pending, listed: [] };
  }
  const listed = mainRoles(data.roles);
  const name = data.defaultRole?.effective;
  const usable = name !== "admin" && listed.some((role) => role.name === name);
  return { preselected: usable && name ? name : "requester", pick: false, listed };
}

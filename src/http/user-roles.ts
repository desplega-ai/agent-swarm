/**
 * RBAC role assignment for people.
 *
 *   GET, POST /api/rbac/roles
 *   PATCH, DELETE /api/rbac/roles/:id
 *   GET /api/users/:id/roles
 *   PUT /api/users/:id/roles
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { getUserById } from "../be/db";
import {
  assertActorManagesRoles,
  BUILTIN_ROLES,
  describeDefaultRole,
  describeRbacRole,
  getDefaultRoleName,
  getUserGrant,
  InvalidRoleSetError,
  invalidateRoleHoldersAfterCommit,
  LastAdminError,
  listRbacRoles,
  OperatorGrantedRoleError,
  type RbacRoleCatalogEntry,
  RoleManagerChangedError,
  RolesChangedError,
  setUserRoles,
} from "../be/rbac-roles";
import { getStorage } from "../be/storage";
import { recordIdentityEvent, UserDeletingError } from "../be/users";
import { can, isRbacEnabled } from "../rbac";
import { AREAS, expandLevels, type Level } from "../rbac/permission-areas";
import { RoleNameSchema } from "../rbac/role-name";
import { DASHBOARD_SECTION_IDS, type DashboardSectionId } from "../rbac/sections";
import { RbacRoleSchema, UserRbacRolesSchema } from "../types";
import { getRequestAuth } from "../utils/request-auth-context";
import { getOperatorActor } from "./operator-actor";
import { agentFirstPrincipal, authUserId, rejectGuest, requireAuthKind } from "./request-principal";
import { route } from "./route-def";
import { jsonError } from "./utils";

const roleLevelSchema = z.enum(["none", "view", "manage"]);
const roleAreas = z.strictObject(
  Object.fromEntries(AREAS.map(({ id, levels }) => [id, z.enum(levels).optional()])),
);
const roleFields = z.strictObject({
  description: z.string().nullable().optional(),
  areas: roleAreas.optional(),
  sections: z.array(z.enum(DASHBOARD_SECTION_IDS)).optional(),
});
const roleIdParams = z.object({ id: z.string().min(1) });
const reservedRoleNames = new Set([
  ...BUILTIN_ROLES.map(({ name }) => name),
  "owner",
  "operator",
  "editor",
  "member",
  "guest",
]);
const areaCatalog = AREAS.map(({ id, label, pages, levels, viewLabel }) => ({
  id,
  label,
  pages: [...pages],
  levels: [...levels],
  viewLabel,
}));

const listRolesRoute = route({
  method: "get",
  path: "/api/rbac/roles",
  pattern: ["api", "rbac", "roles"],
  operationId: "rbac_listRoles",
  summary: "List RBAC roles with their verbs and dashboard sections",
  tags: ["Users"],
  responses: {
    200: {
      description: "Role catalog",
      schema: z.object({
        roles: z.array(RbacRoleSchema),
        areas: z.array(
          z.object({
            id: z.string(),
            label: z.string(),
            pages: z.array(z.string()),
            levels: z.array(roleLevelSchema),
            viewLabel: z.string().optional(),
          }),
        ),
        defaultRole: z
          .object({
            configured: z.string(),
            effective: z.string(),
            source: z.enum(["config", "env", "builtin"]),
          })
          .describe(
            "The role of people created outside invites. `effective` is viewer when the configured role does not exist or cannot be a default. A person still gets admin while no other active admin exists.",
          ),
      }),
    },
  },
});

const createRoleRoute = route({
  method: "post",
  path: "/api/rbac/roles",
  pattern: ["api", "rbac", "roles"],
  operationId: "rbac_createRole",
  summary: "Create a custom RBAC role",
  description:
    "Creates a main role with grants derived from area levels. Missing areas default to none. Missing sections default to all pages from enabled areas. When sections are supplied, each enabled area must retain at least one page.",
  tags: ["Users"],
  body: roleFields.extend({
    name: RoleNameSchema,
  }),
  responses: {
    201: { description: "The created role", schema: RbacRoleSchema },
    400: { description: "Invalid or reserved role name, area level or dashboard sections" },
    401: { description: "Unauthorized" },
    403: { description: "Role management requires the operator key or a grant-all user" },
    409: { description: "Role name already exists" },
  },
  rbac: { permission: "user.role.manage" },
});

const updateRoleRoute = route({
  method: "patch",
  path: "/api/rbac/roles/{id}",
  pattern: ["api", "rbac", "roles", null],
  operationId: "rbac_updateRole",
  summary: "Edit a custom RBAC role",
  description:
    "An areas object replaces every level. When only sections is set, the server derives the current levels and expands their verbs again. When both are omitted, the stored verbs and sections stay unchanged. When only areas is set, the role uses all pages from the enabled areas. The role name is immutable.",
  tags: ["Users"],
  params: roleIdParams,
  body: roleFields.extend({
    expected: z
      .strictObject({
        areas: z.record(z.string(), roleLevelSchema),
        sections: z.array(z.string()),
        description: z.string().nullable().optional(),
      })
      .optional()
      .describe("The access and optional description the caller read. A mismatch fails with 409."),
  }),
  responses: {
    200: { description: "The updated role", schema: RbacRoleSchema },
    400: { description: "Invalid area level or dashboard sections" },
    401: { description: "Unauthorized" },
    403: { description: "Built-in role or insufficient permissions" },
    404: { description: "Role not found" },
    409: {
      description: "`role_changed`: the stored access or description differs from `expected`",
    },
  },
  rbac: { permission: "user.role.manage" },
});

const deleteRoleRoute = route({
  method: "delete",
  path: "/api/rbac/roles/{id}",
  pattern: ["api", "rbac", "roles", null],
  operationId: "rbac_deleteRole",
  summary: "Delete a custom RBAC role",
  tags: ["Users"],
  params: roleIdParams,
  responses: {
    200: { description: "The role was deleted", schema: z.object({ success: z.literal(true) }) },
    401: { description: "Unauthorized" },
    403: { description: "Built-in role or insufficient permissions" },
    404: { description: "Role not found" },
    409: { description: "The role has a holder or is configured as the default role" },
  },
  rbac: { permission: "user.role.manage" },
});

const getUserRolesRoute = route({
  method: "get",
  path: "/api/users/{id}/roles",
  pattern: ["api", "users", null, "roles"],
  operationId: "users_getRbacRoles",
  summary: "Get a user's RBAC roles",
  tags: ["Users"],
  params: z.object({ id: z.string().min(1) }),
  responses: {
    200: { description: "The user's roles", schema: UserRbacRolesSchema },
    404: { description: "User not found" },
  },
});

const setUserRolesRoute = route({
  method: "put",
  path: "/api/users/{id}/roles",
  pattern: ["api", "users", null, "roles"],
  operationId: "users_setRbacRoles",
  summary: "Set a user's RBAC roles",
  description:
    "Replaces the user's roles. The set holds exactly one main role (admin, requester, viewer or a custom role) plus any built-in extra roles. A user can answer an approval request when the request lists them as an approver and they hold approval.respond through admin or a custom role with Approvals Manage. Fails with 409 when it would leave no active admin. Adding a role that grants session.read.all (the built-in auditor role) requires the operator key. Adding such a role revokes the user's MCP tokens and spends its unused connector and invite codes.",
  tags: ["Users"],
  params: z.object({ id: z.string().min(1) }),
  body: z
    .object({
      roles: z.array(z.string().min(1)).min(1),
      expected: z
        .array(z.string())
        .optional()
        .describe("The role names the caller read. Other current roles fail with 409."),
    })
    .strict(),
  responses: {
    200: { description: "The user's roles after the change", schema: UserRbacRolesSchema },
    400: { description: "Invalid role set" },
    403: {
      description: "Not allowed to change roles, or adding an operator-only role with a user token",
    },
    404: { description: "User not found" },
    409: {
      description:
        "`last_admin`: would leave no active admin. `roles_changed`: the roles are not `expected`",
    },
  },
  rbac: { permission: "user.role.manage" },
});

async function composeRoles(userId: string) {
  return { userId, roles: await listRbacRoles(userId) };
}

function resolveRoleGrants(
  levels: Partial<Record<string, Level>>,
  sections?: DashboardSectionId[],
): ReturnType<typeof expandLevels> | { error: string } {
  const grants = expandLevels(levels);
  if (sections === undefined) return grants;
  for (const page of sections) {
    if (!grants.sections.includes(page)) return { error: `Page is unavailable: ${page}` };
  }
  const selected = new Set(sections);
  for (const { id, pages } of AREAS) {
    if (levels[id] && levels[id] !== "none" && !pages.some((page) => selected.has(page))) {
      return { error: `Pick at least one page for area: ${id}` };
    }
  }
  return { verbs: grants.verbs, sections: [...selected] };
}

function sameAccess(
  expected: { areas: Record<string, Level>; sections: string[]; description?: string | null },
  stored: RbacRoleCatalogEntry,
): boolean {
  const pages = new Set<string>(expected.sections);
  return (
    (expected.description === undefined || expected.description === stored.description) &&
    AREAS.every(({ id }) => (expected.areas[id] ?? "none") === (stored.areas?.[id] ?? "none")) &&
    pages.size === stored.sections.length &&
    stored.sections.every((page) => pages.has(page))
  );
}

/** Operator or user only; agents never change human roles, even with the shared key. */
export async function ensureRoleManager(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (rejectGuest(req, res)) return false;
  const auth = requireAuthKind(
    req,
    res,
    ["operator", "user"],
    "Role changes require operator or user credentials",
  );
  if (!auth) return false;
  const header = req.headers["x-agent-id"];
  const decision = can({
    principal: await agentFirstPrincipal(req, Array.isArray(header) ? header[0] : header),
    verb: "user.role.manage",
    resource: { kind: "none" },
    source: "http",
  });
  if (!decision.allow) {
    jsonError(res, decision.reason, 403);
    return false;
  }
  // A custom role holding user.role.manage must not be able to grant admin.
  const userId = authUserId(auth);
  if (userId && isRbacEnabled() && !(await getUserGrant(userId)).grantsAll) {
    jsonError(res, "Role changes require a grant-all role", 403);
    return false;
  }
  return true;
}

export async function handleUserRoles(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
): Promise<boolean> {
  try {
    return await handleRoleRoutes(req, res, pathSegments, queryParams);
  } catch (err) {
    if (!(err instanceof RoleManagerChangedError)) throw err;
    jsonError(res, err.message, 403);
    return true;
  }
}

async function handleRoleRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
): Promise<boolean> {
  if (listRolesRoute.match(req.method, pathSegments)) {
    if (rejectGuest(req, res)) return true;
    listRolesRoute.respond(res, 200, {
      roles: await listRbacRoles(),
      areas: areaCatalog,
      defaultRole: await describeDefaultRole(),
    });
    return true;
  }

  if (createRoleRoute.match(req.method, pathSegments)) {
    if (!(await ensureRoleManager(req, res))) return true;
    const parsed = await createRoleRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const { name, description, areas, sections } = parsed.body;
    if (reservedRoleNames.has(name)) {
      jsonError(res, "Role name is reserved", 400);
      return true;
    }
    const grants = resolveRoleGrants(areas ?? {}, sections);
    if ("error" in grants) {
      jsonError(res, grants.error, 400);
      return true;
    }
    const storage = getStorage();
    const repo = storage.repos.rbac;
    const actorUserId = authUserId(getRequestAuth(req)) ?? null;
    const id = crypto.randomUUID();
    try {
      const role = await storage.transaction(async () => {
        if (actorUserId !== null) await assertActorManagesRoles(actorUserId, storage);
        await repo.insertCustomRole({
          id,
          name,
          description: description ?? null,
          sections: JSON.stringify(grants.sections),
          verbs: grants.verbs,
          actorUserId,
        });
        const row = await repo.findRoleById(id);
        if (!row) throw new Error("Created role was not found");
        return describeRbacRole(row, await repo.listRoleVerbs(id), 0);
      });
      createRoleRoute.respond(res, 201, role);
    } catch (err) {
      if (
        !(err instanceof Error) ||
        !err.message.includes("UNIQUE constraint failed: roles.name")
      ) {
        throw err;
      }
      jsonError(res, "Role name already exists", 409);
    }
    return true;
  }

  if (updateRoleRoute.match(req.method, pathSegments)) {
    if (!(await ensureRoleManager(req, res))) return true;
    const parsed = await updateRoleRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const { id } = parsed.params;
    const { description, areas, sections, expected } = parsed.body;
    const actorUserId = authUserId(getRequestAuth(req)) ?? null;
    const storage = getStorage();
    const repo = storage.repos.rbac;
    const result = await storage.transaction(async () => {
      if (actorUserId !== null) await assertActorManagesRoles(actorUserId, storage);
      const row = await repo.findRoleById(id);
      if (!row) return { status: 404, error: "Role not found" };
      if (row.isBuiltin) return { status: 403, error: "Built-in roles are read-only" };
      const holders = await repo.countRoleHolders(id);
      const existingVerbs = await repo.listRoleVerbs(id);
      const stored = describeRbacRole(row, existingVerbs, holders);
      if (expected && !sameAccess(expected, stored)) return { status: 409, error: "role_changed" };
      let verbs = existingVerbs;
      let storedSections = row.sections;
      if (areas !== undefined || sections !== undefined) {
        const levels = areas ?? stored.areas ?? {};
        const grants = resolveRoleGrants(levels, sections);
        if ("error" in grants) return { status: 400, error: grants.error };
        verbs = grants.verbs;
        storedSections = JSON.stringify(grants.sections);
      }
      const updated = {
        ...row,
        description: description === undefined ? row.description : description,
        sections: storedSections,
      };
      await repo.updateCustomRole({ ...updated, verbs, actorUserId });
      await invalidateRoleHoldersAfterCommit(id);
      return { role: describeRbacRole(updated, await repo.listRoleVerbs(id), holders) };
    });
    if (result.role) updateRoleRoute.respond(res, 200, result.role);
    else jsonError(res, result.error, result.status);
    return true;
  }

  if (deleteRoleRoute.match(req.method, pathSegments)) {
    if (!(await ensureRoleManager(req, res))) return true;
    const parsed = await deleteRoleRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const { id } = parsed.params;
    const actorUserId = authUserId(getRequestAuth(req)) ?? null;
    const storage = getStorage();
    const repo = storage.repos.rbac;
    const conflict = await storage.transaction(async () => {
      if (actorUserId !== null) await assertActorManagesRoles(actorUserId, storage);
      const row = await repo.findRoleById(id);
      if (!row) return { status: 404, error: "Role not found" };
      if (row.isBuiltin) return { status: 403, error: "Built-in roles are read-only" };
      if ((await repo.countRoleHolders(id)) > 0) {
        return { status: 409, error: "Role still has holders" };
      }
      if ((await getDefaultRoleName()) === row.name) {
        return { status: 409, error: "Role is configured as the default" };
      }
      await invalidateRoleHoldersAfterCommit(id);
      await repo.deleteCustomRole(id);
      return null;
    });
    if (conflict) jsonError(res, conflict.error, conflict.status);
    else deleteRoleRoute.respond(res, 200, { success: true });
    return true;
  }

  if (getUserRolesRoute.match(req.method, pathSegments)) {
    if (rejectGuest(req, res)) return true;
    const parsed = await getUserRolesRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await getUserById(parsed.params.id))) {
      jsonError(res, "User not found", 404);
      return true;
    }
    getUserRolesRoute.respond(res, 200, await composeRoles(parsed.params.id));
    return true;
  }

  if (setUserRolesRoute.match(req.method, pathSegments)) {
    const parsed = await setUserRolesRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureRoleManager(req, res))) return true;
    const actor = getOperatorActor(req, res);
    if (!actor) return true;
    const userId = parsed.params.id;
    const targetUser = await getUserById(userId);
    if (!targetUser) {
      jsonError(res, "User not found", 404);
      return true;
    }
    if (targetUser.deletingAt) {
      jsonError(res, "delete_in_progress", 409);
      return true;
    }
    try {
      // A user actor may keep or drop an operator-granted role but not add it;
      // setUserRoles checks that inside its write transaction.
      const { before, after } = await setUserRoles(
        userId,
        parsed.body.roles,
        actor.kind === "user" ? actor.id : null,
        parsed.body.expected,
      );
      await recordIdentityEvent(
        userId,
        "profile_changed",
        actor,
        { rbacRoles: before },
        { rbacRoles: after },
      );
    } catch (err) {
      if (err instanceof LastAdminError) {
        jsonError(res, "last_admin", 409);
        return true;
      }
      if (err instanceof RolesChangedError) {
        jsonError(res, "roles_changed", 409);
        return true;
      }
      if (err instanceof InvalidRoleSetError) {
        jsonError(res, err.message, 400);
        return true;
      }
      if (err instanceof OperatorGrantedRoleError) {
        jsonError(res, err.message, 403);
        return true;
      }
      if (err instanceof UserDeletingError) {
        jsonError(res, "delete_in_progress", 409);
        return true;
      }
      throw err;
    }
    setUserRolesRoute.respond(res, 200, await composeRoles(userId));
    return true;
  }

  return false;
}

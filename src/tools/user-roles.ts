import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAgentById } from "@/be/db";
import {
  describeDefaultRole,
  getUserGrant,
  getUserSections,
  listRbacRoles,
  listUserRoles,
  OPERATOR_GRANTED_VERBS,
} from "@/be/rbac-roles";
import { findUserByEmail, findUserById } from "@/be/users";
import { can, LEGACY_POLICY, PermissionVerbSchema } from "@/rbac";
import { AREAS, PERMISSION_AREA_MAP } from "@/rbac/permission-areas";
import { DASHBOARD_SECTION_IDS } from "@/rbac/sections";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";

const InputSchema = z.object({
  action: z
    .enum(["catalog", "user", "explain"])
    .describe("List roles, inspect a user, or explain a verb"),
  userId: z.string().trim().min(1).optional().describe("User ID for user or explain"),
  email: z.string().trim().min(1).optional().describe("User email for user or explain"),
  verb: z.string().trim().min(1).optional().describe("Permission verb for explain"),
});

export const registerUserRolesTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "user-roles",
    {
      title: "Inspect user roles",
      description:
        "Read the user role catalog and default, inspect a person's grants, or explain a missing permission verb. Lead-only.",
      annotations: { readOnlyHint: true },
      inputSchema: InputSchema,
      outputSchema: swarmToolOutputSchema({
        roles: z.array(z.looseObject({})).optional(),
        defaultRole: z.looseObject({}).optional(),
        user: z.looseObject({}).optional(),
        verb: z.string().optional(),
        exists: z.boolean().optional(),
        holdingRoles: z.array(z.string()).optional(),
        area: z.looseObject({}).optional(),
        excluded: z.string().optional(),
      }),
    },
    async (input, requestInfo) => {
      const callerAgent = requestInfo.agentId ? await getAgentById(requestInfo.agentId) : null;
      const decision = can({
        principal: {
          kind: "agent",
          agentId: requestInfo.agentId ?? "",
          isLead: callerAgent?.isLead ?? false,
        },
        verb: "user.manage",
        resource: { kind: "none" },
        source: "mcp",
      });
      if (!decision.allow || !callerAgent) {
        return toolErr("Only the lead agent can inspect user roles.");
      }

      if (input.action === "catalog") {
        const [catalog, defaultRole] = await Promise.all([listRbacRoles(), describeDefaultRole()]);
        const roles = catalog.map(
          ({ name, description, isBuiltin, grantsAll, areas, sections, holders }) => ({
            name,
            description,
            isBuiltin,
            grantsAll,
            areas: areas ?? null,
            sections: grantsAll ? [...DASHBOARD_SECTION_IDS] : sections,
            holders,
          }),
        );
        return toolOk(`Found ${roles.length} user role(s).`, { data: { defaultRole, roles } });
      }

      const { userId, email } = input;
      if (userId && email) return toolErr("Provide either userId or email.");
      if (input.action === "user" && !userId && !email) {
        return toolErr("userId or email is required for user action.");
      }
      const user = userId
        ? await findUserById(userId)
        : email
          ? await findUserByEmail(email)
          : null;
      if ((userId || email) && !user) return toolErr("User not found.");

      if (input.action === "user" && user) {
        const [roles, grant, sections] = await Promise.all([
          listUserRoles(user.id),
          getUserGrant(user.id),
          getUserSections(user.id),
        ]);
        return toolOk(`Resolved roles for ${user.name}.`, {
          data: {
            user: {
              id: user.id,
              name: user.name,
              status: user.status,
              roles: roles.map((role) => role.name),
              grant: { grantsAll: grant.grantsAll, verbs: [...grant.verbs].sort(), sections },
            },
          },
        });
      }

      if (!input.verb) return toolErr("verb is required for explain action.");
      const parsed = PermissionVerbSchema.safeParse(input.verb);
      if (!parsed.success) return toolErr("Unknown permission verb.", { data: { exists: false } });
      const verb = parsed.data;
      const mapping = PERMISSION_AREA_MAP[verb];
      const exclusion = "excluded" in mapping ? mapping.excluded : undefined;
      const requiresExplicitGrant = OPERATOR_GRANTED_VERBS.includes(verb);
      const [catalog, userRoles] = await Promise.all([
        listRbacRoles(),
        user ? listUserRoles(user.id) : [],
      ]);
      // No role makes these verbs usable by a person: the handler refuses people, or the
      // second check of `can()` (the legacy rule) admits only agents or the operator.
      const noPerson =
        exclusion === "handler denies users" ||
        (exclusion === "no effect for a user" &&
          !LEGACY_POLICY[verb].evaluate({ kind: "user", userId: user?.id ?? "" }, undefined));
      const holdingRoles = noPerson
        ? []
        : catalog
            // The same rule as admission: a grant-all role, or a role that stores the verb.
            .filter(
              (role) => (role.grantsAll && !requiresExplicitGrant) || role.verbs.includes(verb),
            )
            .map((role) => role.name);
      const excludedNote = noPerson
        ? "No person can use this permission. It is for agents or the operator."
        : exclusion === "grant-all only"
          ? "Admin only (grant-all)."
          : exclusion === "no effect for a user"
            ? "No permission area grants it. Only a role with full access passes the permission check. The action can have other conditions."
            : exclusion;
      const holds = userRoles.some((role) => holdingRoles.includes(role.name));
      // A suspended, invited or merged person cannot sign in, whatever roles they hold.
      const active = user?.status === "active" && !user.mergedIntoUserId;

      const area = "area" in mapping ? AREAS.find((area) => area.id === mapping.area) : undefined;
      return toolOk(`Permission ${verb} is held by ${holdingRoles.length} role(s).`, {
        data: {
          verb,
          exists: true,
          holdingRoles,
          ...("area" in mapping
            ? {
                area: {
                  id: mapping.area,
                  label: area?.label,
                  level: mapping.level,
                  levelLabel: mapping.level === "view" ? (area?.viewLabel ?? "View") : "Manage",
                },
              }
            : { excluded: excludedNote }),
          ...(user && {
            user: {
              id: user.id,
              name: user.name,
              status: user.status,
              holds,
              usable: holds && active,
            },
          }),
        },
      });
    },
  );
};

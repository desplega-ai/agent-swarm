import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {
  type AccessPerson,
  accessAreas,
  commonAccess,
  commonAccessText,
  describeAccess,
  identityRowUser,
  isActiveUser,
  isExternalAudience,
  lowestAreas,
  oneLine,
} from "@/be/access-summary";
import { getAgentById, getTaskById, getUserById } from "@/be/db";
import { resolveIdentity } from "@/be/identity";
import {
  describeDefaultRole,
  getUserAccess,
  getUserGrant,
  getUserSections,
  listRbacRoles,
  listUserRoles,
  OPERATOR_GRANTED_VERBS,
} from "@/be/rbac-roles";
import { listSessionPeople, type SessionPeople } from "@/be/session-shares";
import { findUserByEmail, findUserById } from "@/be/users";
import { can, LEGACY_POLICY, PermissionVerbSchema } from "@/rbac";
import { AREAS, PERMISSION_AREA_MAP } from "@/rbac/permission-areas";
import { DASHBOARD_SECTION_IDS } from "@/rbac/sections";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";
import type { AgentTask, User } from "@/types";

const InputSchema = z.object({
  action: z
    .enum(["catalog", "user", "explain", "task"])
    .describe("List roles, inspect a user, explain a verb, or inspect the people of a task"),
  userId: z.string().trim().min(1).optional().describe("User ID for user or explain"),
  email: z.string().trim().min(1).optional().describe("User email for user or explain"),
  verb: z.string().trim().min(1).optional().describe("Permission verb for explain"),
  taskId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Task ID for task. Defaults to the task you are working on"),
});

type TaskPerson = {
  /** The person the name comes from. Absent: no user. */
  user?: User;
  name: string;
  untrusted: boolean;
  requester: boolean;
  starter?: boolean;
  /** In a shared session. `none`: the requester has no access to the session now. */
  sessionAccess?: SessionPeople["people"][number]["access"];
};

/**
 * The people of a task, from the same sources as the task prompt: its Slack
 * thread, else its chat channel, else its shared session, else its requester.
 * `open` means people exist past the list.
 */
async function listTaskPeople(task: AgentTask): Promise<{ people: TaskPerson[]; open: boolean }> {
  const slack = task.slackParticipants;
  if (slack && slack.people.length > 0) {
    const people = await Promise.all(
      slack.people.map(async (person): Promise<TaskPerson> => {
        const untrusted = person.trust !== "internal";
        const stored = person.userId ? await getUserById(person.userId) : undefined;
        const identity = await resolveIdentity("slack", person.slackUserId);
        const requester =
          person.newest && !untrusted && stored && stored.id === task.requestedByUserId
            ? stored
            : undefined;
        // The same person as the prompt row: see `identityRowUser`.
        const row = await identityRowUser({ identity, stored, requester });
        return {
          ...(row.user && { user: row.user }),
          name: row.name ?? `Slack user ${person.slackUserId}`,
          untrusted,
          requester: person.newest === true,
          ...(person.starter && { starter: true }),
        };
      }),
    );
    return { people, open: slack.more > 0 };
  }
  const chat = task.chatParticipants;
  if (chat && chat.people.length > 0) {
    const total = chat.people.length + chat.more;
    const session =
      total < 2
        ? await listSessionPeople({ id: task.id, requestedByUserId: task.requestedByUserId })
        : null;
    if (!session) {
      const people = await Promise.all(
        chat.people.map(async (person): Promise<TaskPerson> => {
          const identity = await resolveIdentity(person.adapter, person.externalId);
          // The same person as the prompt row: the requester of record, else the
          // identity's current user. See `identityRowUser`.
          const requester =
            person.userId && person.userId === task.requestedByUserId
              ? await getUserById(person.userId)
              : undefined;
          const { user } = await identityRowUser({ identity, stored: undefined, requester });
          return {
            ...(user && { user }),
            name: person.label || person.externalId,
            // The same override as the prompt: an external person holds no access.
            untrusted: isExternalAudience(user),
            requester: person.newest === true,
            ...(person.starter && { starter: true }),
          };
        }),
      );
      // Senders past the storage cap wrote text too, and only their count is known. Their
      // trust cannot be read, so they count as untrusted, as in the prompt.
      if (chat.more > 0) {
        people.push({
          name: `${chat.more} more sender(s), not stored`,
          untrusted: true,
          requester: false,
        });
      }
      // A group has members past the people who wrote. Only a one-to-one chat is closed.
      return { people, open: !chat.direct };
    }
  }
  const session = await listSessionPeople({
    id: task.id,
    requestedByUserId: task.requestedByUserId,
  });
  const listed: { userId: string; newest?: boolean; access?: TaskPerson["sessionAccess"] }[] =
    session?.people ??
    (task.requestedByUserId ? [{ userId: task.requestedByUserId, newest: true }] : []);
  const people: TaskPerson[] = [];
  for (const person of listed) {
    const user = await getUserById(person.userId);
    if (!user) continue;
    people.push({
      user,
      name: user.name,
      untrusted: false,
      requester: person.newest === true,
      ...(person.access && { sessionAccess: person.access }),
    });
  }
  return { people, open: !!session && (session.more > 0 || !!session.everyone) };
}

export const registerUserRolesTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "user-roles",
    {
      title: "Inspect user roles",
      description:
        "Read the user role catalog and default, inspect a person's grants, explain a missing permission verb, or list what the people of a task may do. Lead-only.",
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
        taskId: z.string().optional(),
        people: z.array(z.looseObject({})).optional(),
        common: z.looseObject({}).optional(),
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

      if (input.action === "task") {
        const taskId = input.taskId ?? requestInfo.sourceTaskId;
        if (!taskId) return toolErr("taskId is required for task action.");
        const task = await getTaskById(taskId);
        if (!task) return toolErr("Task not found.");
        const { people, open } = await listTaskPeople(task);
        if (people.length === 0) return toolErr("This task has no known person.");
        const described = await Promise.all(
          people.map(async (person) => ({
            person,
            ...(await describeAccess(person.user, person.untrusted)),
          })),
        );
        // The audience: a requester with no access to the session now reads nothing in it.
        const audience = described.filter(({ person }) => person.sessionAccess !== "none");
        const common = commonAccess(
          audience.map(
            ({ person, access, inactive }): AccessPerson => ({
              name: person.name,
              untrusted: person.untrusted,
              inactive,
              access,
            }),
          ),
          { open },
        );
        // A new list per use: the output scrubber prints a repeated object as "[Circular]".
        const none = () => lowestAreas([]);
        // A person who cannot sign in has roles and no usable access.
        const areasOf = ({ access, inactive }: (typeof described)[number]) =>
          access && !inactive ? accessAreas(access) : none();
        return toolOk(`Resolved access for ${people.length} person(s) of task ${task.id}.`, {
          data: {
            taskId: task.id,
            // First: a long people list is cut to the output budget, and this must stay whole.
            common: {
              kind: common.kind,
              summary: commonAccessText(common),
              // Unknown: people past the list can hold any level.
              areas:
                common.kind === "unknown"
                  ? null
                  : common.kind === "none"
                    ? none()
                    : lowestAreas(audience.map(areasOf)),
            },
            people: described.map((entry) => ({
              ...(entry.person.user && { id: entry.person.user.id }),
              name: oneLine(entry.person.name),
              requester: entry.person.requester,
              ...(entry.person.starter && { starter: true }),
              ...(entry.person.sessionAccess && { sessionAccess: entry.person.sessionAccess }),
              untrusted: entry.person.untrusted,
              active: !!entry.access && !entry.inactive,
              roles: entry.access?.roles ?? [],
              grantsAll: entry.access?.grantsAll ?? false,
              areas: areasOf(entry),
            })),
          },
        });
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
        const [roles, grant, sections, access] = await Promise.all([
          listUserRoles(user.id),
          getUserGrant(user.id),
          getUserSections(user.id),
          getUserAccess(user.id),
        ]);
        return toolOk(`Resolved roles for ${user.name}.`, {
          data: {
            user: {
              id: user.id,
              name: user.name,
              status: user.status,
              roles: roles.map((role) => role.name),
              grant: { grantsAll: grant.grantsAll, verbs: [...grant.verbs].sort(), sections },
              // A person who cannot sign in has roles and no usable access.
              areas: isActiveUser(user) ? accessAreas(access) : lowestAreas([]),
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

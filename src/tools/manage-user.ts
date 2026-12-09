import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {
  createUser,
  deleteUser,
  getAgentById,
  getAllUsers,
  getUserById,
  updateUser,
} from "@/be/db";
import {
  assertMayActOnOperatorGrantedTarget,
  assertNotLastAdmin,
  LastAdminError,
} from "@/be/rbac-roles";
import { getStorage } from "@/be/storage";
import {
  assertUserNotDeleting,
  getUserIdentities,
  type IdentityActor,
  linkIdentity,
  recordIdentityEvent,
  UserDeletingError,
  unlinkIdentity,
} from "@/be/users";
import { can } from "@/rbac";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";
import {
  USER_TITLE_CONFLICT,
  UserAvatarSchema,
  UserTitleFields,
  userTitleFieldsAgree,
} from "@/types";

// Loose mirror of UserSchema for tool output: every field optional, no
// datetime format pins.
const userOutputShape = z.looseObject({
  id: z.string().optional(),
  name: z.string().optional(),
  email: z.string().optional(),
  ...UserTitleFields,
  notes: z.string().optional(),
  emailAliases: z.array(z.string()).optional(),
  preferredChannel: z.string().nullable().optional(),
  timezone: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  dailyBudgetUsd: z.number().nullable().optional(),
  status: z.enum(["invited", "active", "suspended"]).optional(),
  avatar: z.looseObject({}).nullable().optional(),
  createdAt: z.string().optional(),
  lastUpdatedAt: z.string().optional(),
});

/**
 * `manage-user` — Q18 break-and-migrate shape:
 *   - Identities passed as `identities: [{kind, externalId}, ...]` (was previously
 *     four denormalised columns: slackUserId / linearUserId / githubUsername /
 *     gitlabUsername — all dropped).
 *   - `dailyBudgetUsd`, `status`, `metadata` are new (migration 064).
 *   - Update path computes a diff against the current `getUserIdentities(userId)`
 *     so the call is declarative: pass the full desired set, helper emits
 *     `identity_added` / `identity_removed` events for each delta.
 *   - Email-alias edits emit `email_added` / `email_removed` events (Q19).
 */
const IdentityEntry = z.object({
  kind: z.string().describe("Identity kind (e.g. 'slack', 'linear', 'github', 'gitlab', 'jira')."),
  externalId: z.string().describe("Platform-specific identifier for the given kind."),
});

const InputSchema = z.object({
  action: z.enum(["create", "update", "delete", "list", "get"]).describe("Action to perform"),
  userId: z.string().optional().describe("User ID (required for update/delete/get)"),
  name: z.string().optional().describe("Display name (required for create)"),
  email: z.string().optional().describe("Primary email address"),
  title: z.string().optional().describe("Free-form profile title."),
  role: z.string().optional().describe("Deprecated alias for title."),
  notes: z.string().optional().describe("Free-form notes"),
  identities: z
    .array(IdentityEntry)
    .optional()
    .describe(
      "List of platform identities to link. On create: every entry is linked. On update: the list is treated as the desired set — entries not currently linked are added (identity_added), entries currently linked but missing are removed (identity_removed).",
    ),
  emailAliases: z.array(z.string()).optional().describe("Additional email addresses"),
  preferredChannel: z
    .string()
    .nullable()
    .optional()
    .describe("Preferred contact channel (null clears it)"),
  timezone: z.string().optional().describe("Timezone (e.g., America/New_York)"),
  dailyBudgetUsd: z
    .number()
    .nullable()
    .optional()
    .describe("Daily budget in USD (null clears the cap)"),
  status: z
    .enum(["invited", "active", "suspended"])
    .optional()
    .describe("User status — invited / active / suspended"),
  metadata: z
    .record(z.string(), z.unknown())
    .nullable()
    .optional()
    .describe("Free-form JSON metadata (null clears the field)"),
  avatar: UserAvatarSchema.nullable()
    .optional()
    .describe(
      "Custom avatar, one of: { type: 'lucide', icon: '<kebab-case-lucide-name>', color?: '#RRGGBB' }; { type: 'url', url: 'https://…' } (https image, no credentials); { type: 'agent-fs', path: '/users/<id>/avatar.png', orgId?, driveId? } (an image in agent-fs; pass both IDs or neither for the swarm drive). Pass null to reset to initials.",
    ),
  comms: z
    .object({
      tone: z.string().nullable().optional(),
      language: z.string().nullable().optional(),
      verbosity: z.string().nullable().optional(),
    })
    .nullable()
    .optional()
    .describe(
      "Merge per key into metadata.comms, preserving omitted preferences and sibling metadata keys. A preference set to null removes only that preference; comms: null removes the whole comms object. When metadata is also provided, it is applied first and replaces the whole blob.",
    ),
});

function mergeComms(
  metadata: Record<string, unknown> | null | undefined,
  comms: z.infer<typeof InputSchema>["comms"],
): Record<string, unknown> | null | undefined {
  if (comms === undefined) return metadata;
  const base = { ...(metadata ?? {}) };
  if (comms === null) {
    delete base.comms;
  } else {
    const existing = base.comms;
    const merged: Record<string, unknown> =
      existing && typeof existing === "object" && !Array.isArray(existing) ? { ...existing } : {};
    for (const [key, value] of Object.entries(comms)) {
      if (value === null) delete merged[key];
      else if (value !== undefined) merged[key] = value;
    }
    base.comms = merged;
  }
  return Object.keys(base).length > 0 ? base : null;
}

function diffAliases(prev: string[], next: string[]): { added: string[]; removed: string[] } {
  const prevSet = new Set(prev.map((a) => a.toLowerCase()));
  const nextSet = new Set(next.map((a) => a.toLowerCase()));
  return {
    added: next.filter((a) => !prevSet.has(a.toLowerCase())),
    removed: prev.filter((a) => !nextSet.has(a.toLowerCase())),
  };
}

export const registerManageUserTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "manage-user",
    {
      title: "Manage user profiles",
      description:
        "Create, update, delete, or list user profiles in the user registry. Identities are managed via an `identities: [{kind, externalId}]` array. Updates compute the difference. comms is the merge-safe way to set communication preferences; metadata replaces the whole blob. Lead-only. Use title for the free-form profile text. When title and the deprecated role alias are both supplied, they must match.",
      annotations: { readOnlyHint: false },
      inputSchema: InputSchema,
      outputSchema: swarmToolOutputSchema({
        users: z.array(userOutputShape).optional(),
        user: userOutputShape.optional(),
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
        return toolErr("Only the lead agent can manage user profiles.");
      }

      // Build the operator-actor used for every event emitted in this call.
      const operatorActor: IdentityActor = {
        kind: "operator",
        id: callerAgent.id,
      };

      if (!userTitleFieldsAgree(input)) return toolErr(USER_TITLE_CONFLICT);
      const title = input.title ?? input.role;

      switch (input.action) {
        case "list": {
          const users = await getAllUsers();
          return toolOk(`Found ${users.length} user(s).`, {
            details: JSON.stringify(users, null, 2),
            data: { users },
          });
        }

        case "get": {
          if (!input.userId) {
            return toolErr("userId is required for get action.");
          }
          const user = await getUserById(input.userId);
          if (!user) {
            return toolErr(`User ${input.userId} not found.`);
          }
          return toolOk(`Found user "${user.name}" (${user.id}).`, {
            details: JSON.stringify(user, null, 2),
            data: { user },
          });
        }

        case "create": {
          if (!input.name) {
            return toolErr("name is required for create action.");
          }
          try {
            const metadata = mergeComms(input.metadata, input.comms) ?? undefined;
            // Create and link in one write transaction: an operator grant on the
            // new user cannot land before its identities.
            const name = input.name;
            const user = await getStorage().transaction(async () => {
              const created = await createUser({
                name,
                email: input.email,
                role: title,
                notes: input.notes,
                emailAliases: input.emailAliases,
                preferredChannel: input.preferredChannel,
                timezone: input.timezone,
                dailyBudgetUsd: input.dailyBudgetUsd ?? undefined,
                status: input.status,
                avatar: input.avatar,
                metadata,
              });
              for (const ident of input.identities ?? []) {
                await linkIdentity(created.id, ident.kind, ident.externalId, operatorActor);
              }
              return created;
            });
            return toolOk(`User created: "${user.name}" (${user.id}).`, {
              details: JSON.stringify(user, null, 2),
              data: { user },
            });
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            return toolErr(`Failed to create user: ${message}`);
          }
        }

        case "update": {
          if (!input.userId) {
            return toolErr("userId is required for update action.");
          }
          try {
            const before = await getUserById(input.userId);
            if (!before) {
              return toolErr(`User ${input.userId} not found.`);
            }

            // Explicit metadata replaces the blob before the per-key comms patch.
            const metadata = mergeComms(
              input.comms !== undefined && input.metadata === undefined
                ? before.metadata
                : input.metadata,
              input.comms,
            );

            // The Lead acts with the operator actor in the audit log, but it is
            // an agent, not the operator key: identity, email and alias changes
            // on a user holding an operator-granted role (auditor) are refused.
            // Check and writes share one write transaction, so an operator
            // grant cannot land between them.
            const userId = input.userId;
            const bindsIdentity =
              input.identities !== undefined ||
              input.email !== undefined ||
              input.emailAliases !== undefined;
            const user = await getStorage().transaction(async () => {
              await assertUserNotDeleting(userId);
              if (bindsIdentity) {
                await assertMayActOnOperatorGrantedTarget(
                  { kind: "agent", id: callerAgent.id },
                  userId,
                );
              }
              if (input.status !== undefined && input.status !== "active") {
                await assertNotLastAdmin(userId);
              }
              const updated = await updateUser(userId, {
                name: input.name,
                email: input.email,
                role: title,
                notes: input.notes,
                emailAliases: input.emailAliases,
                preferredChannel: input.preferredChannel,
                timezone: input.timezone,
                dailyBudgetUsd: input.dailyBudgetUsd,
                status: input.status,
                avatar: input.avatar,
                metadata,
              });
              if (!updated) return null;
              if (title !== undefined && title !== before.title) {
                await recordIdentityEvent(
                  userId,
                  "profile_changed",
                  operatorActor,
                  { role: before.title ?? null },
                  { role: title },
                );
              }

              // Identity diff — pass the desired set, helper emits the deltas.
              if (input.identities !== undefined) {
                const current = await getUserIdentities(userId);
                const currentSet = new Set(current.map((i) => `${i.kind}:${i.externalId}`));
                const desiredSet = new Set(
                  input.identities.map((i) => `${i.kind}:${i.externalId}`),
                );

                for (const ident of input.identities) {
                  if (!currentSet.has(`${ident.kind}:${ident.externalId}`)) {
                    await linkIdentity(userId, ident.kind, ident.externalId, operatorActor);
                  }
                }
                for (const ident of current) {
                  if (!desiredSet.has(`${ident.kind}:${ident.externalId}`)) {
                    await unlinkIdentity(userId, ident.kind, ident.externalId, operatorActor);
                  }
                }
              }

              // Email alias diff — emit dedicated email_added / email_removed events (Q19).
              if (input.emailAliases !== undefined) {
                const { added, removed } = diffAliases(before.emailAliases, input.emailAliases);
                for (const alias of added) {
                  await recordIdentityEvent(userId, "email_added", operatorActor, null, {
                    alias,
                  });
                }
                for (const alias of removed) {
                  await recordIdentityEvent(
                    userId,
                    "email_removed",
                    operatorActor,
                    { alias },
                    null,
                  );
                }
              }
              return updated;
            });
            if (!user) {
              return toolErr(`User ${input.userId} not found.`);
            }

            return toolOk(`User updated: "${user.name}" (${user.id}).`, {
              details: JSON.stringify(user, null, 2),
              data: { user },
            });
          } catch (err: unknown) {
            if (err instanceof LastAdminError) {
              return toolErr("The last active admin must stay active.", {
                data: { error: "last_admin" },
              });
            }
            if (err instanceof UserDeletingError) {
              return toolErr("User is currently being deleted.", {
                data: { error: "delete_in_progress" },
              });
            }
            const message = err instanceof Error ? err.message : String(err);
            return toolErr(`Failed to update user: ${message}`);
          }
        }

        case "delete": {
          if (!input.userId) {
            return toolErr("userId is required for delete action.");
          }
          try {
            const deleted = await deleteUser(input.userId);
            return deleted
              ? toolOk(`User ${input.userId} deleted.`)
              : toolErr(`User ${input.userId} not found.`);
          } catch (err) {
            if (err instanceof LastAdminError)
              return toolErr("Cannot delete the last active admin.", {
                data: { error: "last_admin" },
              });
            throw err;
          }
        }

        default:
          return toolErr(`Unknown action: ${input.action}`);
      }
    },
  );
};

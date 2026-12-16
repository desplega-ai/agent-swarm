import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  AgentProfileMutationError,
  agentProfilePreview,
  agentProfileSummary,
  mutateAgentProfile,
} from "../be/agent-profiles";
import { resolveHttpAuditUserId, resolveTaskAuditUserId } from "../be/audit-user";
import { getManagedBy, withManagedBy } from "../be/extensions/ownership";
import { getStorage } from "../be/storage";
import { can } from "../rbac";
import {
  AgentProfileDeleteSchema,
  AgentProfileSchema,
  AgentProfileSummarySchema,
  AgentProfileUpdateSchema,
} from "../types";
import { getRequestAuth } from "../utils/request-auth-context";
import { agentFirstPrincipal, writePrincipal } from "./request-principal";
import { route } from "./route-def";
import { jsonError } from "./utils";

const listProfiles = route({
  method: "get",
  path: "/api/agent-profiles",
  pattern: ["api", "agent-profiles"],
  operationId: "agentProfiles_list",
  summary: "List reusable worker profiles",
  tags: ["Agent profiles"],
  rbac: { permission: "agent_profile.read" },
  responses: {
    200: {
      description: "Worker profiles",
      schema: z.object({ profiles: z.array(AgentProfileSummarySchema) }),
    },
    403: { description: "Permission denied" },
  },
});

const getProfile = route({
  method: "get",
  path: "/api/agent-profiles/{id}",
  pattern: ["api", "agent-profiles", null],
  operationId: "agentProfiles_get",
  summary: "Preview a worker profile revision",
  tags: ["Agent profiles"],
  params: z.object({ id: z.string().min(1) }),
  rbac: { permission: "agent_profile.read" },
  responses: {
    200: {
      description: "Exact defaults and inert files for this revision",
      schema: AgentProfileSchema,
    },
    403: { description: "Permission denied" },
    404: { description: "Profile not found" },
    422: { description: "Invalid stored profile" },
  },
});

const updateProfile = route({
  method: "patch",
  path: "/api/agent-profiles/{id}",
  pattern: ["api", "agent-profiles", null],
  operationId: "agentProfiles_update",
  summary: "Edit an independent worker profile",
  description: "Changes apply only to future workers. Supply the revision you reviewed.",
  tags: ["Agent profiles"],
  params: z.object({ id: z.string().min(1) }),
  body: AgentProfileUpdateSchema,
  rbac: { permission: "agent_profile.write" },
  responses: {
    200: { description: "Updated worker profile", schema: AgentProfileSchema },
    400: { description: "Invalid profile changes" },
    403: { description: "Permission denied or profile managed by an extension" },
    404: { description: "Profile not found" },
    409: { description: "Stale revision or duplicate profile name" },
    422: { description: "Invalid stored profile" },
  },
});

const deleteProfile = route({
  method: "delete",
  path: "/api/agent-profiles/{id}",
  pattern: ["api", "agent-profiles", null],
  operationId: "agentProfiles_delete",
  summary: "Delete an independent worker profile",
  description:
    "Existing workers keep their files and source revision. Supply the revision you reviewed.",
  tags: ["Agent profiles"],
  params: z.object({ id: z.string().min(1) }),
  body: AgentProfileDeleteSchema,
  rbac: { permission: "agent_profile.write" },
  responses: {
    200: { description: "Profile deleted", schema: z.object({ deleted: z.literal(true) }) },
    400: { description: "Invalid revision" },
    403: { description: "Permission denied or profile managed by an extension" },
    404: { description: "Profile not found" },
    409: { description: "Stale revision" },
  },
});

export async function handleAgentProfiles(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  agentId: string | undefined,
): Promise<boolean> {
  const matched = [listProfiles, getProfile, updateProfile, deleteProfile].find((item) =>
    item.match(req.method, pathSegments),
  );
  if (!matched) return false;
  if (matched === updateProfile || matched === deleteProfile) {
    const parsed = await matched.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    try {
      const result = await mutateAgentProfile(
        parsed.params.id,
        matched === deleteProfile ? { revision: parsed.body.revision, delete: true } : parsed.body,
        {
          source: "http",
          resolve: async () => {
            const auth = getRequestAuth(req);
            // Page code is agent-authored: it writes as the page's agent, never with the
            // viewer's grants, and the viewer is not the person behind the write.
            if (auth?.page) {
              const pageAgentId = auth.page.executionAgentId;
              return {
                principal: await writePrincipal(auth, pageAgentId),
                actor: await resolveTaskAuditUserId(undefined, pageAgentId),
              };
            }
            return {
              principal: await agentFirstPrincipal(req, agentId),
              actor: await resolveHttpAuditUserId(req, agentId),
            };
          },
        },
      );
      if (result.profile) updateProfile.respond(res, 200, result.profile);
      else deleteProfile.respond(res, 200, { deleted: true });
    } catch (error) {
      if (!(error instanceof AgentProfileMutationError)) throw error;
      jsonError(res, error.message, error.status);
    }
    return true;
  }
  const principal = await agentFirstPrincipal(req, agentId);
  const decision = can({ principal, verb: "agent_profile.read", source: "http" });
  if (!decision.allow) {
    jsonError(res, decision.reason, 403);
    return true;
  }
  const canWrite = can({ principal, verb: "agent_profile.write", source: "http" }).allow;
  const repo = getStorage().repos.agentProfiles;
  if (matched === listProfiles) {
    if (!(await listProfiles.parse(req, res, pathSegments, queryParams))) return true;
    const rows = await repo.list();
    const availability = await repo.listAvailability(rows.map((row) => row.id));
    const profiles = rows.map((row) => agentProfileSummary(row, availability.get(row.id) ?? false));
    const managedProfiles = await withManagedBy("agent-profile", profiles);
    listProfiles.respond(res, 200, {
      profiles: managedProfiles.map((profile) => ({
        ...profile,
        canEdit: canWrite && profile.available && profile.managedBy === null,
      })),
    });
  } else {
    const parsed = await getProfile.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const row = await repo.findById(parsed.params.id);
    if (!row) {
      jsonError(res, "Profile not found", 404);
      return true;
    }
    const managedBy = await getManagedBy("agent-profile", row.id);
    const preview = agentProfilePreview(row, await repo.isAvailable(row.id));
    if (!preview) {
      jsonError(res, "The stored profile content is invalid", 422);
      return true;
    }
    getProfile.respond(res, 200, {
      ...preview,
      managedBy,
      canEdit: canWrite && preview.available && managedBy === null,
    });
  }
  return true;
}

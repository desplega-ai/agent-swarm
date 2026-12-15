import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { agentProfilePreview, agentProfileSummary } from "../be/agent-profiles";
import { getManagedBy, withManagedBy } from "../be/extensions/ownership";
import { getStorage } from "../be/storage";
import { can } from "../rbac";
import { AgentProfileSchema, AgentProfileSummarySchema } from "../types";
import { agentFirstPrincipal } from "./request-principal";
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

export async function handleAgentProfiles(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  agentId: string | undefined,
): Promise<boolean> {
  const matched = [listProfiles, getProfile].find((item) => item.match(req.method, pathSegments));
  if (!matched) return false;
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
      canEdit: canWrite && managedBy === null,
    });
  }
  return true;
}

/**
 * Read routes of installed agent profiles. An extension installs them
 * (src/be/extensions/assets.ts). A worker is created from one with
 * POST /api/runtime-pools/{id}/agents and `agentProfile` (src/http/runtime-pools.ts).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  assertCanReadAgentProfiles,
  getAgentProfile,
  listAgentProfiles,
} from "../be/resources/agent-profiles";
import { AgentProfileSchema, AgentProfileSummarySchema } from "../types";
import { getRequestAuth } from "../utils/request-auth-context";
import { agentFirstPrincipal } from "./request-principal";
import { route } from "./route-def";
import { jsonError, respondResourceError } from "./utils";

const listProfilesRoute = route({
  method: "get",
  path: "/api/agent-profiles",
  pattern: ["api", "agent-profiles"],
  operationId: "agentProfiles_list",
  summary: "List installed agent profiles",
  description:
    "Reusable worker profiles that extensions install. No file text: read one profile for its defaults and files. `available` is false while the managing extension is disabled.",
  tags: ["Agent profiles"],
  rbac: { permission: "agent_profile.read" },
  responses: {
    200: {
      description: "Installed agent profiles, by name",
      schema: z.object({ profiles: z.array(AgentProfileSummarySchema) }),
    },
    403: { description: "Permission denied" },
  },
});

const getProfileRoute = route({
  method: "get",
  path: "/api/agent-profiles/{id}",
  pattern: ["api", "agent-profiles", null],
  operationId: "agentProfiles_get",
  summary: "Preview an agent profile",
  description:
    "The exact defaults and file text of the current revision: what a worker created from it with this revision gets. The setup script is copied only when the creator asks for it.",
  tags: ["Agent profiles"],
  params: z.object({ id: z.string().min(1) }),
  rbac: { permission: "agent_profile.read" },
  responses: {
    200: { description: "The current revision of the profile", schema: AgentProfileSchema },
    403: { description: "Permission denied" },
    404: { description: "Agent profile not found" },
    422: { description: "The stored profile content is invalid" },
  },
});

export async function handleAgentProfiles(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  myAgentId: string | undefined,
): Promise<boolean> {
  const matched = [listProfilesRoute, getProfileRoute].find((candidate) =>
    candidate.match(req.method, pathSegments),
  );
  if (!matched) return false;
  // Page code acts as the agent that owns the page, not as its viewer (writePrincipal), and
  // an agent has no agent_profile.read. Refuse before the viewer's rights are read.
  if (getRequestAuth(req)?.page) {
    jsonError(res, "A page cannot read agent profiles", 403);
    return true;
  }
  try {
    assertCanReadAgentProfiles(await agentFirstPrincipal(req, myAgentId), "http");
  } catch (error) {
    if (respondResourceError(res, error)) return true;
    throw error;
  }
  if (matched === listProfilesRoute) {
    if (!(await listProfilesRoute.parse(req, res, pathSegments, queryParams))) return true;
    listProfilesRoute.respond(res, 200, { profiles: await listAgentProfiles() });
    return true;
  }
  const parsed = await getProfileRoute.parse(req, res, pathSegments, queryParams);
  if (!parsed) return true;
  const profile = await getAgentProfile(parsed.params.id);
  if (profile === null) {
    jsonError(res, "Agent profile not found", 404);
  } else if (profile === "invalid") {
    jsonError(res, "The stored profile content is invalid", 422);
  } else {
    getProfileRoute.respond(res, 200, profile);
  }
  return true;
}

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AgentProfileMutationError, mutateAgentProfile } from "@/be/agent-profiles";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import { resolvePrincipalFromAuth, writePrincipal } from "@/http/request-principal";
import { AgentProfileDeleteSchema, AgentProfileUpdateSchema } from "@/types";
import { authUserId, getCurrentRequestAuth } from "@/utils/request-auth-context";
import {
  createToolRegistrar,
  type RequestInfo,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "./utils";

const outputSchema = swarmToolOutputSchema({
  profile: z.looseObject({ id: z.string().optional(), revision: z.number().optional() }).optional(),
  deleted: z.boolean().optional(),
  status: z.number().optional(),
});

function profileCaller(requestInfo: RequestInfo) {
  return {
    source: "mcp" as const,
    resolve: async () => {
      const auth = getCurrentRequestAuth();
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
        principal: await resolvePrincipalFromAuth(auth, requestInfo.agentId, {
          precedence: "agent-first",
          unauthenticatedFallback: "anonymous-agent",
        }),
        actor:
          authUserId(auth) ??
          (await resolveTaskAuditUserId(requestInfo.auditSourceTaskId, requestInfo.agentId)),
      };
    },
  };
}

export const registerAgentProfileTools = (server: McpServer) => {
  const register = createToolRegistrar(server);
  register(
    "agent-profile-update",
    {
      title: "Update Agent Profile",
      description:
        "Edit an independent worker profile at its reviewed revision. Changes apply only to future workers. The caller needs agent_profile.write.",
      rbac: { permission: "agent_profile.write" },
      annotations: { openWorldHint: false },
      inputSchema: AgentProfileUpdateSchema.extend({ id: z.string().min(1) }),
      outputSchema,
    },
    async ({ id, ...changes }, requestInfo) => {
      try {
        const result = await mutateAgentProfile(id, changes, profileCaller(requestInfo));
        return toolOk("Agent profile updated.", { data: result });
      } catch (error) {
        if (!(error instanceof AgentProfileMutationError)) throw error;
        return toolErr(error.message, { data: { status: error.status } });
      }
    },
  );
  register(
    "agent-profile-delete",
    {
      title: "Delete Agent Profile",
      description:
        "Delete an independent worker profile at its reviewed revision. Existing workers keep their files. The caller needs agent_profile.write.",
      rbac: { permission: "agent_profile.write" },
      annotations: { openWorldHint: false, destructiveHint: true },
      inputSchema: AgentProfileDeleteSchema.extend({ id: z.string().min(1) }),
      outputSchema,
    },
    async ({ id, revision }, requestInfo) => {
      try {
        await mutateAgentProfile(id, { revision, delete: true }, profileCaller(requestInfo));
        return toolOk("Agent profile deleted.", { data: { deleted: true } });
      } catch (error) {
        if (!(error instanceof AgentProfileMutationError)) throw error;
        return toolErr(error.message, { data: { status: error.status } });
      }
    },
  );
};

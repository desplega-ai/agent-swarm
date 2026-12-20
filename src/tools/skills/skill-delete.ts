import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {
  ResourceForbiddenError,
  ResourceManagedError,
  ResourceNotFoundError,
} from "@/be/resources/errors";
import { deleteSkillFor } from "@/be/resources/skills";
import { agentPrincipal } from "@/http/request-principal";
import {
  createToolRegistrar,
  managedRefusal,
  managedToolErr,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";

export const registerSkillDeleteTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "skill-delete",
    {
      title: "Delete Skill",
      annotations: { destructiveHint: true },
      description: "Delete a skill. Only the owning agent or lead can delete.",
      inputSchema: z.object({
        skillId: z.string().describe("ID of the skill to delete"),
      }),
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
      }),
    },
    async (args, requestInfo, _meta) => {
      if (!requestInfo.agentId) {
        return toolErr("Agent ID not found.");
      }

      const principal = await agentPrincipal(requestInfo.agentId);

      try {
        const deleted = await deleteSkillFor(principal, args.skillId, { source: "mcp" });
        return toolOk(`Deleted skill "${deleted.name}".`, {
          data: { yourAgentId: requestInfo.agentId },
        });
      } catch (error) {
        if (error instanceof ResourceManagedError) {
          return managedToolErr(managedRefusal(error), { yourAgentId: requestInfo.agentId });
        }
        // Mapped here: resourceErrorToToolErr drops the data.yourAgentId and details main returned.
        if (error instanceof ResourceNotFoundError || error instanceof ResourceForbiddenError) {
          return toolErr(error.toolMessage, { data: { yourAgentId: requestInfo.agentId } });
        }
        throw error;
      }
    },
  );
};

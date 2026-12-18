import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAgentHeader } from "@/be/db";
import { ResourceForbiddenError } from "@/be/resources/errors";
import { uninstallSkillFor } from "@/be/resources/skills";
import type { RbacPrincipal } from "@/rbac";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";

export const registerSkillUninstallTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "skill-uninstall",
    {
      title: "Uninstall Skill",
      annotations: { destructiveHint: true },
      description: "Remove a skill from an agent.",
      inputSchema: z.object({
        skillId: z.string().describe("ID of the skill to uninstall"),
        agentId: z.string().optional().describe("Target agent (default: calling agent)"),
      }),
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
      }),
    },
    async (args, requestInfo, _meta) => {
      if (!requestInfo.agentId) {
        return toolErr("Agent ID not found.");
      }

      const targetAgentId = args.agentId ?? requestInfo.agentId;
      const agent = await getAgentHeader(requestInfo.agentId);
      const principal: RbacPrincipal = {
        kind: "agent",
        agentId: requestInfo.agentId,
        isLead: agent?.isLead === true,
      };

      try {
        const removed = await uninstallSkillFor(principal, args.skillId, targetAgentId, {
          source: "mcp",
        });
        const message = removed ? "Skill uninstalled." : "Skill was not installed for this agent.";
        return removed
          ? toolOk(message, { data: { yourAgentId: requestInfo.agentId } })
          : toolErr(message, { data: { yourAgentId: requestInfo.agentId } });
      } catch (error) {
        // Mapped here: resourceErrorToToolErr drops the data.yourAgentId and details main returned.
        if (error instanceof ResourceForbiddenError) {
          return toolErr(error.toolMessage, { data: { yourAgentId: requestInfo.agentId } });
        }
        throw error;
      }
    },
  );
};

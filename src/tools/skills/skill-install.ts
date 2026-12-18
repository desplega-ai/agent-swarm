import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAgentHeader, getSkillById } from "@/be/db";
import { ResourceForbiddenError, ResourceNotFoundError } from "@/be/resources/errors";
import { assertCanInstallSkill, installSkillFor } from "@/be/resources/skills";
import type { RbacPrincipal } from "@/rbac";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";

export const registerSkillInstallTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "skill-install",
    {
      title: "Install Skill",
      annotations: { destructiveHint: false },
      description: "Install/assign a skill to an agent. Leads can install for other agents.",
      inputSchema: z.object({
        skillId: z.string().describe("ID of the skill to install"),
        agentId: z
          .string()
          .optional()
          .describe("Target agent (default: calling agent). Lead can install for others."),
      }),
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
        agentSkill: z.looseObject({}).optional(),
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

      const data = { yourAgentId: requestInfo.agentId };
      try {
        assertCanInstallSkill(principal, targetAgentId, "mcp");
        const skill = await getSkillById(args.skillId);
        if (!skill) return toolErr("Skill not found.", { data });
        if (!skill.isEnabled) return toolErr("Skill is disabled.", { data });

        const agentSkill = await installSkillFor(principal, args.skillId, targetAgentId, {
          source: "mcp",
        });
        return toolOk(`Installed skill "${skill.name}".`, {
          details: `Installed skill "${skill.name}" for agent ${targetAgentId}.`,
          data: { ...data, agentSkill },
        });
      } catch (error) {
        // Mapped here: resourceErrorToToolErr drops the data.yourAgentId and details main returned.
        if (error instanceof ResourceNotFoundError || error instanceof ResourceForbiddenError) {
          return toolErr(error.toolMessage, { data });
        }
        const message = error instanceof Error ? error.message : "Unknown error";
        return toolErr(`Failed: ${message}`, { data });
      }
    },
  );
};

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { deleteSkill, getAgentById, getSkillById } from "@/be/db";
import { checkManagedWrite } from "@/be/extensions/managed-lock";
import { SYSTEM_DEFAULT_SKILL_LOCKED_MESSAGE } from "@/be/skill-write";
import { getStorage } from "@/be/storage";
import { can } from "@/rbac";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";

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
      const agentId = requestInfo.agentId;
      if (!agentId) {
        return toolErr("Agent ID not found.");
      }

      return getStorage().transaction(async () => {
        const existing = await getSkillById(args.skillId);
        if (!existing) {
          return toolErr("Skill not found.", { data: { yourAgentId: agentId } });
        }

        const agent = await getAgentById(agentId);
        const decision = can({
          principal: {
            kind: "agent",
            agentId: agentId,
            isLead: agent?.isLead ?? false,
          },
          verb: "skill.delete.any",
          resource: { kind: "owned", ownerAgentId: existing.ownerAgentId },
          source: "mcp",
        });
        if (!decision.allow) {
          return toolErr("Only the owning agent or lead can delete this skill.", {
            data: { yourAgentId: agentId },
          });
        }

        if (existing.systemDefault) {
          return toolErr(SYSTEM_DEFAULT_SKILL_LOCKED_MESSAGE, {
            data: { yourAgentId: agentId },
          });
        }

        await checkManagedWrite("skill", existing.id, "delete");
        const deleted = await deleteSkill(existing.id);
        const message = deleted ? `Deleted skill "${existing.name}".` : "Delete failed.";
        return deleted
          ? toolOk(message, { data: { yourAgentId: agentId } })
          : toolErr(message, { data: { yourAgentId: agentId } });
      });
    },
  );
};

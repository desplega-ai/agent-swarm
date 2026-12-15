import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import { getAgentById, getSkillById, updateSkill } from "@/be/db";
import { ManagedAssetError } from "@/be/extensions/managed-lock";
import {
  checkSkillUpdate,
  SYSTEM_DEFAULT_SKILL_LOCKED_MESSAGE,
  skillContentUpdates,
} from "@/be/skill-write";
import { getStorage } from "@/be/storage";
import { can } from "@/rbac";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";

export const registerSkillUpdateTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "skill-update",
    {
      title: "Update Skill",
      annotations: { destructiveHint: false },
      description:
        "Update a skill's content or settings. Re-parses frontmatter if content changes.",
      inputSchema: z.object({
        skillId: z.string().optional().describe("Skill ID to update"),
        content: z.string().optional().describe("New SKILL.md content (re-parses frontmatter)"),
        isEnabled: z.boolean().optional().describe("Toggle enabled/disabled"),
        scope: z
          .enum(["agent", "swarm"])
          .optional()
          .describe(
            "Scope: agent (personal) or swarm (shared). Only leads can promote a skill to swarm scope (used by the skill-approval flow).",
          ),
      }),
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
        skill: z.looseObject({}).optional(),
      }),
    },
    async (args, requestInfo, _meta) => {
      const agentId = requestInfo.agentId;
      if (!agentId) {
        return toolErr("Agent ID not found.");
      }

      const skillId = args.skillId;
      if (!skillId) {
        return toolErr("skillId is required.", { data: { yourAgentId: agentId } });
      }

      try {
        const updatedBy = await resolveTaskAuditUserId(requestInfo.auditSourceTaskId, agentId);
        return await getStorage().transaction(async () => {
          const existing = await getSkillById(skillId);
          if (!existing) {
            return toolErr("Skill not found.", { data: { yourAgentId: agentId } });
          }

          // Only owner or lead can update
          const agent = await getAgentById(agentId);
          const updateDecision = can({
            principal: {
              kind: "agent",
              agentId: agentId,
              isLead: agent?.isLead ?? false,
            },
            verb: "skill.update.any",
            resource: { kind: "owned", ownerAgentId: existing.ownerAgentId },
            source: "mcp",
          });
          if (!updateDecision.allow) {
            return toolErr("Only the owning agent or lead can update this skill.", {
              data: { yourAgentId: agentId },
            });
          }

          if (existing.systemDefault && (args.content !== undefined || args.scope !== undefined)) {
            return toolErr(SYSTEM_DEFAULT_SKILL_LOCKED_MESSAGE, {
              data: { yourAgentId: agentId },
            });
          }

          const updates: Parameters<typeof updateSkill>[1] = {};

          if (args.content !== undefined) {
            Object.assign(updates, skillContentUpdates(args.content));
          }

          if (args.isEnabled !== undefined) {
            updates.isEnabled = args.isEnabled;
          }

          if (args.scope !== undefined && args.scope !== existing.scope) {
            // Promoting to swarm scope is the skill-approval path. Only leads may do it.
            if (
              args.scope === "swarm" &&
              !can({
                principal: {
                  kind: "agent",
                  agentId: agentId,
                  isLead: agent?.isLead ?? false,
                },
                verb: "skill.promote.swarm",
                resource: { kind: "owned", ownerAgentId: existing.ownerAgentId },
                source: "mcp",
              }).allow
            ) {
              return toolErr("Only lead agents can promote a skill to swarm scope.", {
                details: 'Use "skill-publish" to request approval.',
                data: { yourAgentId: agentId },
              });
            }
            updates.scope = args.scope;
          }

          await checkSkillUpdate(existing, updates);
          const skill = await updateSkill(existing.id, {
            ...updates,
            updatedByAgentId: agentId,
            updatedBy,
          });
          if (!skill) {
            return toolErr("Update failed.", {
              details: "Failed to update skill.",
              data: { yourAgentId: agentId },
            });
          }

          return toolOk(`Updated skill "${skill.name}" to version ${skill.version}.`, {
            data: { yourAgentId: agentId, skill },
          });
        });
      } catch (error) {
        if (error instanceof ManagedAssetError) throw error;
        const message = error instanceof Error ? error.message : "Unknown error";
        return toolErr(`Failed: ${message}`, { data: { yourAgentId: agentId } });
      }
    },
  );
};

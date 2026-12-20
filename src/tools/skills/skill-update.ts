import { parseSkillContent } from "@desplega/extensions/skill-parser";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import { getSkillById } from "@/be/db";
import {
  ResourceForbiddenError,
  ResourceManagedError,
  ResourceNotFoundError,
} from "@/be/resources/errors";
import { assertCanUpdateSkill, type SkillUpdateData, updateSkillFor } from "@/be/resources/skills";
import { agentPrincipal } from "@/http/request-principal";
import {
  createToolRegistrar,
  managedRefusal,
  managedToolErr,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";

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
      if (!requestInfo.agentId) {
        return toolErr("Agent ID not found.");
      }

      if (!args.skillId) {
        return toolErr("skillId is required.", { data: { yourAgentId: requestInfo.agentId } });
      }

      try {
        const existing = await getSkillById(args.skillId);
        if (!existing) {
          return toolErr("Skill not found.", { data: { yourAgentId: requestInfo.agentId } });
        }

        const principal = await agentPrincipal(requestInfo.agentId);
        // The request as sent: a system-default skill refuses a scope even when it is unchanged.
        assertCanUpdateSkill(principal, existing, args, "mcp");

        const updates: SkillUpdateData = {};

        if (args.content !== undefined) {
          const parsed = parseSkillContent(args.content);
          updates.content = args.content;
          updates.name = parsed.name;
          updates.description = parsed.description;
          updates.allowedTools = parsed.allowedTools;
          updates.model = parsed.model;
          updates.effort = parsed.effort;
          updates.context = parsed.context;
          updates.agent = parsed.agent;
          updates.disableModelInvocation = parsed.disableModelInvocation;
          updates.userInvocable = parsed.userInvocable;
        }

        if (args.isEnabled !== undefined) {
          updates.isEnabled = args.isEnabled;
        }

        if (args.scope !== undefined && args.scope !== existing.scope) {
          updates.scope = args.scope;
        }

        const skill = await updateSkillFor(
          principal,
          args.skillId,
          {
            ...updates,
            updatedByAgentId: requestInfo.agentId,
            updatedBy: await resolveTaskAuditUserId(
              requestInfo.auditSourceTaskId,
              requestInfo.agentId,
            ),
          },
          { source: "mcp" },
        );

        return toolOk(`Updated skill "${skill.name}" to version ${skill.version}.`, {
          data: { yourAgentId: requestInfo.agentId, skill },
        });
      } catch (error) {
        if (error instanceof ResourceManagedError) {
          return managedToolErr(managedRefusal(error), { yourAgentId: requestInfo.agentId });
        }
        // Mapped here: resourceErrorToToolErr drops the data.yourAgentId and details main returned.
        if (error instanceof ResourceNotFoundError) {
          return toolErr(error.toolMessage, { data: { yourAgentId: requestInfo.agentId } });
        }
        if (error instanceof ResourceForbiddenError) {
          return toolErr(error.toolMessage, {
            ...(error.verb === "skill.promote.swarm"
              ? { details: 'Use "skill-publish" to request approval.' }
              : {}),
            data: { yourAgentId: requestInfo.agentId },
          });
        }
        const message = error instanceof Error ? error.message : "Unknown error";
        return toolErr(`Failed: ${message}`, { data: { yourAgentId: requestInfo.agentId } });
      }
    },
  );
};

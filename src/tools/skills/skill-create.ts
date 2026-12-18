import { parseSkillContent } from "@desplega/extensions/skill-parser";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import { getAgentHeader } from "@/be/db";
import { ResourceForbiddenError } from "@/be/resources/errors";
import { createSkillFor } from "@/be/resources/skills";
import type { RbacPrincipal } from "@/rbac";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";

export const registerSkillCreateTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "skill-create",
    {
      title: "Create Skill",
      annotations: { destructiveHint: false },
      description:
        "Create a personal skill from SKILL.md content. Parses frontmatter for name, description, and metadata.",
      inputSchema: z.object({
        content: z
          .string()
          .min(1)
          .describe("Full SKILL.md content (YAML frontmatter + markdown body)"),
        scope: z
          .enum(["agent", "swarm"])
          .default("agent")
          .optional()
          .describe("Scope: agent (personal) or swarm (shared). Default: agent"),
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

      try {
        const parsed = parseSkillContent(args.content);
        const agent = await getAgentHeader(requestInfo.agentId);
        const principal: RbacPrincipal = {
          kind: "agent",
          agentId: requestInfo.agentId,
          isLead: agent?.isLead === true,
        };
        // Only leads create swarm-scope skills: the operation checks the scope.
        const skill = await createSkillFor(
          principal,
          {
            name: parsed.name,
            description: parsed.description,
            content: args.content,
            type: "personal",
            scope: args.scope ?? "agent",
            ownerAgentId: requestInfo.agentId,
            allowedTools: parsed.allowedTools,
            model: parsed.model,
            effort: parsed.effort,
            context: parsed.context,
            agent: parsed.agent,
            disableModelInvocation: parsed.disableModelInvocation,
            userInvocable: parsed.userInvocable,
            createdByAgentId: requestInfo.agentId,
            createdBy: await resolveTaskAuditUserId(
              requestInfo.auditSourceTaskId,
              requestInfo.agentId,
            ),
          },
          { source: "mcp", installForOwner: true },
        );

        return toolOk(`Created and installed skill "${skill.name}".`, {
          data: { yourAgentId: requestInfo.agentId, skill },
        });
      } catch (error) {
        // Mapped here: resourceErrorToToolErr drops the data.yourAgentId and details main returned.
        if (error instanceof ResourceForbiddenError) {
          return toolErr(error.toolMessage, {
            details: 'Use "skill-publish" to request approval.',
            data: { yourAgentId: requestInfo.agentId },
          });
        }
        const message = error instanceof Error ? error.message : "Unknown error";
        return toolErr(`Failed to create skill: ${message}`, {
          data: { yourAgentId: requestInfo.agentId },
        });
      }
    },
  );
};

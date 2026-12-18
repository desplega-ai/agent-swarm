import { parseSkillContent } from "@desplega/extensions/skill-parser";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import { getAgentHeader } from "@/be/db";
import { ResourceForbiddenError } from "@/be/resources/errors";
import { assertCanInstallRemoteSkill, installRemoteSkillFor } from "@/be/resources/skills";
import { fetchRemoteSkillFile } from "@/github/skill-file";
import type { RbacPrincipal } from "@/rbac";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";

export const registerSkillInstallRemoteTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "skill-install-remote",
    {
      title: "Install Remote Skill",
      annotations: { destructiveHint: false },
      description:
        "Fetch and install a remote skill from a GitHub repository. Fetches SKILL.md with the server's GitHub token when one is configured (private repos), else unauthenticated.",
      inputSchema: z.object({
        sourceRepo: z.string().describe('GitHub repo (e.g. "vercel-labs/skills")'),
        sourcePath: z.string().optional().describe('Path within repo (e.g. "skills/nextjs")'),
        scope: z
          .enum(["global", "swarm"])
          .default("global")
          .optional()
          .describe("Scope for the installed skill"),
        isComplex: z
          .boolean()
          .default(false)
          .optional()
          .describe("If true, registers for npx install (metadata only)"),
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

      const agent = await getAgentHeader(requestInfo.agentId);
      const principal: RbacPrincipal = {
        kind: "agent",
        agentId: requestInfo.agentId,
        isLead: agent?.isLead === true,
      };

      try {
        assertCanInstallRemoteSkill(principal, "mcp");

        const branch = "main";
        const filePath = args.sourcePath ? `${args.sourcePath}/SKILL.md` : "SKILL.md";
        const rawUrl = `https://raw.githubusercontent.com/${args.sourceRepo}/${branch}/${filePath}`;

        let content = "";
        let sourceHash: string | null = null;

        if (!args.isComplex) {
          const fetched = await fetchRemoteSkillFile(args.sourceRepo, branch, args.sourcePath);
          if (!fetched.ok) {
            return toolErr(`Failed to fetch SKILL.md: ${fetched.error}`, {
              details: `Failed to fetch SKILL.md from ${rawUrl}: ${fetched.error}`,
              data: { yourAgentId: requestInfo.agentId },
            });
          }
          content = fetched.content;
          sourceHash = new Bun.CryptoHasher("sha256").update(content).digest("hex");
        }

        let name: string;
        let description: string;
        let parsedMeta: Partial<ReturnType<typeof parseSkillContent>> = {};

        if (content) {
          const parsed = parseSkillContent(content);
          name = parsed.name;
          description = parsed.description;
          parsedMeta = parsed;
        } else {
          // Complex skill: use repo/path as name
          name = args.sourcePath
            ? args.sourcePath.split("/").pop() || args.sourceRepo
            : args.sourceRepo.split("/").pop() || args.sourceRepo;
          description = `Complex skill from ${args.sourceRepo}`;
        }

        const skill = await installRemoteSkillFor(
          principal,
          {
            name,
            description,
            content,
            type: "remote",
            scope: args.scope ?? "global",
            sourceUrl: rawUrl,
            sourceRepo: args.sourceRepo,
            sourcePath: args.sourcePath,
            sourceBranch: branch,
            sourceHash: sourceHash ?? undefined,
            isComplex: args.isComplex ?? false,
            allowedTools: parsedMeta.allowedTools,
            model: parsedMeta.model,
            effort: parsedMeta.effort,
            context: parsedMeta.context,
            agent: parsedMeta.agent,
            disableModelInvocation: parsedMeta.disableModelInvocation,
            userInvocable: parsedMeta.userInvocable,
            createdByAgentId: requestInfo.agentId,
            createdBy: await resolveTaskAuditUserId(
              requestInfo.auditSourceTaskId,
              requestInfo.agentId,
            ),
          },
          { source: "mcp" },
        );

        return toolOk(`Installed remote skill "${skill.name}".`, {
          details: `Installed remote skill "${skill.name}" from ${args.sourceRepo}`,
          data: { yourAgentId: requestInfo.agentId, skill },
        });
      } catch (error) {
        // Mapped here: resourceErrorToToolErr drops the data.yourAgentId and details main returned.
        if (error instanceof ResourceForbiddenError) {
          return toolErr(error.toolMessage, { data: { yourAgentId: requestInfo.agentId } });
        }
        const message = error instanceof Error ? error.message : "Unknown error";
        return toolErr(`Failed: ${message}`, { data: { yourAgentId: requestInfo.agentId } });
      }
    },
  );
};

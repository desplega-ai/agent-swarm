import { parseSkillContent } from "@desplega/extensions/skill-parser";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import { getSkillById, listSkills, updateSkill } from "@/be/db";
import { workerWritesRestricted } from "@/be/worker-write-restriction";
import { fetchRemoteSkillFile } from "@/github/skill-file";
import { writePrincipal } from "@/http/request-principal";
import { can } from "@/rbac";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";

function contentHash(content: string): string {
  const hash = new Bun.CryptoHasher("sha256").update(content).digest("hex");
  return hash;
}

export const registerSkillSyncRemoteTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "skill-sync-remote",
    {
      title: "Sync Remote Skills",
      annotations: { destructiveHint: false },
      description:
        "Check and update remote skills from their GitHub sources. Compares content and updates if changed.",
      inputSchema: z.object({
        skillId: z
          .string()
          .optional()
          .describe("Sync a specific skill, or all remote skills if omitted"),
        force: z
          .boolean()
          .default(false)
          .optional()
          .describe("Force re-fetch even if hash matches"),
      }),
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
        updated: z.number().optional(),
        checked: z.number().optional(),
        errors: z.array(z.string()).optional(),
      }),
    },
    async (args, requestInfo, _meta) => {
      try {
        // With RESTRICT_WORKER_WRITES on, a worker syncs only a skill it owns. A bulk sync needs the lead.
        if (workerWritesRestricted()) {
          const target = args.skillId ? await getSkillById(args.skillId) : null;
          const principal = await writePrincipal(
            getCurrentRequestAuth(),
            requestInfo.agentId,
            "anonymous-agent",
          );
          if (
            principal.kind !== "user" &&
            principal.kind !== "operator" &&
            !can({
              principal,
              verb: "skill.update.any",
              resource: { kind: "owned", ownerAgentId: target?.ownerAgentId ?? null },
              source: "mcp",
            }).allow
          ) {
            return toolErr(
              "Forbidden: syncing a remote skill requires the lead agent or the skill owner.",
            );
          }
        }
        const skills = args.skillId
          ? await (async () => {
              const skill = await getSkillById(args.skillId!);
              return skill && skill.type === "remote" ? [skill] : [];
            })()
          : await listSkills({ type: "remote" });

        let updated = 0;
        const errors: string[] = [];
        // A content change is attributed to the caller; a lastFetchedAt-only
        // touch is a fetch, not an edit, and leaves the audit pair alone.
        const updatedBy = await resolveTaskAuditUserId(
          requestInfo.auditSourceTaskId,
          requestInfo.agentId,
        );

        for (const skill of skills) {
          if (skill.isComplex) continue; // Skip complex skills (handled by npx)
          if (!skill.sourceRepo) continue;

          try {
            const fetched = await fetchRemoteSkillFile(
              skill.sourceRepo,
              skill.sourceBranch,
              skill.sourcePath,
            );
            if (!fetched.ok) {
              errors.push(`${skill.name}: ${fetched.error}`);
              continue;
            }

            const newContent = fetched.content;
            const newHash = contentHash(newContent);
            const now = new Date().toISOString();

            if (args.force || newHash !== skill.sourceHash) {
              const parsed = parseSkillContent(newContent);
              await updateSkill(skill.id, {
                content: newContent,
                name: parsed.name,
                description: parsed.description,
                allowedTools: parsed.allowedTools,
                model: parsed.model,
                effort: parsed.effort,
                context: parsed.context,
                agent: parsed.agent,
                disableModelInvocation: parsed.disableModelInvocation,
                userInvocable: parsed.userInvocable,
                sourceHash: newHash,
                lastFetchedAt: now,
                updatedByAgentId: requestInfo.agentId ?? null,
                updatedBy,
              });
              updated++;
            } else {
              // Content unchanged — still update lastFetchedAt
              await updateSkill(skill.id, { lastFetchedAt: now });
            }
          } catch (err) {
            errors.push(`${skill.name}: ${err instanceof Error ? err.message : "Unknown error"}`);
          }
        }

        return toolOk(`${updated} updated, ${skills.length} checked.`, {
          details: `Synced remote skills: ${updated} updated, ${skills.length} checked, ${errors.length} errors.`,
          data: {
            yourAgentId: requestInfo.agentId,
            updated,
            checked: skills.length,
            errors,
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        return toolErr(`Failed: ${message}`, {
          data: {
            yourAgentId: requestInfo.agentId,
            updated: 0,
            checked: 0,
            errors: [message],
          },
        });
      }
    },
  );
};

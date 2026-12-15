import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import { getSkillById, listSkills } from "@/be/db";
import { ManagedAssetError } from "@/be/extensions/managed-lock";
import { applyRemoteSkillContent, prepareRemoteSkillSync, SkillWriteError } from "@/be/skill-write";
import { workerWritesRestricted } from "@/be/worker-write-restriction";
import { fetchRemoteSkillFile } from "@/github/skill-file";
import { writePrincipal } from "@/http/request-principal";
import { can } from "@/rbac";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";
import type { Skill } from "@/types";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";

async function authorizeRemoteSkillWrite(skill: Skill, agentId: string | undefined): Promise<void> {
  if (!workerWritesRestricted()) return;
  const principal = await writePrincipal(getCurrentRequestAuth(), agentId, "anonymous-agent");
  if (principal.kind === "user" || principal.kind === "operator") return;
  if (
    !can({
      principal,
      verb: "skill.update.any",
      resource: { kind: "owned", ownerAgentId: skill.ownerAgentId },
      source: "mcp",
    }).allow
  ) {
    throw new SkillWriteError(
      "Forbidden: syncing a remote skill requires the lead agent or the skill owner.",
      403,
    );
  }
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
              if (!skill) return [];
              const live = await prepareRemoteSkillSync(skill.id, (current) =>
                authorizeRemoteSkillWrite(current, requestInfo.agentId),
              );
              return live.type === "remote" ? [live] : [];
            })()
          : await listSkills({ type: "remote" });

        if (!args.skillId) {
          for (const skill of skills) {
            await prepareRemoteSkillSync(skill.id, (live) =>
              authorizeRemoteSkillWrite(live, requestInfo.agentId),
            );
          }
        }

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
            await authorizeRemoteSkillWrite(skill, requestInfo.agentId);
            const fetched = await fetchRemoteSkillFile(
              skill.sourceRepo,
              skill.sourceBranch,
              skill.sourcePath,
            );
            if (!fetched.ok) {
              errors.push(`${skill.name}: ${fetched.error}`);
              continue;
            }

            if (
              await applyRemoteSkillContent(
                skill,
                fetched.content,
                args.force,
                { userId: updatedBy, agentId: requestInfo.agentId ?? null },
                (live) => authorizeRemoteSkillWrite(live, requestInfo.agentId),
              )
            )
              updated++;
          } catch (err) {
            if (err instanceof ManagedAssetError) throw err;
            if (err instanceof SkillWriteError && err.status === 403) throw err;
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
        if (error instanceof ManagedAssetError) throw error;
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

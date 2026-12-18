import { parseSkillContent } from "@desplega/extensions/skill-parser";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import { getSkillById, listSkills } from "@/be/db";
import { ResourceForbiddenError } from "@/be/resources/errors";
import {
  assertCanSyncRemoteSkills,
  type SkillUpdateData,
  syncRemoteSkillsFor,
} from "@/be/resources/skills";
import { fetchRemoteSkillFile } from "@/github/skill-file";
import { writePrincipal } from "@/http/request-principal";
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
        const principal = await writePrincipal(
          getCurrentRequestAuth(),
          requestInfo.agentId,
          "anonymous-agent",
        );
        const target = args.skillId ? await getSkillById(args.skillId) : null;
        assertCanSyncRemoteSkills(principal, target, "mcp");
        const skills = args.skillId
          ? target && target.type === "remote"
            ? [target]
            : []
          : await listSkills({ type: "remote" });

        let updated = 0;
        const errors: string[] = [];
        // `edit` marks a content change, which counts as updated once it commits.
        const writes: { id: string; name: string; edit: boolean; changes: SkillUpdateData }[] = [];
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
              writes.push({
                id: skill.id,
                name: skill.name,
                edit: true,
                changes: {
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
                },
              });
            } else {
              // Content unchanged: still update lastFetchedAt
              writes.push({
                id: skill.id,
                name: skill.name,
                edit: false,
                changes: { lastFetchedAt: now },
              });
            }
          } catch (err) {
            errors.push(`${skill.name}: ${err instanceof Error ? err.message : "Unknown error"}`);
          }
        }
        // The fetches stay outside the transaction: one operation writes what they returned.
        const { failed } = await syncRemoteSkillsFor(principal, args.skillId ?? null, writes, {
          source: "mcp",
        });
        for (const write of writes) {
          const failure = failed.find((f) => f.id === write.id);
          if (failure) errors.push(`${write.name}: ${failure.message}`);
          else if (write.edit) updated++;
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
        if (error instanceof ResourceForbiddenError) {
          return toolErr(error.toolMessage);
        }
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

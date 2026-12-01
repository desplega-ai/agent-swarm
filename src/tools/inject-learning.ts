import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAgentById } from "@/be/db";
import { getEmbeddingProvider, getMemoryStore } from "@/be/memory";
import {
  MemoryVisibilityError,
  MemoryWriteVisibilitySchema,
  resolveMemoryWriteVisibility,
} from "@/be/memory/project-write";
import { can } from "@/rbac";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";

const LearningCategoryEnum = z.enum([
  "mistake-pattern",
  "best-practice",
  "codebase-knowledge",
  "preference",
]);

export const registerInjectLearningTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "inject-learning",
    {
      title: "Inject learning into worker memory",
      annotations: { destructiveHint: false },
      description:
        "Allows the lead agent to push learnings into a worker's memory. The learning will be stored as a searchable memory entry that the worker can recall in future sessions.",
      inputSchema: z.object({
        agentId: z.string().describe("Target worker agent ID"),
        learning: z.string().min(1).describe("The learning content to inject"),
        category: LearningCategoryEnum.describe(
          "Category of the learning: mistake-pattern, best-practice, codebase-knowledge, or preference",
        ),
        visibility: MemoryWriteVisibilitySchema.optional().describe(
          "With project memory enabled, 'project' uses the calling task's project and 'shared' publishes swarm-wide with permission.",
        ),
      }),
      outputSchema: swarmToolOutputSchema({
        memoryId: z.string().optional(),
      }),
    },
    async ({ agentId: targetAgentId, learning, category, visibility }, requestInfo, _meta) => {
      if (!requestInfo.agentId) {
        return toolErr('Agent ID not found. The MCP client should define the "X-Agent-ID" header.');
      }

      // Validate caller is the lead agent
      const callerAgent = await getAgentById(requestInfo.agentId);
      const principal = {
        kind: "agent" as const,
        agentId: requestInfo.agentId,
        isLead: callerAgent?.isLead ?? false,
      };
      const decision = can({
        principal,
        verb: "memory.learning.inject",
        resource: { kind: "agent", agentId: targetAgentId },
        source: "mcp",
      });
      if (!decision.allow) {
        return toolErr("Only the lead agent can inject learnings into worker memory.");
      }

      // Validate target agent exists
      const targetAgent = await getAgentById(targetAgentId);
      if (!targetAgent) {
        return toolErr(`Agent with ID "${targetAgentId}" not found in the swarm.`);
      }

      let write: Awaited<ReturnType<typeof resolveMemoryWriteVisibility>>;
      try {
        write = await resolveMemoryWriteVisibility({
          principal,
          auth: getCurrentRequestAuth(),
          taskId: requestInfo.sourceTaskId,
          visibility,
          source: "mcp",
        });
      } catch (err) {
        if (err instanceof MemoryVisibilityError) return toolErr(err.message);
        throw err;
      }

      const content = `[Lead Feedback — ${category}]\n\n${learning}`;
      const store = getMemoryStore();
      const memory = await store.store({
        agentId: targetAgentId,
        scope: "swarm",
        name: `Lead feedback: ${category} — ${learning.slice(0, 60)}`,
        content,
        source: "manual",
        visibility: write.visibility,
        ...(write.visibility !== undefined && { sourceTaskId: write.taskId }),
        tags: [category],
      });

      // Generate and store embedding (async, best-effort)
      try {
        const provider = getEmbeddingProvider();
        const embedding = await provider.embed(memory.content, { kind: "document" });
        if (embedding) {
          await store.updateEmbedding(memory.id, embedding, provider.name);
        }
      } catch {
        // Non-blocking — memory was created, embedding is optional
      }

      const targetName = targetAgent.name || targetAgentId.slice(0, 8);
      return toolOk(`Learning injected into ${targetName}'s memory (category: ${category}).`, {
        data: { memoryId: memory.id },
      });
    },
  );
};

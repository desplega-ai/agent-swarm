import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAgentById } from "@/be/db";
import { getMemoryStore } from "@/be/memory";
import {
  memoryProjectVisibilityEnabled,
  memoryVisible,
  resolveMemoryProjectContext,
} from "@/be/memory/project-visibility";
import { getStorage } from "@/be/storage";
import { can } from "@/rbac";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";

export const registerMemoryDeleteTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "memory-delete",
    {
      title: "Delete a memory",
      description:
        "Delete a specific memory by its ID. Agents can delete their own agent-scoped memories; only the lead can delete swarm-scoped memories.",
      annotations: { destructiveHint: true },

      inputSchema: z.object({
        memoryId: z.uuid().describe("The ID of the memory to delete."),
      }),
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
      }),
    },
    async ({ memoryId }, requestInfo, _meta) => {
      const { agentId, sourceTaskId } = requestInfo;
      if (!agentId) {
        return toolErr("Agent ID required. Are you registered in the swarm?");
      }

      const store = getMemoryStore();
      const deleteMemory = async () => {
        const memory = await store.peek(memoryId);
        const agent = memory ? await getAgentById(agentId) : undefined;
        const principal = { kind: "agent" as const, agentId, isLead: agent?.isLead ?? false };
        const context = await resolveMemoryProjectContext(
          principal,
          getCurrentRequestAuth(),
          sourceTaskId,
        );
        const data = { yourAgentId: agentId };

        if (!memory || !memoryVisible(memory, context?.allowedVisibilities)) {
          return toolErr(`Memory "${memoryId}" not found.`, { data });
        }

        const decision = can({
          principal,
          verb: "memory.delete.any",
          resource: { kind: "owned", ownerAgentId: memory.agentId, scope: memory.scope },
          source: "mcp",
        });
        if (!decision.allow) {
          return toolErr(
            "Permission denied. You can only delete your own agent-scoped memories; only the lead can delete swarm memories.",
            { data },
          );
        }

        return (await store.delete(memoryId))
          ? toolOk(`Memory "${memoryId}" deleted.`, { data })
          : toolErr(`Failed to delete memory "${memoryId}".`, { data });
      };
      return memoryProjectVisibilityEnabled()
        ? getStorage().transaction(deleteMemory)
        : deleteMemory();
    },
  );
};

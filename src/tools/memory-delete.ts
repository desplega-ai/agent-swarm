import { extensionActorId } from "@desplega/extensions/runtime-operations";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAgentById } from "@/be/db";
import { getMemoryStore } from "@/be/memory";
import { MemoryWriteConflictError } from "@/be/memory/write-conflict";
import {
  gateMemoryWrite,
  isMemoryWriteGated,
  judgedRow,
  memoryDocumentTarget,
  memoryWriteBlockedMessage,
  toolWriter,
} from "@/be/memory/write-gate";
import { can } from "@/rbac";
import { outOfScope } from "@/tools/extension-scope";
import {
  createToolRegistrar,
  requestExtension,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";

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
      const extension = requestExtension(requestInfo);
      if (!extension && !requestInfo.agentId) {
        return toolErr("Agent ID required. Are you registered in the swarm?");
      }
      const yourAgentId = extension ? undefined : requestInfo.agentId;

      const store = getMemoryStore();
      const memory = await store.peek(memoryId);

      if (!memory) {
        return extension
          ? outOfScope("memory", memoryId)
          : toolErr(`Memory "${memoryId}" not found.`, {
              data: { yourAgentId },
            });
      }

      // Permission check: own agent-scoped memories, or the lead for swarm-scoped ones
      const agent = extension ? undefined : await getAgentById(requestInfo.agentId!);
      const principal = extension ?? {
        kind: "agent" as const,
        agentId: requestInfo.agentId!,
        isLead: agent?.isLead ?? false,
      };
      const decision = can({
        principal,
        verb: "memory.delete.any",
        resource: { kind: "owned", ownerAgentId: memory.agentId, scope: memory.scope },
        source: "mcp",
      });
      if (!decision.allow) {
        return extension
          ? outOfScope("memory", memoryId)
          : toolErr(
              "Permission denied. You can only delete your own agent-scoped memories; only the lead can delete swarm memories.",
              { data: { yourAgentId } },
            );
      }

      const actorId = extension ? extensionActorId(extension) : requestInfo.agentId!;
      const gated = isMemoryWriteGated();
      if (gated) {
        const veto = await gateMemoryWrite({
          operation: "delete",
          writer: toolWriter(requestInfo, {
            agentId: actorId,
            isLead: !extension && (agent?.isLead ?? false),
          }),
          target: await memoryDocumentTarget(memory),
        });
        if (veto) {
          return toolErr(memoryWriteBlockedMessage("delete", veto), {
            data: { yourAgentId },
          });
        }
      }

      let deleted: boolean;
      try {
        // A judged delete commits only if the row is still the version the hook saw.
        deleted = await store.delete(memoryId, actorId, gated ? judgedRow(memory) : undefined);
      } catch (err) {
        if (!(err instanceof MemoryWriteConflictError)) throw err;
        return toolErr(`Memory delete failed: ${err.message}`, {
          data: { yourAgentId },
        });
      }

      const message = deleted
        ? `Memory "${memoryId}" deleted.`
        : `Failed to delete memory "${memoryId}".`;
      return deleted
        ? toolOk(message, { data: { yourAgentId } })
        : toolErr(message, { data: { yourAgentId } });
    },
  );
};

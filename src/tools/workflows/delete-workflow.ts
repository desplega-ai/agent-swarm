import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { deleteWorkflow } from "@/be/db";
import { checkManagedWrite, ManagedAssetError } from "@/be/extensions/managed-lock";
import { getStorage } from "@/be/storage";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";
import { denyUnless } from "@/tools/write-gate";

export const registerDeleteWorkflowTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "delete-workflow",
    {
      title: "Delete Workflow",
      annotations: { destructiveHint: true },
      description: "Delete a workflow by ID. This also removes all associated runs and steps.",
      inputSchema: z.object({
        id: z.string().uuid().describe("Workflow ID to delete"),
      }),
      outputSchema: swarmToolOutputSchema(),
    },
    async ({ id }, requestInfo) => {
      const denied = await denyUnless(
        requestInfo,
        "workflow.write.any",
        "Changing workflows requires a lead agent, operator, or user.",
      );
      if (denied) return denied;
      try {
        const deleted = await getStorage().transaction(async () => {
          await checkManagedWrite("workflow", id, "delete", requestInfo.agentId);
          return deleteWorkflow(id, "mcp");
        });
        if (!deleted) {
          return toolErr(`Workflow not found: ${id}`);
        }
        return toolOk(`Deleted workflow ${id}.`);
      } catch (err) {
        if (err instanceof ManagedAssetError) throw err;
        return toolErr(String(err));
      }
    },
  );
};

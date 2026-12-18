import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { deleteWorkflowFor } from "@/be/resources/workflows";
import { writePrincipal } from "@/http/request-principal";
import {
  createToolRegistrar,
  resourceErrorToToolErr,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";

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
      const principal = await writePrincipal(
        getCurrentRequestAuth(),
        requestInfo.agentId,
        "anonymous-agent",
      );
      try {
        await deleteWorkflowFor(principal, id, { source: "mcp" });
        return toolOk(`Deleted workflow ${id}.`);
      } catch (err) {
        const refused = resourceErrorToToolErr(err, { yourAgentId: requestInfo.agentId });
        if (refused) return refused;
        return toolErr(String(err));
      }
    },
  );
};

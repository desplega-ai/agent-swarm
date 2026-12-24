import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import { assertCanWriteWorkflow, patchWorkflowFor } from "@/be/resources/workflows";
import { writePrincipal } from "@/http/request-principal";
import {
  createToolRegistrar,
  findLongScriptTimeoutHint,
  resourceErrorToToolErr,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";
import { WorkflowNodePatchSchema } from "@/types";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";
import { getExecutorRegistry } from "@/workflows";
import { agentMaySetServerRefInput } from "@/workflows/input";
import { withSaveWarnings, workflowSaveWarnings } from "@/workflows/readiness";

export const registerPatchWorkflowNodeTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "patch-workflow-node",
    {
      title: "Patch Workflow Node",
      annotations: { destructiveHint: false },
      description:
        "Partially update a single node in a workflow definition. " +
        "Merges the provided fields into the existing node. " +
        "Creates a version snapshot before applying changes.",
      inputSchema: z.object({
        id: z.string().uuid().describe("Workflow ID"),
        nodeId: z.string().describe("Node ID to update"),
        ...WorkflowNodePatchSchema.shape,
      }),
      outputSchema: swarmToolOutputSchema({
        workflow: z.unknown().optional(),
        versionCreated: z.number().optional(),
        warnings: z.array(z.string()).optional(),
      }),
    },
    async ({ id, nodeId, ...nodeFields }, requestInfo) => {
      const principal = await writePrincipal(
        getCurrentRequestAuth(),
        requestInfo.agentId,
        "anonymous-agent",
      );
      try {
        assertCanWriteWorkflow(principal, "mcp");
      } catch (err) {
        const refused = resourceErrorToToolErr(err, { yourAgentId: requestInfo.agentId });
        if (refused) return refused;
        throw err;
      }
      try {
        const updatedBy =
          (await resolveTaskAuditUserId(requestInfo.auditSourceTaskId, requestInfo.agentId)) ??
          undefined;

        const result = await patchWorkflowFor(
          principal,
          {
            id,
            patch: { update: [{ nodeId, node: nodeFields }] },
            registry: getExecutorRegistry(),
            snapshotAgentId: requestInfo.agentId,
            serverRefInputAllowed:
              !!requestInfo.agentId && (await agentMaySetServerRefInput(requestInfo.agentId)),
            updates: updatedBy !== undefined ? { updatedBy } : {},
          },
          { source: "mcp" },
        );
        if (!result.ok) {
          if (result.reason === "patch") {
            return toolErr(`Patch errors: ${result.errors.join("; ")}`);
          }
          if (result.reason === "forbidden") return toolErr(result.errors.join("; "));
          return toolErr(`Invalid definition: ${result.errors.join("; ")}`);
        }
        const { workflow, version } = result;

        const patchedNode = result.definition.nodes.find((node) => node.id === nodeId);
        const longScriptTimeoutHint = findLongScriptTimeoutHint([
          { id: nodeId, type: patchedNode?.type, config: nodeFields.config },
        ]);

        const warnings = await workflowSaveWarnings(result.definition, getExecutorRegistry());
        return toolOk(
          withSaveWarnings(`Patched node "${nodeId}" in workflow "${workflow.name}".`, warnings),
          {
            details: withSaveWarnings(
              `Patched node "${nodeId}" in workflow "${workflow.name}" (${id}). Version ${version} snapshot created.`,
              warnings,
            ),
            data: {
              workflow,
              versionCreated: version ?? undefined,
              ...(warnings.length > 0 ? { warnings } : {}),
              ...(longScriptTimeoutHint ? { longScriptTimeoutHint } : {}),
            },
          },
        );
      } catch (err) {
        const refused = resourceErrorToToolErr(err, { yourAgentId: requestInfo.agentId });
        if (refused) return refused;
        return toolErr(String(err));
      }
    },
  );
};

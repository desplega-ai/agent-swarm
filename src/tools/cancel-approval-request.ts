import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAgentById, getApprovalRequestById } from "@/be/db";
import { extensionActorId } from "@/extensions/principal";
import { can, type RbacPrincipal } from "@/rbac";
import {
  createToolRegistrar,
  requestExtension,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";
import { cancelApprovalRequest } from "@/workflows/approval-cancel";

export const cancelApprovalRequestInputSchema = z.object({
  requestId: z.uuid().describe("The ID of the approval request to cancel."),
  reason: z.string().max(500).optional().describe("Reason for cancellation."),
});

export const cancelApprovalRequestOutputSchema = swarmToolOutputSchema({
  yourAgentId: z.string().optional(),
  approvalRequest: z.looseObject({}).optional(),
  alreadyCancelled: z.boolean().optional(),
  runCancelled: z.boolean().optional(),
});

export const registerCancelApprovalRequestTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "cancel-approval-request",
    {
      title: "Cancel approval request",
      description:
        "Cancel a pending approval request by id. Allowed for a lead agent, or for the agent that owns the request's source task or, for a workflow approval, the agent its run acts as. If the request gates a running or waiting workflow run, that run is cancelled too. A request whose explicit timeout passed is already 'timeout' and cannot be cancelled.",
      annotations: { destructiveHint: true },
      inputSchema: cancelApprovalRequestInputSchema,
      outputSchema: cancelApprovalRequestOutputSchema,
    },
    async ({ requestId, reason }, info) => {
      const extension = requestExtension(info);
      let principal: RbacPrincipal;
      let resolvedBy: string;
      if (extension) {
        // Fail closed before inspecting status so an extension cannot probe foreign request IDs
        // or statuses.
        const existing = await getApprovalRequestById(requestId);
        const decision = can({
          principal: extension,
          verb: "approval.cancel.any",
          resource: { kind: "owned", ownerAgentId: existing?.createdByAgentId ?? null },
          source: "mcp",
        });
        if (!existing || !decision.allow) {
          return toolErr(
            `Forbidden: approval request "${requestId}" was not created by this extension.`,
            { data: { code: "forbidden" } },
          );
        }
        principal = extension;
        resolvedBy = extensionActorId(extension);
      } else {
        if (!info.agentId) {
          return toolErr('Agent ID not found. Set the "X-Agent-ID" header.');
        }
        const agent = await getAgentById(info.agentId);
        principal = { kind: "agent", agentId: info.agentId, isLead: agent?.isLead ?? false };
        resolvedBy = info.agentId;
      }
      const result = await cancelApprovalRequest({
        id: requestId,
        reason,
        principal,
        resolvedBy,
        source: "mcp",
      });
      if (!result.ok) {
        return toolErr(result.message, {
          data: {
            yourAgentId: info.agentId,
            ...(extension && result.status === 403 ? { code: "forbidden" } : {}),
          },
        });
      }
      const data = {
        yourAgentId: info.agentId,
        approvalRequest: result.request,
        alreadyCancelled: result.alreadyCancelled,
        runCancelled: result.runCancelled,
      };
      const message = result.alreadyCancelled
        ? `Approval request "${requestId}" was already cancelled.`
        : `Approval request "${requestId}" cancelled${result.runCancelled ? ", and its workflow run with it" : ""}.`;
      return toolOk(message, { data, details: JSON.stringify(data, null, 2) });
    },
  );
};

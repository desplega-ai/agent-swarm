import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AssetForkError, forkAsset } from "@/be/assets/fork";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import { assetForkPrincipal } from "@/http/request-principal";
import { AssetForkKindSchema, ForkPackageDependencySchema } from "@/types";
import { authUserId, getCurrentRequestAuth } from "@/utils/request-auth-context";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "./utils";

export const registerAssetForkTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "asset-fork",
    {
      title: "Fork Asset",
      description:
        "Create an independent asset copy under a new name. The caller needs source access and destination permission. Schedules and workflows start disabled. Package references remain explicit. Profile setup text remains inert.",
      annotations: { openWorldHint: false, destructiveHint: false },
      rbac: {
        ungated:
          "forkAsset checks source visibility and the destination permission inside the copy transaction for each asset kind and scope",
      },
      inputSchema: z.object({
        kind: z
          .enum(["script", "schedule", "workflow", "skill", "agent-profile"])
          .describe("Source asset kind."),
        id: z.string().uuid(),
        name: z.string().describe("New name for the independent copy."),
      }),
      outputSchema: swarmToolOutputSchema({
        kind: AssetForkKindSchema.optional(),
        id: z.string().optional(),
        name: z.string().optional(),
        dependencies: z.array(z.looseObject(ForkPackageDependencySchema.shape)).optional(),
        status: z.number().optional(),
      }),
    },
    async (input, requestInfo) => {
      try {
        const result = await forkAsset(input, {
          source: "mcp",
          resolve: async () => {
            const auth = getCurrentRequestAuth();
            return {
              principal: await assetForkPrincipal(auth, requestInfo.agentId),
              actor:
                authUserId(auth) ??
                (await resolveTaskAuditUserId(requestInfo.auditSourceTaskId, requestInfo.agentId)),
            };
          },
        });
        return toolOk("Independent asset copy created.", { data: result });
      } catch (error) {
        if (!(error instanceof AssetForkError)) throw error;
        return toolErr(error.message, { data: { status: error.status } });
      }
    },
  );
};

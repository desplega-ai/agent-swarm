import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { restoreReplacedAsset } from "@/be/extensions/replaced-assets";
import { restoreFailure } from "@/be/extensions/replacement-error";
import { restoreCaller } from "@/be/extensions/restore-authorization";
import { RestoreAssetResultSchema } from "@/types";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "./utils";

export const registerExtensionRestoreAssetTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "extension-restore-asset",
    {
      title: "Restore an extension asset",
      description:
        "Save a recovery copy and restore one reviewed asset. A Lead must supply the approval request ID for the exact revision. Only an admin or operator can restore directly.",
      annotations: { destructiveHint: true, openWorldHint: false, idempotentHint: true },
      rbac: { permission: "extension.write" },
      inputSchema: z
        .object({
          extensionId: z
            .string()
            .uuid()
            .describe("Installation ID from extension-replaced-assets."),
          kind: z
            .enum(["script", "skill", "workflow", "schedule"])
            .describe("Reviewed asset kind."),
          assetId: z.string().uuid().describe("Original asset ID."),
          reviewRevision: z
            .string()
            .min(1)
            .max(256)
            .describe("Revision from extension-replaced-assets."),
          approvalRequestId: z
            .string()
            .uuid()
            .optional()
            .describe("For a Lead, the system review request ID with the admin decision."),
        })
        .strict(),
      outputSchema: swarmToolOutputSchema({
        asset: z
          .looseObject({
            ...RestoreAssetResultSchema.shape.asset.shape,
            id: z.string(),
            managedBy: z.looseObject(RestoreAssetResultSchema.shape.asset.shape.managedBy.shape),
          })
          .optional(),
        recoveryCopyId: z.string().optional(),
        status: z.number().optional(),
      }),
    },
    async (input, requestInfo) => {
      if (requestInfo.callOrigin === "script-sdk" || requestInfo.callOrigin === "extension") {
        return toolErr("Scripts and extensions cannot restore an asset.", {
          data: { status: 403 },
        });
      }
      try {
        // Keep the authenticated caller. A proxy using the shared API key loses the user.
        const result = await restoreReplacedAsset(
          input,
          restoreCaller(getCurrentRequestAuth(), requestInfo.agentId, "mcp"),
        );
        return toolOk("The server restored the asset and saved a recovery copy.", { data: result });
      } catch (error) {
        const failure = restoreFailure(error);
        return toolErr(failure.message, { data: { status: failure.status } });
      }
    },
  );
};

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { createToolRegistrar, swarmToolOutputSchema, toolOk } from "@/tools/utils";
import { ExtensionAssetKindSchema } from "@/types";
import { proxyExtensionsApi } from "./extension-common";

export const registerExtensionAssetDetachTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "extension-asset-detach",
    {
      title: "Extension Asset Detach",
      description:
        "Detach a script, schedule, workflow, skill, app or page from the extension that manages it. The extension fields of a managed asset are read-only, and a write to one fails with reason managed_by_extension. After the detach, the asset is freely editable and extension upgrades skip it. Deletes and copies nothing, and a second call changes nothing. An agent profile cannot be detached: only its extension updates or removes it. Requires the agent that installed the extension, a lead, the operator, or a dashboard user.",
      annotations: { openWorldHint: false, idempotentHint: true },
      inputSchema: z
        .object({
          kind: ExtensionAssetKindSchema.describe("The asset kind."),
          id: z.string().min(1).describe("The asset ID."),
        })
        .strict(),
      outputSchema: swarmToolOutputSchema({
        kind: z.string().optional(),
        id: z.string().optional(),
        name: z.string().optional(),
        detached: z.boolean().optional(),
        managedBy: z
          .looseObject({
            extensionId: z.string().optional(),
            extensionName: z.string().optional(),
            state: z.string().optional(),
          })
          .optional(),
      }),
    },
    async (args, requestInfo) =>
      proxyExtensionsApi({
        method: "POST",
        path: `/api/assets/${args.kind}/${encodeURIComponent(args.id)}/detach`,
        requestInfo,
        success: (data) => {
          const result = data as {
            name?: string;
            detached?: boolean;
            managedBy?: { extensionName?: string };
          };
          const from = result.managedBy?.extensionName ?? "its extension";
          return toolOk(
            result.detached
              ? `Detached ${args.kind} "${result.name}" from ${from}. It is now editable, and extension upgrades skip it.`
              : `${args.kind} "${result.name}" was already detached from ${from}.`,
            { data: result },
          );
        },
      }),
  );
};

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { listReplacedAssets } from "@/be/extensions/replaced-assets";
import { ReplacedAssetSchema } from "@/types";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";
import { EXTENSION_TRANSPORT_ERROR } from "./extension-common";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "./utils";

export const registerExtensionReplacedAssetsTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "extension-replaced-assets",
    {
      title: "List replaced extension assets",
      description:
        "List preserved local copies, changed field names and review revisions. The result excludes field values.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({}).strict(),
      outputSchema: swarmToolOutputSchema({
        assets: z
          .array(z.looseObject({ ...ReplacedAssetSchema.shape, assetId: z.string() }))
          .optional(),
      }),
    },
    async () => {
      if (!getCurrentRequestAuth()) return toolErr(EXTENSION_TRANSPORT_ERROR);
      const assets = await listReplacedAssets();
      return toolOk(`Found ${assets.length} preserved copies.`, { data: { assets } });
    },
  );
};

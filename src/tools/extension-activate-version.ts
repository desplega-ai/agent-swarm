import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { createToolRegistrar, toolOk } from "@/tools/utils";
import {
  coerceExtensionSummary,
  extensionToolOutputSchema,
  grantSummary,
  proxyExtensionsApi,
} from "./extension-common";

export const registerExtensionActivateVersionTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "extension-activate-version",
    {
      title: "Extension Activate Version",
      description:
        "Activate a stored extension version, reloading it if enabled. Requires a lead, operator, or dashboard user. Activation is consent: when the caller may grant runtime operations (an admin), or the version is exactly the catalog entry of its name in this image, the version first gets the supported operations its code uses. Without consent, an upgrade keeps the runtime grants that the extension already has; a rollback keeps none. A version that would still run as the extension without a grant for operations its code uses is refused. So is one with calls that the scan cannot match to a grant, without consent or on the first upgrade of a legacy installation (runtime_grants_missing lists them): an admin activates or grants it, or pass force: true.",
      annotations: { openWorldHint: false },
      inputSchema: z
        .object({
          id: z.string().uuid().describe("Installed extension ID from extension-list."),
          version: z.number().int().min(1).describe("Stored version number to activate."),
          force: z
            .boolean()
            .optional()
            .describe(
              "Activate even without a grant for operations the version's code uses, and grant nothing. Each call to one is then denied.",
            ),
        })
        .strict(),
      outputSchema: extensionToolOutputSchema,
    },
    async (args, requestInfo) =>
      proxyExtensionsApi({
        method: "POST",
        path: `/api/extensions/${args.id}/activate-version`,
        body: { version: args.version, ...(args.force === undefined ? {} : { force: args.force }) },
        requestInfo,
        success: (data) => {
          const extension = coerceExtensionSummary((data as { extension?: unknown }).extension);
          const grants = grantSummary(data, false);
          const version =
            extension.activeVersion === undefined
              ? ""
              : ` Version ${extension.activeVersion} is active.`;
          return toolOk(`Extension activated.${version}${grants.text ? ` ${grants.text}` : ""}`, {
            data: { ...extension, ...grants.data },
          });
        },
      }),
  );
};

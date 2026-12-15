import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { createToolRegistrar, toolOk } from "@/tools/utils";
import { checkExtensionInstallSource, ExtensionManifestSchema } from "@/types";
import {
  coerceExtensionSummary,
  extensionToolOutputSchema,
  proxyExtensionsApi,
} from "./extension-common";

export const EXTENSION_INSTALL_DESCRIPTION =
  "Install a catalog template by name, or supply an inline manifest and its files. " +
  "These sources are mutually exclusive. Inline bundles require EXTENSION_ALLOW_INLINE_INSTALL and an authorized Lead, operator, or dashboard user. " +
  "Workers can install catalog templates and stage versions of their own packages. " +
  "Hooks are optional. A package needs hooks or at least one asset. Configuration requires hooks. " +
  "The installation ID and active version identify execution. The API creates no worker. " +
  "Review supported operations in the catalog and version detail before activation. Updates requesting additional operations remain staged. " +
  "Scripts become directly callable as their real caller. Schedules, workflows, and skills remain disabled until an authorized caller enables the package. " +
  "Use extension-enable to enable a new installation. Fetch GET /api/extensions/type-defs before writing hooks.";

const extensionInstallInputSchema = z
  .object({
    template: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Name of a predefined extension from extension-catalog. Mutually exclusive with manifest and files.",
      ),
    manifest: ExtensionManifestSchema.optional().describe(
      "Inline bundle manifest. Requires files. Needs EXTENSION_ALLOW_INLINE_INSTALL and a lead, operator, or dashboard-user caller.",
    ),
    files: z
      .record(z.string(), z.string())
      .optional()
      .describe("Inline bundle files keyed by relative path. Requires manifest."),
    priority: z.number().int().optional().describe("Handler priority. Lower values run first."),
    config: z.record(z.string(), z.unknown()).optional().describe("Extension configuration."),
  })
  .strict()
  .superRefine(checkExtensionInstallSource);

function extensionInstallResult(data: unknown, fallbackName: string) {
  const body = data as {
    extension?: unknown;
    contentDeduped?: unknown;
  };
  const extension = coerceExtensionSummary(body.extension);
  const name = extension.name ?? fallbackName;
  const version = typeof extension.version === "number" ? ` v${extension.version}` : "";
  const deduped = body.contentDeduped === true ? " Content was unchanged." : "";
  const enableInstruction =
    "A lead, operator, or dashboard user can enable it with `extension-enable` or `POST /api/extensions/{id}/enable`.";

  return toolOk(`Extension \`${name}\`${version} installed.${deduped} ${enableInstruction}`, {
    data: {
      ...extension,
      name,
      contentDeduped: body.contentDeduped === true,
    },
  });
}

export const registerExtensionInstallTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "extension-install",
    {
      title: "Extension Install",
      description: EXTENSION_INSTALL_DESCRIPTION,
      annotations: { openWorldHint: false },
      inputSchema: extensionInstallInputSchema,
      outputSchema: extensionToolOutputSchema,
    },
    async (args, requestInfo) =>
      proxyExtensionsApi({
        method: "POST",
        path: "/api/extensions/install",
        body: args,
        requestInfo,
        success: (data) =>
          extensionInstallResult(data, args.template ?? args.manifest?.name ?? "extension"),
      }),
  );
};

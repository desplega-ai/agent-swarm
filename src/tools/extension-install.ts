import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { createToolRegistrar, toolOk } from "@/tools/utils";
import {
  checkExtensionInstallSource,
  ExtensionManifestSchema,
  ExtensionRegistryInstallSchema,
} from "@/types";
import {
  coerceExtensionSummary,
  extensionToolOutputSchema,
  grantSummary,
  proxyExtensionsApi,
} from "./extension-common";

export const EXTENSION_INSTALL_DESCRIPTION =
  "Install an extension from the catalog by `template` name (extension-catalog, GET /api/extensions/catalog), or inline with `manifest` plus a `files` map keyed by relative path. `assets.hooks` is optional: an extension without hooks has no handlers and must declare at least one asset. `template` and `manifest`/`files` are mutually exclusive. Inline installs are accepted only when the deployment sets EXTENSION_ALLOW_INLINE_INSTALL=true, and only from lead, operator and dashboard-user callers. Workers are denied (403) and stay catalog-only; with the flag off the call fails with inline_install_disabled. `registry` names one version of an extension in the remote registry: only an admin may install it, so an agent always gets registry_install_requires_admin with the marketplace link to give to an admin. Before writing an inline extension, fetch the hook contract: GET /api/extensions/type-defs returns swarm-extension.d.ts. Install creates the extension, its ext:<name> agent and every asset it declares (scripts, and disabled schedules, workflows and skills). Any authenticated agent may install from the catalog; the installing agent is recorded as createdByAgentId. Workers may install subsequent versions only for their own extensions; those versions remain inactive. Install is consent: catalog content of this image, or a caller who may grant runtime operations (an admin), grants the installed version the supported operations its code uses. Without consent, an upgrade keeps the runtime grants that the extension already has. A lead that may activate also activates a new version of an enabled extension; a version that needs an operation the extension does not have yet stays staged until an admin activates it. A new extension remains disabled until a lead, operator, or dashboard user enables it with extension-enable.";

const extensionInstallInputSchema = z
  .object({
    template: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Name of a predefined extension from extension-catalog. Mutually exclusive with manifest and files.",
      ),
    registry: ExtensionRegistryInstallSchema.optional().describe(
      "One version of a remote registry extension. Refused for every agent, the Lead included: the error holds the marketplace link for an admin.",
    ),
    manifest: ExtensionManifestSchema.optional().describe(
      "Inline extension manifest. Requires files. Needs EXTENSION_ALLOW_INLINE_INSTALL and a lead, operator, or dashboard-user caller.",
    ),
    files: z
      .record(z.string(), z.string())
      .optional()
      .describe("Inline extension files keyed by relative path. Requires manifest."),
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
  const grants = grantSummary(data, true);
  const installed = grants.data.installedVersion;
  const version = installed === undefined ? "" : ` v${installed}`;
  const deduped = body.contentDeduped === true ? " Content was unchanged." : "";
  const enableInstruction =
    extension.enabled === true
      ? ""
      : " A lead, operator, or dashboard user can enable it with `extension-enable` or `POST /api/extensions/{id}/enable`.";

  return toolOk(
    `Extension \`${name}\`${version} installed.${deduped}${grants.text ? ` ${grants.text}` : ""}${enableInstruction}`,
    {
      data: {
        ...extension,
        name,
        contentDeduped: body.contentDeduped === true,
        ...grants.data,
      },
    },
  );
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
          extensionInstallResult(
            data,
            args.template ?? args.registry?.name ?? args.manifest?.name ?? "extension",
          ),
      }),
  );
};

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {
  AppMigrationReportOutputSchema,
  AppMigrationSchema,
  ForceElementBreakSchema,
  unexpectedMigrationDetails,
} from "@/apps/schema-migrate";
import { appWriteTypesWarnings } from "@/apps/script-types";
import { createAppFor, replaceAppFor } from "@/be/resources/apps";
import { appManager, unlessManaged } from "@/tools/app-write-response";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";

export const registerAppUpsertTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "app-upsert",
    {
      title: "Create or update an app",
      description:
        'Stores a schema-backed app definition with models, queries/actions, pages, reusable elements, optional userConfig fields, an optional top-level theme (a dashboard preset slug for the app\'s canvas: hive (stock; omit to inherit the viewer\'s theme), meadow, iris, rose, cobalt, ember, carbon, paper (the warm editorial paper look), plus the classic presets github, vscode, material, solarized, tokyo, monokai, gruvbox, catppuccin; viewers can override it per-user; unknown slugs degrade to the viewer\'s dashboard theme), and an optional top-level icon shown on the dashboard Apps page, one of { type: "lucide", icon: "<kebab-case lucide icon name>", color?: "#RRGGBB" } (an unrecognized name shows a generic default), { type: "url", url: "https://..." } (https only, no credentials), or { type: "agent-fs", path: "/apps/<appId>/icon.png" } (swarm drive; add orgId and driveId for another drive); the dashboard shows a glyph when an image cannot load, and a patch replaces icon whole, and an optional top-level title (at most 80 characters) that the dashboard shows instead of name, then returns its dashboard URL. userConfig is versioned schema only; each user\'s values are stored separately, survive rollback, and schema changes are always compatible. Pages may bind a declared field read-only at exactly /user/<field>; pure and bound reusable elements must receive that value through a prop. Elements are private by default: pure elements read declared props, allow $item/$index inside repeats, may expose one leaf ElementSlot, and cannot invoke actions; bound elements may use the defining app\'s queries/actions, while exported bound elements cannot navigate. Prop kinds include enum with a required non-empty enum values array. Pages or elements reuse them with literal ElementRef targets, and cross-app refs require export: true. Zero-model pure-UI apps are valid. Pass appId to update; breaking a referenced export is blocked by the compatibility gate unless forceElementBreak explicitly names it.',
      annotations: { destructiveHint: false },
      rbac: { permission: "app.manage" },
      inputSchema: z.object({
        name: z.string().min(1).describe("Human-readable app name."),
        description: z.string().optional().describe("Optional short app description."),
        definition: z
          .unknown()
          .describe(
            "App models, reusable pure/bound elements, named queries/actions, and json-render pages.",
          ),
        appId: z.string().min(1).optional().describe("Existing app ID to update."),
        migration: AppMigrationSchema.optional().describe(
          "Explicit per-column directives for an update's lossy schema changes. Requires appId.",
        ),
        forceElementBreak: ForceElementBreakSchema.optional().describe(
          "Exported element names whose known consumers may be broken by this update. Requires appId and should only be used to abandon those consumers explicitly.",
        ),
      }),
      outputSchema: swarmToolOutputSchema({
        appId: z.string().optional(),
        url: z.string().optional(),
        migration: AppMigrationReportOutputSchema.optional(),
        warnings: z.array(z.string()).optional(),
        issues: z
          .array(z.looseObject({ path: z.string().optional(), message: z.string().optional() }))
          .optional(),
      }),
    },
    async (input, requestInfo) => {
      if (!requestInfo.agentId) {
        return toolErr('Agent ID not found. Set the "X-Agent-ID" header.');
      }
      const manager = await appManager(requestInfo.agentId, input.appId);
      if ("refused" in manager) return manager.refused;
      const context = { source: "mcp", writer: { agentId: requestInfo.agentId } } as const;

      if (input.appId) {
        const appId = input.appId;
        let warnings: string[] = [];
        const written = await unlessManaged(() =>
          replaceAppFor(
            manager.principal,
            appId,
            {
              name: input.name,
              description: input.description,
              definition: { value: input.definition },
              migration: input.migration,
              forceElementBreak: input.forceElementBreak,
              onWritten: async (app) => {
                warnings = await appWriteTypesWarnings(app.id);
              },
            },
            context,
          ),
        );
        if ("refused" in written) return written.refused;
        const result = written.value;
        if (!result.ok) {
          const issueDetails = { details: JSON.stringify({ issues: result.issues }, null, 2) };
          switch (result.reason) {
            case "not-found":
              return toolErr(`App ${appId} not found.`, {
                data: { appId, url: `/apps/${appId}` },
              });
            case "invalid-definition":
              return toolErr("Invalid app definition.", {
                ...issueDetails,
                data: { issues: result.issues },
              });
            case "invalid-migration":
              return toolErr("Invalid app schema migration.", {
                ...issueDetails,
                data: { issues: result.issues },
              });
            case "snapshot-failed":
              return toolErr("Failed to snapshot app; update was not applied.");
            default:
              return toolErr("Failed to apply app schema migration; update was not applied.", {
                details: unexpectedMigrationDetails(result.error),
              });
          }
        }
        const app = result.app;
        if (!app) return toolErr("Failed to save app.");
        const url = `/apps/${app.id}`;
        return toolOk(`App "${app.name}" saved.`, {
          details: [`App: ${url}`, ...warnings].join("\n"),
          data: {
            appId: app.id,
            url,
            migration: result.migration,
            ...(warnings.length > 0 ? { warnings } : {}),
          },
        });
      }

      if (input.migration)
        return toolErr("migration requires appId; new apps have no rows to migrate.");
      if (input.forceElementBreak)
        return toolErr("forceElementBreak requires appId; new apps have no consumers to break.");
      const created = await createAppFor(
        manager.principal,
        { name: input.name, description: input.description, definition: input.definition },
        context,
      );
      if (!created.ok) {
        return toolErr("Invalid app definition.", {
          details: JSON.stringify({ issues: created.issues }, null, 2),
          data: { issues: created.issues },
        });
      }
      const app = created.app;
      const url = `/apps/${app.id}`;
      const warnings = await appWriteTypesWarnings(app.id);
      return toolOk(`App "${app.name}" saved.`, {
        details: [`App: ${url}`, ...warnings].join("\n"),
        data: { appId: app.id, url, ...(warnings.length > 0 ? { warnings } : {}) },
      });
    },
  );
};

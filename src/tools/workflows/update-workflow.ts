import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { authorizeAssetKeyWrite } from "@/be/asset-key-auth";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import { getWorkflow } from "@/be/db";
import { ManagedAssetError } from "@/be/extensions/managed-lock";
import { getStorage } from "@/be/storage";
import {
  createToolRegistrar,
  findLongScriptTimeoutHint,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";
import { denyUnless } from "@/tools/write-gate";
import {
  AssetKeySchema,
  AutomationIntegrationIdSchema,
  CooldownConfigSchema,
  InputValueSchema,
  TriggerConfigSchema,
  WorkflowDefinitionSchema,
} from "@/types";
import { getExecutorRegistry } from "@/workflows";
import { definitionNodeIds, validateDefinition } from "@/workflows/definition";
import {
  agentMaySetServerRefInput,
  serverRefInputDeniedMessage,
  serverRefInputKeys,
} from "@/workflows/input";
import { workflowModelErrors } from "@/workflows/model-validation";
import { withSaveWarnings, workflowSaveWarnings } from "@/workflows/readiness";
import { snapshotAndUpdateWorkflow } from "@/workflows/version";

export const registerUpdateWorkflowTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "update-workflow",
    {
      title: "Update Workflow",
      annotations: { destructiveHint: false },
      description:
        "Update an existing workflow's name, description, definition, triggers, cooldown, input, triggerSchema, or enabled state. " +
        "Creates a version snapshot before applying changes. " +
        "TRIGGER SCHEMA: pass 'triggerSchema' as a JSON-Schema object to set/replace, or 'null' to clear. " +
        "Supported JSON-Schema keywords: type, required, properties, enum, const, items (recursive into arrays). " +
        "Other JSON-Schema keywords (oneOf/anyOf/$ref/pattern/format/additionalProperties) are silently ignored. " +
        "WEBHOOK VERIFICATION: webhook triggers use hmacSecret for all verification formats. " +
        "Omit verification for legacy HMAC-SHA256 over the raw body with fallback header scanning; " +
        "or set verification to { format: 'hmac-sha256', header }, { format: 'hmac-sha1', header }, { format: 'timestamped-hmac-sha256', header, toleranceSeconds? }, " +
        "{ format: 'token-equality', header }, or { format: 'standard-webhooks', toleranceSeconds? } " +
        "(standardwebhooks.com: webhook-id/webhook-timestamp/webhook-signature headers, hmacSecret is the whsec_ signing secret). " +
        "WEBHOOK DELIVERY FILTER: optional filter on a webhook trigger drops deliveries after signature verification and before any run is saved " +
        "(200 { skipped: true, reason }). filter.headers and filter.body are allowlists (a string or an array of scalars); every field must match. " +
        "Header names are case-insensitive; values and JSON paths are exact, with no type coercion. " +
        'preset "github" | "gitlab" | "standard-webhooks" selects where the deprecated events allowlist is read ' +
        "(X-GitHub-Event, X-Gitlab-Event, or JSON body type). events and eventHeader still work and are AND-ed with filter; eventHeader overrides preset. " +
        "Omit filter and events to accept every delivery.",
      inputSchema: z.object({
        id: z.string().uuid().describe("Workflow ID to update"),
        key: AssetKeySchema.optional().describe("Move to a logical namespace."),
        name: z.string().optional().describe("New name for the workflow"),
        description: z.string().optional().describe("New description"),
        definition: WorkflowDefinitionSchema.optional().describe("New workflow definition"),
        triggers: z
          .array(TriggerConfigSchema)
          .optional()
          .describe(
            "Replacement trigger list. A webhook trigger accepts filter (headers and body allowlists) and preset (github, gitlab, standard-webhooks). events and eventHeader remain a deprecated alias of one filter clause. Verification formats: legacy omitted verification, hmac-sha256, hmac-sha1, timestamped-hmac-sha256, token-equality, standard-webhooks.",
          ),
        cooldown: CooldownConfigSchema.optional()
          .nullable()
          .describe("New cooldown configuration (null to remove)"),
        params: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Set the workflow parameters."),
        requiredParams: z
          .array(z.string())
          .optional()
          .describe("Set the required parameter names."),
        requires: z
          .array(AutomationIntegrationIdSchema)
          .optional()
          .describe("Set the required integrations."),
        input: z
          .record(z.string(), InputValueSchema)
          .optional()
          .nullable()
          .describe("New input values (null to remove)"),
        dir: z
          .string()
          .min(1)
          .startsWith("/")
          .optional()
          .nullable()
          .describe("Default working directory for all agent-task nodes (null to remove)"),
        vcsRepo: z
          .string()
          .min(1)
          .optional()
          .nullable()
          .describe("Default VCS repo for all agent-task nodes (null to remove)"),
        enabled: z.boolean().optional().describe("Enable or disable the workflow"),
        triggerSchema: z
          .record(z.string(), z.unknown())
          .optional()
          .nullable()
          .describe(
            "New trigger payload JSON-Schema (null to clear). " +
              "Supported keywords: type, required, properties, enum, const, items. " +
              "Other JSON-Schema keywords are silently ignored.",
          ),
      }),
      outputSchema: swarmToolOutputSchema({
        workflow: z.unknown().optional(),
        versionCreated: z.number().optional(),
        warnings: z.array(z.string()).optional(),
      }),
    },
    async (
      {
        id,
        key,
        name,
        description,
        definition,
        triggers,
        cooldown,
        input,
        dir,
        vcsRepo,
        enabled,
        triggerSchema,
        params,
        requiredParams,
        requires,
      },
      requestInfo,
    ) => {
      const denied = await denyUnless(
        requestInfo,
        "workflow.write.any",
        "Changing workflows requires a lead agent, operator, or user.",
      );
      if (denied) return denied;
      try {
        return await getStorage().transaction(async () => {
          // Check workflow exists
          const existing = await getWorkflow(id);
          if (!existing) {
            return toolErr(`Workflow not found: ${id}`);
          }

          // Validate new definition if provided
          if (definition) {
            const validation = validateDefinition(definition, getExecutorRegistry(), {
              legacyNodeIds: definitionNodeIds(existing.definition),
            });
            if (!validation.valid) {
              return toolErr(`Invalid definition: ${validation.errors.join("; ")}`);
            }
          }
          // A stored definition moving to another repo is judged again: its
          // static profiles now check against that repo's credential pool.
          const repoChanged =
            vcsRepo !== undefined && (vcsRepo ?? null) !== (existing.vcsRepo ?? null);
          const judged = definition ?? (repoChanged ? existing.definition : undefined);
          if (judged) {
            const modelErrors = await workflowModelErrors(judged, {
              vcsRepo: vcsRepo === undefined ? existing.vcsRepo : vcsRepo,
            });
            if (modelErrors.length > 0) {
              return toolErr(`Invalid definition: ${modelErrors.join("; ")}`);
            }
          }

          // New ref input, or a new definition over stored ref input, decides
          // where server-resolved values go: both need config.read.secrets.
          const refKeys =
            input !== undefined || params !== undefined || definition
              ? serverRefInputKeys(
                  input !== undefined ? input : existing.input,
                  params ?? existing.params,
                )
              : [];
          if (
            refKeys.length > 0 &&
            !(requestInfo.agentId && (await agentMaySetServerRefInput(requestInfo.agentId)))
          ) {
            return toolErr(serverRefInputDeniedMessage(refKeys));
          }

          const updatedBy =
            (await resolveTaskAuditUserId(requestInfo.auditSourceTaskId, requestInfo.agentId)) ??
            undefined;
          const assetKey =
            key === undefined
              ? undefined
              : await authorizeAssetKeyWrite(
                  key,
                  await resolveTaskAuditUserId(requestInfo.sourceTaskId, requestInfo.agentId),
                );
          // Snapshot + update in one transaction: concurrent full updates would
          // otherwise allocate the same version number, and the loser would
          // fail (or worse, commit with no history row).
          const { workflow, version } = await snapshotAndUpdateWorkflow(
            id,
            {
              key: assetKey,
              name,
              description,
              definition,
              triggers,
              cooldown: cooldown === null ? null : cooldown,
              input: input === null ? null : input,
              dir: dir === null ? null : dir,
              vcsRepo: vcsRepo === null ? null : vcsRepo,
              enabled,
              triggerSchema: triggerSchema === null ? null : triggerSchema,
              params,
              requiredParams,
              requires,
              updatedBy,
            },
            { changedByAgentId: requestInfo.agentId },
          );
          if (!workflow) {
            return toolErr(`Workflow not found: ${id}`);
          }
          const longScriptTimeoutHint = definition
            ? findLongScriptTimeoutHint(definition.nodes)
            : undefined;
          const warnings = await workflowSaveWarnings(workflow.definition, getExecutorRegistry());
          return toolOk(withSaveWarnings(`Updated workflow "${workflow.name}".`, warnings), {
            details: withSaveWarnings(
              `Updated workflow "${workflow.name}" (${id}). Version ${version.version} snapshot created.`,
              warnings,
            ),
            data: {
              workflow,
              versionCreated: version.version,
              ...(warnings.length > 0 ? { warnings } : {}),
              ...(longScriptTimeoutHint ? { longScriptTimeoutHint } : {}),
            },
          });
        });
      } catch (err) {
        if (err instanceof ManagedAssetError) throw err;
        return toolErr(String(err));
      }
    },
  );
};

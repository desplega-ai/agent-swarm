import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { authorizeAssetKeyWrite } from "@/be/asset-key-auth";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import { getWorkflow } from "@/be/db";
import { assertCanWriteWorkflow, updateWorkflowFor } from "@/be/resources/workflows";
import { writePrincipal } from "@/http/request-principal";
import {
  createToolRegistrar,
  findLongScriptTimeoutHint,
  resourceErrorToToolErr,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";
import {
  AssetKeySchema,
  CooldownConfigSchema,
  InputValueSchema,
  TriggerConfigSchema,
  WorkflowDefinitionSchema,
} from "@/types";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";
import { getExecutorRegistry } from "@/workflows";
import { definitionNodeIds, validateDefinition } from "@/workflows/definition";
import {
  agentMaySetServerRefInput,
  secretEnvDeniedMessage,
  secretEnvRefKeys,
  serverRefInputDeniedMessage,
  serverRefInputKeys,
} from "@/workflows/input";
import { workflowModelErrors } from "@/workflows/model-validation";
import { withSaveWarnings, workflowSaveWarnings } from "@/workflows/readiness";
import { ontologyTriggerSaveErrors } from "../../workflows/ontology-access";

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
      },
      requestInfo,
    ) => {
      const principal = await writePrincipal(
        getCurrentRequestAuth(),
        requestInfo.agentId,
        "anonymous-agent",
      );
      try {
        assertCanWriteWorkflow(principal, "mcp");
      } catch (err) {
        const refused = resourceErrorToToolErr(err, { yourAgentId: requestInfo.agentId });
        if (refused) return refused;
        throw err;
      }
      try {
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

        // Row and task event triggers: judged against the stored creator, whom the runs act as.
        const triggerErrors = await ontologyTriggerSaveErrors(existing, triggers);
        if (triggerErrors.length > 0) {
          return toolErr(`Invalid triggers: ${triggerErrors.join("; ")}`);
        }

        // New ref input, or a new definition over stored ref input, decides
        // where server-resolved values go: both need config.read.secrets.
        const refKeys =
          input !== undefined || definition
            ? serverRefInputKeys(input !== undefined ? input : existing.input, existing.params)
            : [];
        // Same for per-task secret bindings (secretEnv): a definition write that
        // carries them, or that replaces a definition that stores them, needs the
        // right, even when the bindings are unchanged.
        const secretEnvNodes = definition
          ? [
              ...new Set([
                ...secretEnvRefKeys(definition),
                ...secretEnvRefKeys(existing.definition),
              ]),
            ]
          : [];
        if (
          (refKeys.length > 0 || secretEnvNodes.length > 0) &&
          !(requestInfo.agentId && (await agentMaySetServerRefInput(requestInfo.agentId)))
        ) {
          return toolErr(
            [
              ...(refKeys.length > 0 ? [serverRefInputDeniedMessage(refKeys)] : []),
              ...(secretEnvNodes.length > 0 ? [secretEnvDeniedMessage(secretEnvNodes)] : []),
            ].join(" "),
          );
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
        const { workflow, version } = await updateWorkflowFor(
          principal,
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
            updatedBy,
          },
          { source: "mcp", changedByAgentId: requestInfo.agentId },
        );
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
      } catch (err) {
        const refused = resourceErrorToToolErr(err, { yourAgentId: requestInfo.agentId });
        if (refused) return refused;
        return toolErr(String(err));
      }
    },
  );
};

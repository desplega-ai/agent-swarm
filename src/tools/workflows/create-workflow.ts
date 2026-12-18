import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { authorizeAssetKeyWrite } from "@/be/asset-key-auth";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import { assertCanWriteWorkflow, createWorkflowFor } from "@/be/resources/workflows";
import { workerWritesRestricted } from "@/be/worker-write-restriction";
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
  AutomationIntegrationIdSchema,
  CooldownConfigSchema,
  InputValueSchema,
  TriggerConfigSchema,
  WorkflowDefinitionSchema,
} from "@/types";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";
import { getExecutorRegistry } from "@/workflows";
import { validateDefinition } from "@/workflows/definition";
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

export const registerCreateWorkflowTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "create-workflow",
    {
      title: "Create Workflow",
      annotations: { destructiveHint: false },
      description:
        "Create a new automation workflow. Key concepts:\n" +
        "- Nodes are linked via 'next' (string or port-based record).\n" +
        "- CROSS-NODE DATA: To use output from an upstream node, you MUST declare an 'inputs' mapping on the downstream node. " +
        'Example: inputs: { "cityData": "generate-city" } → then use {{cityData.taskOutput.field}} in config templates. ' +
        "Without 'inputs', built-in trigger/input/workflow/swarm/run context remains available, but upstream outputs do not. " +
        "Agent-task templates may interpolate trigger and declared upstream aliases. SECURITY: executable source for script/swarm-script nodes does not: " +
        "inline script source allows only input/workflow/swarm/run values, while named swarm-script source is not workflow-interpolated. " +
        "Pass dynamic trigger or upstream values through config.args (argv for inline scripts; the args object for swarm-script). " +
        "Inline script nodes also accept config.env, an interpolated string-to-string map of environment variables that can be used alongside args.\n" +
        "- STRUCTURED OUTPUT: For agent-task nodes, put outputSchema inside 'config' to validate the agent's raw JSON output. " +
        "Node-level outputSchema validates the executor's return ({taskId, taskOutput}), which is different.\n" +
        "- Agent-task config: { template, outputSchema?, agentId?, tags?, priority?, dir?, vcsRepo?, model?, profile?, modelGroup? }. " +
        "Pick the model with one of model, profile (see list-model-profiles) or modelGroup (GET /api/model-groups); two of them is an error. " +
        "A profile or group resolves when the task is claimed, as for send-task.\n" +
        "- FOREACH NODE: type 'foreach' runs its body once per item. Config: " +
        "{ over: <array or exact {{input}} token>, itemKey: <property name>, body: { type: <any executor except foreach>, config: {...} }, " +
        "concurrency?: <integer >= 1, items in flight; unbounded when absent>, failurePolicy?: 'fail-fast' | 'collect-outcomes' }. " +
        "The body config is interpolated once per item with {{item.*}} and {{index}}. Child steps use synthetic IDs " +
        "'<foreachNodeId>#<itemKey>'; the parent waits for every child and exposes one aggregate result to successors. " +
        "failurePolicy defaults from onNodeFailure ('continue' = collect-outcomes, else fail-fast); fail-fast cancels queued items. " +
        "retry-workflow-run on a failed fan-out reruns only failed and cancelled items.\n" +
        "- TRIGGER SCHEMA: Optional 'triggerSchema' is a JSON-Schema object that validates incoming trigger payloads. " +
        "Supported keywords: type, required, properties, enum, const, items (recursive into arrays). " +
        "Other JSON-Schema keywords (oneOf/anyOf/$ref/pattern/format/additionalProperties) are silently ignored.\n" +
        "- WEBHOOK VERIFICATION: Webhook triggers use hmacSecret for all verification formats. " +
        "Omit verification for legacy HMAC-SHA256 over the raw body with fallback header scanning; " +
        "or set verification to { format: 'hmac-sha256', header }, { format: 'hmac-sha1', header }, { format: 'timestamped-hmac-sha256', header, toleranceSeconds? }, " +
        "{ format: 'token-equality', header }, or { format: 'standard-webhooks', toleranceSeconds? } " +
        "(standardwebhooks.com: webhook-id/webhook-timestamp/webhook-signature headers, hmacSecret is the whsec_ signing secret). Example: { type: 'webhook', hmacSecret: 'secret.SUPERAGENT_WEBHOOK_SECRET', " +
        "verification: { format: 'timestamped-hmac-sha256', header: 'X-Superagent-Signature', toleranceSeconds: 300 } }.\n" +
        "- WEBHOOK DELIVERY FILTER: optional filter on a webhook trigger drops deliveries after signature verification and before any run is saved " +
        "(200 { skipped: true, reason }). filter.headers and filter.body are allowlists (a string or an array of scalars); every field must match. " +
        "Header names are case-insensitive; values and JSON paths are exact, with no type coercion. " +
        'preset "github" | "gitlab" | "standard-webhooks" selects where the deprecated events allowlist is read ' +
        "(X-GitHub-Event, X-Gitlab-Event, or JSON body type). events and eventHeader still work and are AND-ed with filter; eventHeader overrides preset. " +
        "Omit filter and events to accept every delivery.\n" +
        "- WAIT NODE: type 'wait' pauses a workflow for a duration or until a named workflowEventBus event arrives. " +
        "See runbooks/workflows.md#wait-nodes for config shapes, ordering caveats, and built-in event names.",
      inputSchema: z.object({
        name: z.string().describe("Unique name for the workflow"),
        key: AssetKeySchema.optional().describe(
          "Logical namespace. Defaults to a shared/workflow:<id>/ resource key.",
        ),
        description: z.string().optional().describe("Description of what this workflow does"),
        definition: WorkflowDefinitionSchema.describe(
          "The workflow definition with nodes (each node has id, type, config, and optional next/retry/validation)",
        ),
        triggers: z
          .array(TriggerConfigSchema)
          .optional()
          .describe(
            "Optional trigger configurations (webhook, schedule, event). A webhook trigger accepts filter (headers and body allowlists) and preset (github, gitlab, standard-webhooks). events and eventHeader remain a deprecated alias of one filter clause. Verification formats: legacy omitted verification, hmac-sha256, hmac-sha1, timestamped-hmac-sha256, token-equality, standard-webhooks.",
          ),
        cooldown: CooldownConfigSchema.optional().describe(
          "Optional cooldown configuration to prevent re-triggering too frequently",
        ),
        input: z
          .record(z.string(), InputValueSchema)
          .optional()
          .describe(
            "Optional input values resolved at execution time (env vars like VAR_NAME, secrets secret.NAME, or literals). Env var and secret references require config.read.secrets (the lead agent).",
          ),
        dir: z
          .string()
          .min(1)
          .startsWith("/")
          .optional()
          .describe(
            "Default working directory for all agent-task nodes (absolute path, e.g. /tmp/workspace)",
          ),
        vcsRepo: z
          .string()
          .min(1)
          .optional()
          .describe("Default VCS repo for all agent-task nodes (e.g. org/repo)"),
        triggerSchema: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "Optional JSON-Schema object that validates incoming trigger payloads. " +
              "Supported keywords: type, required, properties, enum, const, items. " +
              "Other JSON-Schema keywords are silently ignored.",
          ),
        requires: z
          .array(AutomationIntegrationIdSchema)
          .optional()
          .describe(
            "Integrations the workflow needs (slack, github, linear, jira, gsc, agentmail, agentfs). Preflight marks it needs_setup when one is not connected.",
          ),
        enabled: z
          .boolean()
          .optional()
          .describe(
            "Default true. false saves a draft that refuses every trigger until someone enables it.",
          ),
      }),
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
        workflow: z.unknown().optional(),
        warnings: z.array(z.string()).optional(),
      }),
    },
    async (
      {
        name,
        key,
        description,
        definition,
        triggers,
        cooldown,
        input,
        dir,
        vcsRepo,
        triggerSchema,
        requires,
        enabled,
      },
      requestInfo,
    ) => {
      if (!workerWritesRestricted() && !requestInfo.agentId) {
        return toolErr("Agent ID required.");
      }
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
        // Validate definition structure
        const validation = validateDefinition(definition, getExecutorRegistry());
        if (!validation.valid) {
          return toolErr(`Invalid definition: ${validation.errors.join("; ")}`);
        }
        const modelErrors = await workflowModelErrors(definition, { vcsRepo });
        if (modelErrors.length > 0) {
          return toolErr(`Invalid definition: ${modelErrors.join("; ")}`);
        }

        // Server-resolved input and per-task secret bindings (secretEnv) both need
        // the right to read secrets.
        const refKeys = serverRefInputKeys(input);
        const secretEnvNodes = secretEnvRefKeys(definition);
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

        const createdBy =
          (await resolveTaskAuditUserId(requestInfo.auditSourceTaskId, requestInfo.agentId)) ??
          undefined;
        const triggerErrors = await ontologyTriggerSaveErrors(
          { createdByAgentId: requestInfo.agentId || undefined, createdBy },
          triggers,
        );
        if (triggerErrors.length > 0) {
          return toolErr(`Invalid triggers: ${triggerErrors.join("; ")}`);
        }
        const assetKey = key
          ? await authorizeAssetKeyWrite(
              key,
              await resolveTaskAuditUserId(requestInfo.sourceTaskId, requestInfo.agentId),
            )
          : undefined;

        const workflow = await createWorkflowFor(
          principal,
          {
            key: assetKey,
            name,
            description,
            definition,
            triggers,
            cooldown,
            input,
            dir,
            vcsRepo,
            triggerSchema,
            requires,
            enabled,
            createdByAgentId: requestInfo.agentId || undefined,
            createdBy,
          },
          { source: "mcp" },
        );
        const longScriptTimeoutHint = findLongScriptTimeoutHint(definition.nodes);
        const warnings = await workflowSaveWarnings(workflow.definition, getExecutorRegistry());
        return toolOk(withSaveWarnings(`Created workflow "${workflow.name}".`, warnings), {
          details: withSaveWarnings(
            `Created workflow "${workflow.name}" (${workflow.id}).`,
            warnings,
          ),
          data: {
            yourAgentId: requestInfo.agentId,
            workflow,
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

import type { IncomingMessage, ServerResponse } from "node:http";
import { isConstraintViolation } from "@desplega/storage";
import { z } from "zod";
import { AssetKeyAuthorizationError } from "../be/asset-key-auth";
import { resolveHttpAuditUserId, resolveHttpRequesterUserId } from "../be/audit-user";
import {
  getWorkflow,
  getWorkflowRun,
  getWorkflowRunStepsByRunId,
  getWorkflowVersion,
  getWorkflowVersions,
  listWorkflowRunsPage,
  listWorkflows,
  type updateWorkflow,
  withFavoriteFlags,
} from "../be/db";
import {
  IdempotencyKeyTakenError,
  recordAcceptedWorkflowOperation,
  type WorkflowIdempotencyClaim,
  workflowRequestFingerprint,
} from "../be/db/workflow-idempotency";
import {
  getWorkflowRunParent,
  getWorkflowRunStepsSlimByRunId,
  getWorkflowRunSummary,
  getWorkflowRunTree,
  WORKFLOW_RUN_TREE_MAX_DEPTH,
  WorkflowRunTreeError,
} from "../be/db/workflow-runs";
import { ResourceNotFoundError } from "../be/resources/errors";
import {
  assertCanWriteWorkflow,
  type CreateWorkflowData,
  createWorkflowFor,
  deleteWorkflowFor,
  patchWorkflowFor,
  updateWorkflowFor,
} from "../be/resources/workflows";
import {
  AssetKeySchema,
  AutomationIntegrationIdSchema,
  CooldownConfigSchema,
  InputValueSchema,
  TriggerConfigSchema,
  type Workflow,
  type WorkflowDefinition,
  WorkflowDefinitionSchema,
  WorkflowEdgeSchema,
  WorkflowNodePatchSchema,
  WorkflowPatchSchema,
  WorkflowRunParentSchema,
  WorkflowRunSchema,
  WorkflowRunStatusSchema,
  WorkflowRunStepSchema,
  WorkflowRunStepSlimSchema,
  WorkflowRunSummarySchema,
  WorkflowSchema,
  WorkflowVersionSchema,
} from "../types";
import { getRequestAuth } from "../utils/request-auth-context";
import { getExecutorRegistry, startWorkflowExecution } from "../workflows";
import { definitionNodeIds, generateEdges, validateDefinition } from "../workflows/definition";
import { TriggerSchemaError } from "../workflows/engine";
import {
  secretEnvDeniedMessage,
  secretEnvRefKeys,
  serverRefInputDeniedMessage,
  serverRefInputKeys,
} from "../workflows/input";
import { validateJsonSchema } from "../workflows/json-schema-validator";
import { workflowModelErrors } from "../workflows/model-validation";
import {
  ontologyRunReadError,
  ontologyTriggerSaveErrors,
  redactOntologyRun,
} from "../workflows/ontology-access";
import { workflowSaveWarnings } from "../workflows/readiness";
import { cancelWorkflowRun, retryFailedRun } from "../workflows/resume";
import { handleWebhookTrigger, WebhookError } from "../workflows/triggers";
import { authorizeHttpAssetKeyWrite } from "./asset-key-write";
import { requestSecretReadScope } from "./config";
import { resolveHttpFavoriteOwner } from "./favorite-owner";
import {
  idempotencyKeyHeader,
  readIdempotencyKey,
  replayAcceptedOperation,
} from "./idempotency-key";
import { requestPrincipal, writePrincipal } from "./request-principal";
import { route } from "./route-def";
import {
  jsonError,
  parseBody,
  readWebhookBody,
  respondResourceError,
  triggerSchemaErrorResponse,
} from "./utils";

// ─── Response Schemas ────────────────────────────────────────────────────────

/** `Workflow` decorated with the caller-scoped favorite flag (always set once `withFavoriteFlags` runs). */
const WorkflowWithFavoriteSchema = WorkflowSchema.extend({ favorite: z.boolean() });

/**
 * `Workflow` returned by a save (create / update / patch). `warnings` is present only when the
 * save succeeded but a node cannot run yet, e.g. a system-one-decision node whose provider key is not configured.
 */
const WorkflowSaveResponseSchema = WorkflowSchema.extend({
  warnings: z.array(z.string()).optional(),
});

/** `/api/workflows` slim list item — mirrors `WorkflowSummary` in src/types.ts (no exported schema there). */
const WorkflowSummarySchema = WorkflowSchema.omit({
  definition: true,
  triggers: true,
  cooldown: true,
  input: true,
  triggerSchema: true,
})
  .extend({ nodeCount: z.number().int() })
  .extend({ favorite: z.boolean() });

/** Mirrors `ExecutorTypeInfo` in src/workflows/executors/registry.ts. */
const ExecutorTypeInfoSchema = z.object({
  type: z.string(),
  mode: z.enum(["instant", "async"]),
  configSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()),
});

/** Page size when a caller sends no `limit`. */
const DEFAULT_WORKFLOW_RUNS_LIMIT = 50;

/** Mirrors `WorkflowRunPage` in src/be/db.ts. */
const WorkflowRunPageSchema = z.object({
  runs: z.array(WorkflowRunSummarySchema),
  page: z.object({
    limit: z.number().int(),
    offset: z.number().int(),
    total: z.number().int(),
    hasMore: z.boolean(),
    nextOffset: z.number().int().optional(),
  }),
});

/** Mirrors `WorkflowRunTree` in src/be/db/workflow-runs.ts. */
const WorkflowRunTreeSchema = z.object({
  rootRunId: z.string(),
  runs: z.array(WorkflowRunSummarySchema),
  hasOpenWork: z.boolean(),
});

const SuccessResponseSchema = z.object({ success: z.literal(true) });

/** Adds `warnings` to a just-saved workflow when a node in it cannot run yet. */
async function withSaveWarnings<T extends { definition: WorkflowDefinition }>(
  workflow: T,
): Promise<T & { warnings?: string[] }> {
  const warnings = await workflowSaveWarnings(workflow.definition, getExecutorRegistry());
  return warnings.length > 0 ? { ...workflow, warnings } : workflow;
}

function respondWorkflowError(res: ServerResponse, error: unknown): boolean {
  // Workflows historically answer 404 with an empty body.
  if (error instanceof ResourceNotFoundError) {
    res.writeHead(404);
    res.end();
    return true;
  }
  return respondResourceError(res, error);
}

// ─── Route Definitions ───────────────────────────────────────────────────────

const listWorkflowsRoute = route({
  method: "get",
  path: "/api/workflows",
  pattern: ["api", "workflows"],
  summary: "List all workflows",
  description:
    "Returns workflows WITHOUT the heavy `definition` (the full DAG) by default — the list view only needs a `nodeCount`, which is included. Pass `fields=full` to restore `definition` + trigger config. Fetch the full workflow via `GET /api/workflows/{id}`.",
  tags: ["Workflows"],
  query: z.object({
    enabled: z
      .enum(["true", "false"])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === "true")),
    consecutiveErrorsMin: z.coerce.number().int().min(0).optional(),
    lastRunStatus: WorkflowRunStatusSchema.optional(),
    key: AssetKeySchema.optional(),
    keyPrefix: AssetKeySchema.optional(),
    /** Matches the name, description or key anywhere, case-insensitive. */
    q: z.string().trim().min(1).max(200).optional(),
    /** Matches workflows with a schedule trigger bound to this schedule ID. */
    scheduleId: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
    /** `full` restores the legacy shape (includes `definition`); default is slim. */
    fields: z.enum(["full", "slim"]).optional(),
  }),
  responses: {
    200: {
      description: "Workflow list",
      schema: z.union([z.array(WorkflowSummarySchema), z.array(WorkflowWithFavoriteSchema)]),
    },
  },
});

const createWorkflowRoute = route({
  method: "post",
  path: "/api/workflows",
  pattern: ["api", "workflows"],
  summary: "Create a new workflow",
  tags: ["Workflows"],
  headers: idempotencyKeyHeader("creates one workflow"),
  body: z.object({
    name: z.string().min(1),
    key: AssetKeySchema.optional(),
    description: z.string().optional(),
    definition: WorkflowDefinitionSchema,
    triggers: z.array(TriggerConfigSchema).optional(),
    cooldown: CooldownConfigSchema.optional(),
    input: z.record(z.string(), InputValueSchema).optional(),
    triggerSchema: z.record(z.string(), z.unknown()).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    requiredParams: z.array(z.string()).optional(),
    requires: z.array(AutomationIntegrationIdSchema).optional(),
    dir: z.string().min(1).startsWith("/").optional(),
    vcsRepo: z.string().min(1).optional(),
    enabled: z.boolean().optional(),
  }),
  responses: {
    201: { description: "Workflow created", schema: WorkflowSaveResponseSchema },
    400: { description: "Invalid definition, or a malformed Idempotency-Key" },
    403: { description: "Env var or secret input requires config.read.secrets" },
    409: { description: "Idempotency-Key was already used for a different request" },
    410: { description: "The workflow created under this Idempotency-Key was deleted" },
  },
  rbac: {
    ungated:
      "workflow definitions: open to agents like the workflow tools; no verb covers them, so user roles need admin",
  },
});

const getWorkflowRoute = route({
  method: "get",
  path: "/api/workflows/{id}",
  pattern: ["api", "workflows", null],
  summary: "Get a workflow by ID",
  tags: ["Workflows"],
  params: z.object({ id: z.string() }),
  responses: {
    200: {
      description: "Workflow details with auto-generated edges",
      // `favorite` stays optional here (unlike the list routes) because the
      // handler falls back to the undecorated `workflow` (no `favorite`) if
      // `withFavoriteFlags` ever returns an empty array for a truthy input.
      schema: WorkflowSchema.extend({
        favorite: z.boolean().optional(),
        edges: z.array(WorkflowEdgeSchema),
      }),
    },
    404: { description: "Workflow not found" },
  },
});

const updateWorkflowRoute = route({
  method: "put",
  path: "/api/workflows/{id}",
  pattern: ["api", "workflows", null],
  summary: "Update a workflow",
  tags: ["Workflows"],
  params: z.object({ id: z.string() }),
  body: z.object({
    name: z.string().optional(),
    key: AssetKeySchema.optional(),
    description: z.string().optional(),
    definition: WorkflowDefinitionSchema.optional(),
    triggers: z.array(TriggerConfigSchema).optional(),
    cooldown: CooldownConfigSchema.optional().nullable(),
    input: z.record(z.string(), InputValueSchema).optional().nullable(),
    triggerSchema: z.record(z.string(), z.unknown()).optional().nullable(),
    params: z.record(z.string(), z.unknown()).optional(),
    requiredParams: z.array(z.string()).optional(),
    requires: z.array(AutomationIntegrationIdSchema).optional(),
    dir: z.string().min(1).startsWith("/").optional().nullable(),
    vcsRepo: z.string().min(1).optional().nullable(),
    enabled: z.boolean().optional(),
  }),
  responses: {
    200: {
      description: "Workflow updated (version snapshot created)",
      schema: WorkflowSaveResponseSchema,
    },
    400: { description: "Invalid definition" },
    403: { description: "Env var or secret input requires config.read.secrets" },
    404: { description: "Workflow not found" },
  },
  rbac: {
    ungated:
      "workflow definitions: open to agents like the workflow tools; no verb covers them, so user roles need admin",
  },
});

const patchWorkflowRoute = route({
  method: "patch",
  path: "/api/workflows/{id}",
  pattern: ["api", "workflows", null],
  summary: "Patch a workflow definition (create/update/delete nodes)",
  tags: ["Workflows"],
  params: z.object({ id: z.string() }),
  body: WorkflowPatchSchema.extend({ key: AssetKeySchema.optional() }),
  responses: {
    200: {
      description: "Workflow patched (version snapshot created)",
      schema: WorkflowSaveResponseSchema,
    },
    400: { description: "Invalid patch or resulting definition" },
    403: { description: "Stored env var or secret input requires config.read.secrets" },
    404: { description: "Workflow not found" },
  },
  rbac: {
    ungated:
      "workflow definitions: open to agents like the workflow tools; no verb covers them, so user roles need admin",
  },
});

const patchWorkflowNodeRoute = route({
  method: "patch",
  path: "/api/workflows/{id}/nodes/{nodeId}",
  pattern: ["api", "workflows", null, "nodes", null],
  summary: "Patch a single node in a workflow definition",
  tags: ["Workflows"],
  params: z.object({ id: z.string(), nodeId: z.string() }),
  body: WorkflowNodePatchSchema,
  responses: {
    200: {
      description: "Node patched (version snapshot created)",
      schema: WorkflowSaveResponseSchema,
    },
    400: { description: "Invalid patch or resulting definition" },
    403: { description: "Stored env var or secret input requires config.read.secrets" },
    404: { description: "Workflow or node not found" },
  },
  rbac: {
    ungated:
      "workflow definitions: open to agents like the workflow tools; no verb covers them, so user roles need admin",
  },
});

const deleteWorkflowRoute = route({
  method: "delete",
  path: "/api/workflows/{id}",
  pattern: ["api", "workflows", null],
  summary: "Delete a workflow",
  tags: ["Workflows"],
  params: z.object({ id: z.string() }),
  responses: {
    204: { description: "Workflow deleted" },
    404: { description: "Workflow not found" },
  },
  rbac: {
    ungated:
      "workflow definitions: open to agents like the workflow tools; no verb covers them, so user roles need admin",
  },
});

const triggerWorkflowRoute = route({
  method: "post",
  path: "/api/workflows/{id}/trigger",
  pattern: ["api", "workflows", null, "trigger"],
  summary: "Trigger a workflow execution",
  description:
    "With an `Idempotency-Key`, a retry returns the accepted run's `runId` and `skipped` without starting, resuming or waiting for anything, even after the workflow was disabled or edited and whatever state the run is in now.",
  tags: ["Workflows"],
  params: z.object({ id: z.string() }),
  query: z.object({
    wait: z
      .enum(["true", "false"])
      .optional()
      .describe(
        "Default true: respond after the run's instant steps ran, when it finishes or parks at its first async step. " +
          "false: respond as soon as the run is committed and walk it in the background.",
      ),
  }),
  headers: idempotencyKeyHeader("starts one run"),
  responses: {
    201: {
      description: "Workflow run started (or skipped if cooldown active)",
      schema: z.object({ runId: z.string(), skipped: z.boolean() }),
    },
    400: { description: "Workflow is disabled, or a malformed Idempotency-Key" },
    401: { description: "Unauthorized" },
    404: { description: "Workflow not found" },
    409: { description: "Idempotency-Key was already used for a different request" },
    410: { description: "The workflow triggered under this Idempotency-Key was deleted" },
  },
  // Agents and the operator key pass (legacy policy); a user role needs the verb at admission.
  rbac: { permission: "workflow.trigger" },
});

const validateTriggerRoute = route({
  method: "post",
  path: "/api/workflows/{id}/trigger/validate",
  pattern: ["api", "workflows", null, "trigger", "validate"],
  summary: "Validate a payload against the workflow's triggerSchema (no run)",
  tags: ["Workflows"],
  params: z.object({ id: z.string() }),
  responses: {
    200: {
      description: "Payload matches the workflow's triggerSchema (or workflow has none)",
      schema: z.object({ valid: z.literal(true), schema: z.null().optional() }),
    },
    400: { description: "Payload failed validation; body matches the TriggerSchemaError contract" },
    404: { description: "Workflow not found" },
  },
  rbac: {
    ungated:
      "workflow runs: open to agents like the workflow tools; no verb covers them, so user roles need admin",
  },
});

const listWorkflowRunsRoute = route({
  method: "get",
  path: "/api/workflows/{id}/runs",
  pattern: ["api", "workflows", null, "runs"],
  summary: "List runs for a workflow, newest first",
  description: `Returns one page of runs without \`context\` (fetch it with GET /api/workflow-runs/{id}). \`limit\` defaults to ${DEFAULT_WORKFLOW_RUNS_LIMIT} and is capped at 100; follow \`page.nextOffset\` while \`page.hasMore\` is true.`,
  tags: ["Workflows"],
  params: z.object({ id: z.string() }),
  query: z.object({
    status: WorkflowRunStatusSchema.optional(),
    scheduleId: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  }),
  responses: {
    200: {
      description: "One page of workflow runs",
      schema: WorkflowRunPageSchema,
    },
  },
});

const getWorkflowRunRoute = route({
  method: "get",
  path: "/api/workflow-runs/{id}",
  pattern: ["api", "workflow-runs", null],
  summary: "Get a workflow run with steps (includes retry columns)",
  description:
    "Returns the run with its `context` and every step with its `input` by default. A step's `input` is a snapshot of the context when the step started, so in runs with loops (polling, `wait`, iterations) the response grows with steps × context size. Pass `fields=slim` to drop `run.context` and `steps[].input`; outputs, errors, diagnostics, retry fields and `parent` stay.",
  tags: ["Workflows"],
  params: z.object({ id: z.string() }),
  query: z.object({
    /** `slim` omits `run.context` and `steps[].input`; default is full. */
    fields: z.enum(["full", "slim"]).optional(),
  }),
  responses: {
    200: {
      description: "Workflow run details with steps including retry info",
      schema: z.union([
        z.object({
          run: WorkflowRunSchema,
          steps: z.array(WorkflowRunStepSchema),
          /** Set on a child run: the run and `sub-workflow` step that started it. */
          parent: WorkflowRunParentSchema.optional(),
        }),
        z.object({
          run: WorkflowRunSummarySchema,
          steps: z.array(WorkflowRunStepSlimSchema),
          parent: WorkflowRunParentSchema.optional(),
        }),
      ]),
    },
    403: { description: "A row or task event run whose record the caller may not read" },
    404: { description: "Run not found" },
  },
});

const getWorkflowRunTreeRoute = route({
  method: "get",
  path: "/api/workflow-runs/{id}/tree",
  pattern: ["api", "workflow-runs", null, "tree"],
  summary: "Get a workflow run and every sub-workflow run below it",
  description: `Follows stored parent links (\`parentStepId\` → step → run) through every attempt of every step, terminal runs included. \`runs\` holds list rows without \`context\`, root first. \`hasOpenWork\` is true while any run in the tree is live, has a pending, running or waiting step, a queued retry, an open task or a pending approval; after a cancel it turns false once the tree has settled. Both come from one read snapshot. The tree is not paginated. Links that form a cycle or nest deeper than ${WORKFLOW_RUN_TREE_MAX_DEPTH} levels return 409.`,
  tags: ["Workflows"],
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "The run tree", schema: WorkflowRunTreeSchema },
    404: { description: "Run not found" },
    409: { description: "Stored parent links form a cycle or nest past the depth bound" },
  },
});

const retryWorkflowRunRoute = route({
  method: "post",
  path: "/api/workflow-runs/{id}/retry",
  pattern: ["api", "workflow-runs", null, "retry"],
  summary: "Retry a failed workflow run",
  description:
    "Retries on the definition the run started with; to use an edited workflow, trigger a new run.",
  tags: ["Workflows"],
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Retry started", schema: SuccessResponseSchema },
    400: { description: "Cannot retry" },
    404: { description: "Run not found" },
  },
  rbac: {
    ungated:
      "workflow runs: open to agents like the workflow tools; no verb covers them, so user roles need admin",
  },
});

const cancelWorkflowRunRoute = route({
  method: "post",
  path: "/api/workflow-runs/{id}/cancel",
  pattern: ["api", "workflow-runs", null, "cancel"],
  summary: "Cancel a running or waiting workflow run",
  tags: ["Workflows"],
  params: z.object({ id: z.string() }),
  body: z.object({ reason: z.string().optional() }).optional(),
  responses: {
    200: { description: "Run cancelled", schema: SuccessResponseSchema },
    400: { description: "Cannot cancel" },
  },
  auth: { apiKey: true },
  rbac: {
    ungated:
      "workflow runs: open to agents like the workflow tools; no verb covers them, so user roles need admin",
  },
});

const listExecutorTypesRoute = route({
  method: "get",
  path: "/api/executor-types",
  pattern: ["api", "executor-types"],
  summary: "List all executor types with their config and output schemas",
  tags: ["Workflows"],
  responses: {
    200: {
      description: "List of executor types with schemas",
      schema: z.object({ executorTypes: z.array(ExecutorTypeInfoSchema) }),
    },
  },
});

const getExecutorTypeRoute = route({
  method: "get",
  path: "/api/executor-types/{type}",
  pattern: ["api", "executor-types", null],
  summary: "Get a specific executor type with its schemas",
  tags: ["Workflows"],
  params: z.object({ type: z.string() }),
  responses: {
    200: { description: "Executor type details", schema: ExecutorTypeInfoSchema },
    404: { description: "Executor type not found" },
  },
});

const webhookTriggerRoute = route({
  method: "post",
  path: "/api/webhooks/{workflowId}",
  pattern: ["api", "webhooks", null],
  summary: "Trigger workflow via webhook",
  tags: ["Webhooks"],
  params: z.object({ workflowId: z.string() }),
  auth: { apiKey: false },
  responses: {
    200: {
      description:
        "Delivery skipped after signature verification and before a run was saved. event-not-allowed: the events allowlist missed. filter-not-matched: a header or JSON body field missed. The received value is not echoed for a filter miss.",
      schema: z.discriminatedUnion("reason", [
        z.object({
          skipped: z.literal(true),
          reason: z.literal("event-not-allowed"),
          event: z.string().nullable(),
        }),
        z.object({
          skipped: z.literal(true),
          reason: z.literal("filter-not-matched"),
          match: z.object({
            source: z.enum(["header", "body"]),
            path: z.string(),
          }),
        }),
      ]),
    },
    201: { description: "Webhook processed", schema: z.object({ runId: z.string() }) },
    401: { description: "Invalid signature" },
    404: { description: "Workflow not found" },
    413: { description: "Body exceeds 5 MiB" },
  },
  rbac: {
    ungated:
      "inbound workflow webhook: the workflow's webhook secret is the credential, no bearer principal",
  },
});

// ─── Version History Route Definitions ────────────────────────────────────────

const listWorkflowVersionsRoute = route({
  method: "get",
  path: "/api/workflows/{id}/versions",
  pattern: ["api", "workflows", null, "versions"],
  summary: "List version history for a workflow",
  tags: ["Workflows"],
  params: z.object({ id: z.string() }),
  responses: {
    200: {
      description: "Version list (newest first)",
      schema: z.object({ versions: z.array(WorkflowVersionSchema) }),
    },
    404: { description: "Workflow not found" },
  },
});

const getWorkflowVersionRoute = route({
  method: "get",
  path: "/api/workflows/{id}/versions/{version}",
  pattern: ["api", "workflows", null, "versions", null],
  summary: "Get a specific version snapshot of a workflow",
  tags: ["Workflows"],
  params: z.object({ id: z.string(), version: z.coerce.number().int().min(1) }),
  responses: {
    200: { description: "Version snapshot", schema: WorkflowVersionSchema },
    404: { description: "Version not found" },
  },
});

// ─── Handler ─────────────────────────────────────────────────────────────────

export async function handleWorkflows(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  myAgentId: string | undefined,
): Promise<boolean> {
  // Executor type schemas
  if (listExecutorTypesRoute.match(req.method, pathSegments)) {
    const registry = getExecutorRegistry();
    listExecutorTypesRoute.respond(res, 200, { executorTypes: registry.describeAll() });
    return true;
  }

  if (getExecutorTypeRoute.match(req.method, pathSegments)) {
    const parsed = await getExecutorTypeRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const registry = getExecutorRegistry();
    if (!registry.has(parsed.params.type)) {
      res.writeHead(404);
      res.end();
      return true;
    }
    getExecutorTypeRoute.respond(res, 200, registry.describe(parsed.params.type));
    return true;
  }

  // Webhook trigger — needs raw body for HMAC verification, no API key auth
  if (webhookTriggerRoute.match(req.method, pathSegments)) {
    const workflowId = pathSegments[2]!;

    // Read raw body for HMAC verification
    const rawBody = await readWebhookBody(req, res);
    if (rawBody === null) return true;

    let result: Awaited<ReturnType<typeof handleWebhookTrigger>>;
    try {
      result = await handleWebhookTrigger(
        workflowId,
        rawBody, // Raw body string — HMAC is verified against raw bytes; JSON parsing happens inside
        req.headers, // Full header bag — signature header resolved per trigger config
        getExecutorRegistry(),
      );
    } catch (err) {
      if (err instanceof TriggerSchemaError) {
        triggerSchemaErrorResponse(res, err.message, err.validationErrors);
      } else if (err instanceof WebhookError) {
        jsonError(res, err.message, err.statusCode);
      } else {
        jsonError(res, String(err), 500);
      }
      return true;
    }
    // Egress stays OUTSIDE the try: `respond()` runtime-validates in dev/test
    // and must fail loudly rather than be reported as a webhook failure for a
    // run that already started.
    if (result.skipped) {
      // 2xx, not 4xx: GitHub and similar senders count non-2xx as a failed delivery.
      if (result.reason === "event-not-allowed") {
        webhookTriggerRoute.respond(res, 200, {
          skipped: true,
          reason: result.reason,
          event: result.event,
        });
      } else {
        webhookTriggerRoute.respond(res, 200, {
          skipped: true,
          reason: result.reason,
          match: result.match,
        });
      }
    } else {
      webhookTriggerRoute.respond(res, 201, { runId: result.runId });
    }
    return true;
  }

  // Version history routes must be checked BEFORE single workflow GET
  // (since "versions" would match the :id wildcard)
  if (getWorkflowVersionRoute.match(req.method, pathSegments)) {
    const parsed = await getWorkflowVersionRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const version = await getWorkflowVersion(parsed.params.id, parsed.params.version);
    if (!version) {
      res.writeHead(404);
      res.end();
      return true;
    }
    getWorkflowVersionRoute.respond(res, 200, version);
    return true;
  }

  if (listWorkflowVersionsRoute.match(req.method, pathSegments)) {
    const parsed = await listWorkflowVersionsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const workflow = await getWorkflow(parsed.params.id);
    if (!workflow) {
      res.writeHead(404);
      res.end();
      return true;
    }
    const versions = await getWorkflowVersions(parsed.params.id);
    listWorkflowVersionsRoute.respond(res, 200, { versions });
    return true;
  }

  if (listWorkflowsRoute.match(req.method, pathSegments)) {
    const parsed = await listWorkflowsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const favoriteScope = (await resolveHttpFavoriteOwner(req, myAgentId))?.scope;
    const filters = {
      enabled: parsed.query.enabled,
      consecutiveErrorsMin: parsed.query.consecutiveErrorsMin,
      lastRunStatus: parsed.query.lastRunStatus,
      key: parsed.query.key,
      keyPrefix: parsed.query.keyPrefix,
      q: parsed.query.q,
      scheduleId: parsed.query.scheduleId,
      limit: parsed.query.limit,
    };
    // List responses default to slim (no `definition`); `?fields=full` restores it.
    if (parsed.query.fields === "full") {
      listWorkflowsRoute.respond(
        res,
        200,
        await withFavoriteFlags(await listWorkflows(filters), {
          favoriteScope,
          itemType: "workflow",
        }),
      );
    } else {
      listWorkflowsRoute.respond(
        res,
        200,
        await withFavoriteFlags(await listWorkflows(filters, { slim: true }), {
          favoriteScope,
          itemType: "workflow",
        }),
      );
    }
    return true;
  }

  if (createWorkflowRoute.match(req.method, pathSegments)) {
    const idempotency = readIdempotencyKey(req, res, myAgentId);
    if (idempotency === null) return true;
    const parsed = await createWorkflowRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const writer = await writePrincipal(getRequestAuth(req), myAgentId);
    try {
      assertCanWriteWorkflow(writer, "http");
    } catch (error) {
      if (respondWorkflowError(res, error)) return true;
      throw error;
    }
    const claim: WorkflowIdempotencyClaim | undefined = idempotency && {
      ...idempotency,
      operation: "workflow.create",
      targetId: "",
      fingerprint: workflowRequestFingerprint("workflow.create", parsed.body),
    };
    const replayCreate = (body: unknown) =>
      createWorkflowRoute.respond(res, 201, body as z.input<typeof WorkflowSaveResponseSchema>);
    // Before validation: a retry gets the original result even if the same
    // definition would no longer validate.
    if (claim && (await replayAcceptedOperation(res, claim, replayCreate))) return true;

    // Validate definition structure
    const validation = validateDefinition(parsed.body.definition, getExecutorRegistry());
    if (!validation.valid) {
      jsonError(res, `Invalid definition: ${validation.errors.join("; ")}`, 400);
      return true;
    }
    const modelErrors = await workflowModelErrors(parsed.body.definition, {
      vcsRepo: parsed.body.vcsRepo,
    });
    if (modelErrors.length > 0) {
      jsonError(res, `Invalid definition: ${modelErrors.join("; ")}`, 400);
      return true;
    }

    const creator = {
      createdByAgentId: myAgentId ?? undefined,
      createdBy: (await resolveHttpAuditUserId(req, myAgentId)) ?? undefined,
    };
    const triggerErrors = await ontologyTriggerSaveErrors(creator, parsed.body.triggers);
    if (triggerErrors.length > 0) {
      jsonError(res, `Invalid triggers: ${triggerErrors.join("; ")}`, 400);
      return true;
    }

    // Server-resolved input and per-task secret bindings (secretEnv) both need
    // the right to read secrets.
    const refKeys = serverRefInputKeys(parsed.body.input, parsed.body.params);
    const secretEnvNodes = secretEnvRefKeys(parsed.body.definition);
    if (
      (refKeys.length > 0 || secretEnvNodes.length > 0) &&
      (await requestSecretReadScope(req)) !== "all"
    ) {
      jsonError(
        res,
        [
          ...(refKeys.length > 0 ? [serverRefInputDeniedMessage(refKeys)] : []),
          ...(secretEnvNodes.length > 0 ? [secretEnvDeniedMessage(secretEnvNodes)] : []),
        ].join(" "),
        403,
      );
      return true;
    }

    const trustedUserId = await resolveHttpRequesterUserId(req, myAgentId);
    let key: string | undefined;
    try {
      key = parsed.body.key
        ? await authorizeHttpAssetKeyWrite(req, myAgentId, parsed.body.key, trustedUserId)
        : undefined;
    } catch (error) {
      if (error instanceof AssetKeyAuthorizationError) {
        jsonError(res, error.message, error.statusCode);
        return true;
      }
      throw error;
    }

    const data: CreateWorkflowData = {
      key,
      name: parsed.body.name,
      description: parsed.body.description,
      definition: parsed.body.definition,
      triggers: parsed.body.triggers,
      cooldown: parsed.body.cooldown,
      input: parsed.body.input,
      triggerSchema: parsed.body.triggerSchema,
      params: parsed.body.params,
      requiredParams: parsed.body.requiredParams,
      requires: parsed.body.requires,
      dir: parsed.body.dir,
      vcsRepo: parsed.body.vcsRepo,
      enabled: parsed.body.enabled,
      ...creator,
    };
    if (!claim) {
      let workflow: Workflow;
      try {
        workflow = await createWorkflowFor(writer, data, { source: "http" });
      } catch (error) {
        if (respondWorkflowError(res, error)) return true;
        throw error;
      }
      createWorkflowRoute.respond(res, 201, await withSaveWarnings(workflow));
      return true;
    }

    // Warnings are computed before the transaction (a readiness check may
    // call out) and stored with the workflow, so a retry gets this snapshot,
    // not the workflow as it is by then.
    const warnings = await workflowSaveWarnings(parsed.body.definition, getExecutorRegistry());
    let saved: z.input<typeof WorkflowSaveResponseSchema>;
    try {
      // The body the key stored, so this response and a replay are byte-identical.
      saved = await createWorkflowFor(writer, data, {
        source: "http",
        idempotency: { claim, warnings },
      });
    } catch (err) {
      if (respondWorkflowError(res, err)) return true;
      // A concurrent request with this key committed first; nothing of this one did.
      // On an engine with concurrent writers the loser can also fail on the
      // winner's workflow name (a unique violation) before it sees the key.
      if (err instanceof IdempotencyKeyTakenError || isConstraintViolation(err, "unique")) {
        if (await replayAcceptedOperation(res, claim, replayCreate)) return true;
      }
      throw err;
    }
    createWorkflowRoute.respond(res, 201, saved);
    return true;
  }

  if (getWorkflowRoute.match(req.method, pathSegments)) {
    const parsed = await getWorkflowRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const workflow = await getWorkflow(parsed.params.id);
    if (!workflow) {
      res.writeHead(404);
      res.end();
      return true;
    }
    // Include auto-generated edges for UI rendering
    const edges = generateEdges(workflow.definition);
    const favoriteScope = (await resolveHttpFavoriteOwner(req, myAgentId))?.scope;
    const [decorated] = await withFavoriteFlags([workflow], {
      favoriteScope,
      itemType: "workflow",
    });
    getWorkflowRoute.respond(res, 200, { ...(decorated ?? workflow), edges });
    return true;
  }

  // PATCH single node (5-segment) must be checked before bulk PATCH (3-segment)
  if (patchWorkflowNodeRoute.match(req.method, pathSegments)) {
    const parsed = await patchWorkflowNodeRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const writer = await writePrincipal(getRequestAuth(req), myAgentId);
    try {
      assertCanWriteWorkflow(writer, "http");
    } catch (error) {
      if (respondWorkflowError(res, error)) return true;
      throw error;
    }
    const { id, nodeId } = parsed.params;

    const updatedBy0 = (await resolveHttpAuditUserId(req, myAgentId)) ?? undefined;
    // Convert single-node patch to bulk patch format
    let result: Awaited<ReturnType<typeof patchWorkflowFor>>;
    try {
      result = await patchWorkflowFor(
        writer,
        {
          id,
          patch: { update: [{ nodeId, node: parsed.body }] },
          registry: getExecutorRegistry(),
          snapshotAgentId: myAgentId,
          snapshotOptional: true,
          serverRefInputAllowed: (await requestSecretReadScope(req)) === "all",
          updates: { updatedBy: updatedBy0 },
        },
        { source: "http" },
      );
    } catch (error) {
      if (respondWorkflowError(res, error)) return true;
      throw error;
    }
    if (!result.ok) {
      if (result.reason === "forbidden") {
        jsonError(res, result.errors.join("; "), 403);
        return true;
      }
      // The only patch operation here is one update, so a patch error means the node is absent.
      if (result.reason === "patch") {
        jsonError(res, result.errors.join("; "), 404);
        return true;
      }
      jsonError(res, `Invalid definition: ${result.errors.join("; ")}`, 400);
      return true;
    }
    patchWorkflowNodeRoute.respond(res, 200, await withSaveWarnings(result.workflow));
    return true;
  }

  if (patchWorkflowRoute.match(req.method, pathSegments)) {
    const parsed = await patchWorkflowRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const writer = await writePrincipal(getRequestAuth(req), myAgentId);
    try {
      assertCanWriteWorkflow(writer, "http");
    } catch (error) {
      if (respondWorkflowError(res, error)) return true;
      throw error;
    }
    const { id } = parsed.params;

    const updatedBy1 = await resolveHttpAuditUserId(req, myAgentId);
    const updateArgs: Omit<Parameters<typeof updateWorkflow>[1], "definition"> = {};
    if (parsed.body.key !== undefined) {
      try {
        updateArgs.key = await authorizeHttpAssetKeyWrite(req, myAgentId, parsed.body.key);
      } catch (error) {
        if (error instanceof AssetKeyAuthorizationError) {
          jsonError(res, error.message, error.statusCode);
          return true;
        }
        throw error;
      }
    }
    if (parsed.body.triggerSchema !== undefined) {
      updateArgs.triggerSchema = parsed.body.triggerSchema;
    }
    if (parsed.body.params !== undefined) updateArgs.params = parsed.body.params;
    if (parsed.body.requiredParams !== undefined) {
      updateArgs.requiredParams = parsed.body.requiredParams;
    }
    if (parsed.body.requires !== undefined) updateArgs.requires = parsed.body.requires;
    if (updatedBy1 !== null) {
      updateArgs.updatedBy = updatedBy1;
    }

    let result: Awaited<ReturnType<typeof patchWorkflowFor>>;
    try {
      result = await patchWorkflowFor(
        writer,
        {
          id,
          patch: parsed.body,
          registry: getExecutorRegistry(),
          snapshotAgentId: myAgentId,
          snapshotOptional: true,
          serverRefInputAllowed: (await requestSecretReadScope(req)) === "all",
          updates: updateArgs,
        },
        { source: "http" },
      );
    } catch (error) {
      if (respondWorkflowError(res, error)) return true;
      throw error;
    }
    if (!result.ok) {
      if (result.reason === "forbidden") {
        jsonError(res, result.errors.join("; "), 403);
        return true;
      }
      jsonError(
        res,
        result.reason === "patch"
          ? result.errors.join("; ")
          : `Invalid definition: ${result.errors.join("; ")}`,
        400,
      );
      return true;
    }
    patchWorkflowRoute.respond(res, 200, await withSaveWarnings(result.workflow));
    return true;
  }

  if (updateWorkflowRoute.match(req.method, pathSegments)) {
    const parsed = await updateWorkflowRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const writer = await writePrincipal(getRequestAuth(req), myAgentId);
    try {
      assertCanWriteWorkflow(writer, "http");
    } catch (error) {
      if (respondWorkflowError(res, error)) return true;
      throw error;
    }
    const { id } = parsed.params;
    const body = parsed.body;

    // Check workflow exists before snapshotting
    const existing = await getWorkflow(id);
    if (!existing) {
      res.writeHead(404);
      res.end();
      return true;
    }

    // Validate new definition if provided
    if (body.definition) {
      const validation = validateDefinition(body.definition, getExecutorRegistry(), {
        legacyNodeIds: definitionNodeIds(existing.definition),
      });
      if (!validation.valid) {
        jsonError(res, `Invalid definition: ${validation.errors.join("; ")}`, 400);
        return true;
      }
    }
    // A stored definition moving to another repo is judged again: its static
    // profiles now check against that repo's credential pool.
    const repoChanged =
      body.vcsRepo !== undefined && (body.vcsRepo ?? null) !== (existing.vcsRepo ?? null);
    const judged = body.definition ?? (repoChanged ? existing.definition : undefined);
    if (judged) {
      const modelErrors = await workflowModelErrors(judged, {
        vcsRepo: body.vcsRepo === undefined ? existing.vcsRepo : body.vcsRepo,
      });
      if (modelErrors.length > 0) {
        jsonError(res, `Invalid definition: ${modelErrors.join("; ")}`, 400);
        return true;
      }
    }

    // Row and task event triggers: judged against the stored creator, whom the runs act as.
    const triggerErrors = await ontologyTriggerSaveErrors(existing, body.triggers);
    if (triggerErrors.length > 0) {
      jsonError(res, `Invalid triggers: ${triggerErrors.join("; ")}`, 400);
      return true;
    }

    // New ref input or params, or a new definition over stored ref input,
    // decides where server-resolved values go: all need config.read.secrets.
    const refKeys =
      body.input !== undefined || body.params !== undefined || body.definition
        ? serverRefInputKeys(
            body.input !== undefined ? body.input : existing.input,
            body.params !== undefined ? body.params : existing.params,
          )
        : [];
    // Same for per-task secret bindings (secretEnv): a definition write that
    // carries them, or that replaces a definition that stores them, needs the
    // right, even when the bindings are unchanged.
    const secretEnvNodes = body.definition
      ? [
          ...new Set([
            ...secretEnvRefKeys(body.definition),
            ...secretEnvRefKeys(existing.definition),
          ]),
        ]
      : [];
    if (
      (refKeys.length > 0 || secretEnvNodes.length > 0) &&
      (await requestSecretReadScope(req)) !== "all"
    ) {
      jsonError(
        res,
        [
          ...(refKeys.length > 0 ? [serverRefInputDeniedMessage(refKeys)] : []),
          ...(secretEnvNodes.length > 0 ? [secretEnvDeniedMessage(secretEnvNodes)] : []),
        ].join(" "),
        403,
      );
      return true;
    }

    const updatedBy2 = (await resolveHttpAuditUserId(req, myAgentId)) ?? undefined;
    let key: string | undefined;
    if (body.key !== undefined) {
      try {
        key = await authorizeHttpAssetKeyWrite(req, myAgentId, body.key);
      } catch (error) {
        if (error instanceof AssetKeyAuthorizationError) {
          jsonError(res, error.message, error.statusCode);
          return true;
        }
        throw error;
      }
    }
    // Snapshot + update in one transaction: concurrent full updates would
    // otherwise allocate the same version, and the loser's edit would commit
    // with no history row. Snapshot failure still does not block the update.
    let workflow: Workflow;
    try {
      ({ workflow } = await updateWorkflowFor(
        writer,
        id,
        {
          key,
          name: body.name,
          description: body.description,
          definition: body.definition,
          triggers: body.triggers,
          cooldown: body.cooldown === null ? null : body.cooldown,
          input: body.input === null ? null : body.input,
          triggerSchema: body.triggerSchema === null ? null : body.triggerSchema,
          params: body.params,
          requiredParams: body.requiredParams,
          requires: body.requires,
          dir: body.dir === null ? null : body.dir,
          vcsRepo: body.vcsRepo === null ? null : body.vcsRepo,
          enabled: body.enabled,
          updatedBy: updatedBy2,
        },
        { source: "http", changedByAgentId: myAgentId, snapshotOptional: true },
      ));
    } catch (error) {
      if (respondWorkflowError(res, error)) return true;
      throw error;
    }
    updateWorkflowRoute.respond(res, 200, await withSaveWarnings(workflow));
    return true;
  }

  if (deleteWorkflowRoute.match(req.method, pathSegments)) {
    const parsed = await deleteWorkflowRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const writer = await writePrincipal(getRequestAuth(req), myAgentId);
    try {
      await deleteWorkflowFor(writer, parsed.params.id, { source: "http" });
      res.writeHead(204);
    } catch (err) {
      if (respondWorkflowError(res, err)) return true;
      jsonError(res, String(err), 500);
      return true;
    }
    res.end();
    return true;
  }

  if (validateTriggerRoute.match(req.method, pathSegments)) {
    const parsed = await validateTriggerRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const workflow = await getWorkflow(parsed.params.id);
    if (!workflow) {
      res.writeHead(404);
      res.end();
      return true;
    }
    const body = await parseBody<Record<string, unknown>>(req);
    const triggerData = (body?.triggerData ?? body) as unknown;
    if (!workflow.triggerSchema) {
      validateTriggerRoute.respond(res, 200, { valid: true, schema: null });
      return true;
    }
    const errors = validateJsonSchema(workflow.triggerSchema, triggerData);
    if (errors.length > 0) {
      triggerSchemaErrorResponse(
        res,
        `Trigger schema validation failed: ${errors.join("; ")}`,
        errors,
      );
      return true;
    }
    validateTriggerRoute.respond(res, 200, { valid: true });
    return true;
  }

  if (triggerWorkflowRoute.match(req.method, pathSegments)) {
    const idempotency = readIdempotencyKey(req, res, myAgentId);
    if (idempotency === null) return true;
    const parsed = await triggerWorkflowRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    let claim: WorkflowIdempotencyClaim | undefined;
    let keyedBody: Record<string, unknown> | undefined;
    const replayTrigger = (body: unknown) =>
      triggerWorkflowRoute.respond(res, 201, body as { runId: string; skipped: boolean });
    if (idempotency) {
      keyedBody = await parseBody<Record<string, unknown>>(req);
      claim = {
        ...idempotency,
        operation: "workflow.trigger",
        targetId: parsed.params.id,
        fingerprint: workflowRequestFingerprint("workflow.trigger", keyedBody),
      };
      // Before the enabled, cooldown, readiness and trigger-schema checks: an
      // accepted trigger replays even after the workflow changed.
      if (await replayAcceptedOperation(res, claim, replayTrigger)) return true;
    }
    const workflow = await getWorkflow(parsed.params.id);
    if (!workflow) {
      res.writeHead(404);
      res.end();
      return true;
    }
    if (!workflow.enabled) {
      jsonError(res, "Workflow is disabled", 400);
      return true;
    }
    // Not `??`: a JSON `null` body is a parsed body too, and reading the
    // already-ended stream again would wait forever.
    const body = idempotency ? keyedBody : await parseBody<Record<string, unknown>>(req);
    let runId: string;
    let accepted: { runId: string; skipped: boolean } | undefined;
    try {
      runId = await startWorkflowExecution(workflow, body, getExecutorRegistry(), {
        triggerType: "api",
        triggeredByAgentId: myAgentId,
        requestedByUserId: (await resolveHttpRequesterUserId(req, myAgentId)) ?? undefined,
        detach: parsed.query.wait === "false",
        // Recorded in the run's own transaction, before the walk starts.
        accept: claim
          ? async (run) => {
              const response = { runId: run.runId, skipped: run.skipped };
              await recordAcceptedWorkflowOperation(claim, {
                workflowId: workflow.id,
                runId: run.runId,
                status: 201,
                body: response,
              });
              accepted = response;
            }
          : undefined,
      });
    } catch (err) {
      if (err instanceof TriggerSchemaError) {
        triggerSchemaErrorResponse(res, err.message, err.validationErrors);
        return true;
      }
      // A concurrent request with this key committed its run first; this one
      // created none and walks nothing.
      if (claim && err instanceof IdempotencyKeyTakenError) {
        if (await replayAcceptedOperation(res, claim, replayTrigger)) return true;
      }
      throw err;
    }
    if (accepted) {
      triggerWorkflowRoute.respond(res, 201, accepted);
      return true;
    }

    // Check if skipped due to cooldown
    const run = await getWorkflowRun(runId);
    const skipped = run?.status === "skipped";

    triggerWorkflowRoute.respond(res, 201, { runId, skipped });
    return true;
  }

  if (listWorkflowRunsRoute.match(req.method, pathSegments)) {
    const parsed = await listWorkflowRunsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const page = await listWorkflowRunsPage(parsed.params.id, {
      status: parsed.query?.status,
      scheduleId: parsed.query?.scheduleId,
      limit: parsed.query?.limit ?? DEFAULT_WORKFLOW_RUNS_LIMIT,
      offset: parsed.query?.offset ?? 0,
    });
    const principal = await requestPrincipal(req, myAgentId, {
      unauthenticatedFallback: "operator",
    });
    const runs = await Promise.all(page.runs.map((run) => redactOntologyRun(principal, run)));
    listWorkflowRunsRoute.respond(res, 200, { ...page, runs });
    return true;
  }

  if (getWorkflowRunRoute.match(req.method, pathSegments)) {
    const parsed = await getWorkflowRunRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    // Display view: the scrubbed context and step outputs, never replay state.
    // `fields=slim` skips the context and step-input columns in SQL too.
    const slim = parsed.query.fields === "slim";
    const run = slim
      ? await getWorkflowRunSummary(parsed.params.id)
      : await getWorkflowRun(parsed.params.id, "display");
    if (!run) {
      res.writeHead(404);
      res.end();
      return true;
    }
    // Context, steps and outputs all carry the record, so the whole run is gated.
    const principal = await requestPrincipal(req, myAgentId, {
      unauthenticatedFallback: "operator",
    });
    const denied = await ontologyRunReadError(principal, run);
    if (denied) {
      jsonError(res, `Forbidden: ${denied}`, 403);
      return true;
    }
    const steps = slim
      ? await getWorkflowRunStepsSlimByRunId(parsed.params.id)
      : await getWorkflowRunStepsByRunId(parsed.params.id, "display");
    const parent = run.parentStepId ? await getWorkflowRunParent(run.parentStepId) : null;
    getWorkflowRunRoute.respond(res, 200, { run, steps, ...(parent ? { parent } : {}) });
    return true;
  }

  if (getWorkflowRunTreeRoute.match(req.method, pathSegments)) {
    const parsed = await getWorkflowRunTreeRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    let tree: Awaited<ReturnType<typeof getWorkflowRunTree>>;
    try {
      tree = await getWorkflowRunTree(parsed.params.id);
    } catch (err) {
      if (!(err instanceof WorkflowRunTreeError)) throw err;
      jsonError(res, err.message, 409);
      return true;
    }
    if (!tree) {
      res.writeHead(404);
      res.end();
      return true;
    }
    const principal = await requestPrincipal(req, myAgentId, {
      unauthenticatedFallback: "operator",
    });
    const runs = await Promise.all(tree.runs.map((run) => redactOntologyRun(principal, run)));
    getWorkflowRunTreeRoute.respond(res, 200, { ...tree, runs });
    return true;
  }

  if (retryWorkflowRunRoute.match(req.method, pathSegments)) {
    const parsed = await retryWorkflowRunRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await getWorkflowRunSummary(parsed.params.id))) {
      jsonError(res, `Workflow run not found: ${parsed.params.id}`, 404);
      return true;
    }
    try {
      await retryFailedRun(parsed.params.id, getExecutorRegistry());
    } catch (err) {
      jsonError(res, String(err), 400);
      return true;
    }
    // Outside the try — a response-schema violation must not be reported as a
    // 400 "cannot retry" after the retry already started.
    retryWorkflowRunRoute.respond(res, 200, { success: true });
    return true;
  }

  if (cancelWorkflowRunRoute.match(req.method, pathSegments)) {
    const parsed = await cancelWorkflowRunRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    try {
      await cancelWorkflowRun(parsed.params.id, parsed.body?.reason);
    } catch (err) {
      jsonError(res, String(err), 400);
      return true;
    }
    // Outside the try — a response-schema violation must not be reported as a
    // 400 "cannot cancel" after the run was already cancelled.
    cancelWorkflowRunRoute.respond(res, 200, { success: true });
    return true;
  }

  return false;
}
